// Postman cron (Dec 2026): one tick of unattended outreach. Vercel calls api/postman.ts several times a day; each
// tick takes a lease, reconciles, sweeps bounces, discovers, then drains approved campaigns round-robin inside the
// Pacific send window until its time budget ends. It ships OFF: POSTMAN_CRON_MODE (env) and postman_cron_enabled
// (setting, read every tick) must both say so before anything is sent.
import { randomUUID } from "node:crypto";
import { q, one } from "./db.js";
import { bounceStreakStop } from "./server.js";
import { buildMime, isGmailStop } from "./entrepreneurRules.js";
import {
  postmanIO, postmanMailbox, makeSendCtx, nextPostmanEmail, reconcileDispatch, checkSendsForBounces, templateDrift, templateHash,
  type Mailbox,
} from "./postman.js";
import { postmanSettings, postmanHeadroom, type PostmanSettings } from "./postmanLimits.js";
import { activeGrant, autoApprove, discover, emptyDiscovery, postmanApolloCreditsToday, companiesStartedToday, type DiscoveryReport } from "./postmanDiscovery.js";
import {
  cronConfig, grantProblem, sendWindow, spacingMs, pacificParts, normEmail, LEASE_TTL_S, MAX_SEND_MS, LIMIT_PRECEDENCE,
  type CronMode, type Grant,
} from "./postmanCronRules.js";

const TODAY = "date_trunc('day', now() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'";
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);

class Budget {
  private deadline: number;
  constructor(deadline: number) { this.deadline = deadline; }
  left() { return this.deadline - postmanIO.now().getTime(); }
  has(ms: number) { return this.left() > ms; }
}

// ---------- Lease lock (same pattern as Entrepreneur's lock(), own key, holder-checked release) ----------

export async function acquireLease(holder: string, ttlSeconds = LEASE_TTL_S): Promise<boolean> {
  const r = await one(
    `UPDATE settings SET value = jsonb_build_object('until', (now() + make_interval(secs => $1))::text, 'holder', $2::text)
     WHERE key = 'postman_cron_lock' AND COALESCE((value->>'until')::timestamptz, 'epoch'::timestamptz) < now() RETURNING key`,
    [ttlSeconds, holder]);
  return !!r;
}
export async function releaseLease(holder: string) {
  await q(`UPDATE settings SET value = '{"until": "1970-01-01T00:00:00Z"}'::jsonb WHERE key = 'postman_cron_lock' AND value->>'holder' = $1`, [holder]);
}

// ---------- Notify: digest and alerts go to GMAIL_SENDER only, never into sends ----------

/** Sends one plain email to the owner's own mailbox, once per key. Not written to sends: never counts toward caps or the bounce streak. */
export async function notifyOwner(mailbox: Mailbox, kind: string, key: string, subject: string, text: string, fromName = "Jamie Postman") {
  const to = normEmail(process.env.GMAIL_SENDER ?? "");
  if (!to || to !== mailbox.sender) throw new Error("notify: GMAIL_SENDER does not match the verified mailbox");
  const claimed = await one("INSERT INTO postman_notifications (kind, key, subject) VALUES ($1,$2,$3) ON CONFLICT (key) DO NOTHING RETURNING id", [kind, key, subject]);
  if (!claimed) return { sent: false, reason: "already sent" };
  const html = `<pre style="font-family:Menlo,Consolas,monospace;font-size:13px;white-space:pre-wrap">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
  const raw = buildMime({ from: `${fromName} <${to}>`, to, subject, text, html });
  const r = await postmanIO.gmail(mailbox.token, "messages/send", { method: "POST", body: JSON.stringify({ raw }) });
  // A failed send frees the key so the next tick retries it.
  if (r.status !== 200 || !r.json?.id) await q("DELETE FROM postman_notifications WHERE id = $1", [claimed.id]);
  else await q("UPDATE postman_notifications SET gmail_message_id = $2 WHERE id = $1", [claimed.id, r.json.id]);
  return { sent: r.status === 200 && !!r.json?.id, status: r.status };
}

export async function suspendGrants(reason: string) {
  return (await q(`UPDATE postman_standing_auth SET suspended_reason = $1 WHERE NOT revoked AND suspended_reason IS NULL AND expires_at > now() RETURNING id`, [reason])) as { id: number }[];
}

// ---------- Reconcile and bounce sweep ----------

async function reconcileAll(mailbox: Mailbox | null, dry: boolean) {
  const rows = (await q("SELECT * FROM postman_people WHERE status = 'dispatching' ORDER BY updated_at")) as any[];
  const out = { pending: rows.length, resolved: 0, unresolved: [] as any[] };
  for (const p of rows) {
    if (dry || !mailbox) { out.unresolved.push({ person_id: p.id, email: p.email, since: p.updated_at, reason: dry ? "dry run: not resolved" : "mailbox unavailable" }); continue; }
    try {
      const r: any = await reconcileDispatch(p, mailbox);
      if (r.sent) out.resolved++;
      else out.unresolved.push({ person_id: p.id, email: p.email, since: p.updated_at, matches: r.matches, reason: r.reason });
    } catch (e) {
      out.unresolved.push({ person_id: p.id, email: p.email, since: p.updated_at, reason: errMsg(e) });
    }
  }
  return out;
}

/** Every Postman send due at 1h or 24h, whatever its campaign's status, oldest checkpoint first, in bounded batches. */
export async function sweepBounces(mailbox: Mailbox, budget: Budget, batch = 150) {
  const due = (await q(`SELECT s.* FROM sends s JOIN postman_people p ON p.send_id = s.id
    WHERE NOT s.bounced AND ((NOT s.checked_1h AND s.sent_at <= now() - interval '1 hour')
       OR (NOT s.checked_24h AND s.sent_at <= now() - interval '24 hours'))
    ORDER BY s.sent_at, s.id LIMIT $1`, [batch])) as any[];
  if (!due.length) return { due: 0, checked: 0, bounced: 0, complete: true };
  const r = await checkSendsForBounces(due, mailbox.token, () => budget.has(MAX_SEND_MS));
  return { due: due.length, ...r };
}

// ---------- Campaigns the cron may drain ----------

async function eligibleCampaigns(grantId: number | null) {
  return (await q(`SELECT c.*, j.source job_source FROM postman_campaigns c LEFT JOIN jobs j ON j.id = c.job_id
    WHERE c.status IN ('approved','sending') AND c.approved_at IS NOT NULL
      AND (c.cron_eligible OR (c.approval_mode = 'standing' AND $1::int IS NOT NULL AND c.standing_auth_id = $1))
      AND EXISTS (SELECT 1 FROM postman_people p WHERE p.campaign_id = c.id AND p.status = 'approved')
    ORDER BY c.approved_at, c.id`, [grantId])) as any[];
}

async function companiesSentToday(): Promise<Set<string>> {
  const rows = (await q(`SELECT DISTINCT lower(c.company) k FROM sends s JOIN postman_people p ON p.send_id = s.id
    JOIN postman_campaigns c ON c.id = p.campaign_id WHERE s.sent_at > ${TODAY}`)) as any[];
  return new Set(rows.map((r) => r.k));
}

async function companyBounces(company: string): Promise<number> {
  return Number((await one("SELECT count(*)::int n FROM sends s JOIN contacts c ON c.id = s.contact_id WHERE s.bounced AND lower(c.company) = lower($1)", [company])).n);
}

type DrainReport = { sent: number; attempts: number; stopped_reason: string | null; by_campaign: Record<number, { sent: number; last: string }> };

/** Round-robin across eligible campaigns until the budget ends or nothing can send. */
async function drain(cs: any[], grant: Grant | null, settings: PostmanSettings, mailbox: Mailbox, budget: Budget, cfg: ReturnType<typeof cronConfig>): Promise<DrainReport> {
  const rep: DrainReport = { sent: 0, attempts: 0, stopped_reason: null, by_campaign: {} };
  for (const c of cs) rep.by_campaign[c.id] = { sent: 0, last: "not reached" };
  const ctxPlain = await makeSendCtx(mailbox, null);
  const ctxGrant = grant ? { ...ctxPlain, limits: { ...ctxPlain.limits, grantId: grant.id, grantMax: grant.daily_cap } } : null;
  const companies = await companiesSentToday();
  const notBefore = new Map<number, number>();
  let active = [...cs];
  let last = Number(new Date((await one("SELECT max(sent_at) t FROM sends"))?.t ?? 0).getTime());
  let gap = spacingMs(cfg.delayMs, cfg.jitterMs, postmanIO.random);
  const drop = (c: any, why: string) => { rep.by_campaign[c.id].last = why; active = active.filter((x) => x !== c); };

  while (active.length && !rep.stopped_reason) {
    let progressed = false;
    for (const c of [...active]) {
      if (!budget.has(MAX_SEND_MS)) { rep.stopped_reason = "time budget"; break; }
      const now = postmanIO.now().getTime();
      if ((notBefore.get(c.id) ?? 0) > now) continue;
      const key = String(c.company).toLowerCase();
      if (!companies.has(key) && companies.size >= settings.postman_cron_companies_per_day) { drop(c, `company limit ${settings.postman_cron_companies_per_day}/day reached`); continue; }
      const perCampaign = Math.min(settings.postman_cron_people_per_campaign, c.approval_mode === "standing" && grant ? grant.per_company_cap : Infinity);
      const sentHere = Number((await one("SELECT count(*)::int n FROM postman_people WHERE campaign_id = $1 AND status IN ('sent','bounced','dispatching')", [c.id])).n);
      if (sentHere >= perCampaign) { drop(c, `per-campaign limit ${perCampaign} reached`); continue; }
      if ((await companyBounces(c.company)) >= settings.company_bounce_cap) {
        await q("UPDATE postman_campaigns SET status = 'needs_vishwa', stop_reason = $2, updated_at = now() WHERE id = $1", [c.id, `${settings.company_bounce_cap} bounces at ${c.company} (company_bounce_cap)`]);
        drop(c, "company bounce cap");
        continue;
      }
      // Global spacing with jitter, measured from the last send anywhere in the mailbox.
      const wait = last + gap - postmanIO.now().getTime();
      if (wait > 0) {
        if (!budget.has(wait + MAX_SEND_MS)) { rep.stopped_reason = "time budget"; break; }
        await postmanIO.sleep(wait);
      }
      rep.attempts++;
      const res = await nextPostmanEmail(c.id, true, {
        ctx: c.approval_mode === "standing" ? ctxGrant ?? undefined : ctxPlain,
        skipBounceCheck: true, verifiedOnly: { allowPublic: settings.postman_allow_public },
      });
      const r = JSON.parse(res.content[0].text);
      if (r.sent) {
        rep.sent++; rep.by_campaign[c.id].sent++; rep.by_campaign[c.id].last = "sent";
        companies.add(key); last = postmanIO.now().getTime(); gap = spacingMs(cfg.delayMs, cfg.jitterMs, postmanIO.random);
        progressed = true;
        continue;
      }
      const why = String(r.reason ?? r.tell_vishwa ?? (r.done ? "done" : "no result"));
      if (r.stop && r.person_id) { rep.stopped_reason = `uncertain dispatch for person ${r.person_id}; reconcile next tick`; break; }
      if (r.refused && r.gmail_status && (isGmailStop(r.gmail_status, String(r.reason)) || [401, 403].includes(r.gmail_status))) { rep.stopped_reason = `Gmail HTTP ${r.gmail_status}`; break; }
      if (r.wait && r.deferred && /Daily limit reached/.test(why)) { rep.stopped_reason = why; break; }
      if (r.wait && r.wait_seconds) { notBefore.set(c.id, postmanIO.now().getTime() + r.wait_seconds * 1000); rep.by_campaign[c.id].last = "pacing"; continue; }
      drop(c, why);
    }
    if (!progressed && !rep.stopped_reason && active.length) {
      // Everyone left is pacing: sleep until the earliest is free, if the budget allows.
      const next = Math.min(...active.map((c) => notBefore.get(c.id) ?? 0)) - postmanIO.now().getTime();
      if (next <= 0 || !budget.has(next + MAX_SEND_MS)) { if (next > 0) rep.stopped_reason = "time budget"; else break; }
      else await postmanIO.sleep(next);
    }
  }
  return rep;
}

/** Count campaigns that had approved people but sent nothing this tick, and flag the ones stuck for N ticks. */
async function trackDeferrals(cs: any[], d: DrainReport | null, reason: string | null, flagAfter: number) {
  const flagged: any[] = [];
  for (const c of cs) {
    const b = d?.by_campaign[c.id];
    if (b && b.sent > 0) { await q("UPDATE postman_campaigns SET deferred_ticks = 0, last_deferred_reason = NULL WHERE id = $1", [c.id]); continue; }
    const why = b?.last && b.last !== "not reached" ? b.last : reason ?? d?.stopped_reason ?? "not reached";
    const r = await one("UPDATE postman_campaigns SET deferred_ticks = deferred_ticks + 1, last_deferred_reason = $2 WHERE id = $1 RETURNING deferred_ticks", [c.id, why]);
    if (r && r.deferred_ticks > flagAfter) flagged.push({ campaign_id: c.id, company: c.company, deferred_ticks: r.deferred_ticks, reason: why });
  }
  return flagged;
}

// ---------- Digest ----------

export async function digestFacts(now: Date) {
  const t = await one(`SELECT
      (SELECT count(*)::int FROM sends s JOIN postman_people p ON p.send_id = s.id WHERE s.sent_at > ${TODAY}) sent,
      (SELECT count(*)::int FROM postman_people WHERE status = 'skipped' AND updated_at > ${TODAY}) skipped,
      (SELECT count(*)::int FROM sends s JOIN postman_people p ON p.send_id = s.id WHERE s.bounced AND s.bounced_at > ${TODAY}) bounced,
      (SELECT count(*)::int FROM postman_cron_runs WHERE error IS NOT NULL AND started_at > ${TODAY}) errors,
      (SELECT count(*)::int FROM postman_model_usage WHERE created_at > ${TODAY}) model_calls,
      (SELECT COALESCE(sum(input_tokens),0)::int FROM postman_model_usage WHERE created_at > ${TODAY}) model_in,
      (SELECT COALESCE(sum(output_tokens),0)::int FROM postman_model_usage WHERE created_at > ${TODAY}) model_out`);
  const errors = await q(`SELECT started_at, error FROM postman_cron_runs WHERE error IS NOT NULL AND started_at > ${TODAY} ORDER BY id DESC LIMIT 5`);
  const unresolved = await q("SELECT id person_id, email, updated_at since FROM postman_people WHERE status = 'dispatching'");
  const flagged = await q("SELECT id campaign_id, company, deferred_ticks, last_deferred_reason FROM postman_campaigns WHERE deferred_ticks > 0 AND status IN ('approved','sending') ORDER BY deferred_ticks DESC LIMIT 10");
  const grant = await activeGrant();
  return {
    day: pacificParts(now).ymd, ...t, apollo_credits: await postmanApolloCreditsToday(), companies_started: await companiesStartedToday(),
    headroom: await postmanHeadroom({ grant: grant && !grant.suspended_reason ? { id: grant.id, daily_cap: grant.daily_cap } : null }),
    unresolved_reconciles: unresolved, deferred_campaigns: flagged, recent_errors: errors,
  };
}

export function digestText(f: Awaited<ReturnType<typeof digestFacts>>) {
  const lines = [
    `Postman daily digest for ${f.day} (Pacific)`, "",
    `Sent: ${f.sent}`, `Skipped: ${f.skipped}`, `Bounced: ${f.bounced}`, `Cron errors: ${f.errors}`,
    `Apollo credits used (Postman): ${f.apollo_credits}`, `Companies started: ${f.companies_started}`,
    `Model usage: ${f.model_calls} call(s), ${f.model_in} input / ${f.model_out} output tokens`,
    `Effective headroom now: ${f.headroom.headroom} (binding: ${f.headroom.binding}; window: ${f.headroom.window})`,
    ...f.headroom.limits.map((l: any) => `  ${l.name}: ${l.used}/${l.limit} used, ${l.left} left (${l.counts})`),
    "", `Unresolved reconciles: ${f.unresolved_reconciles.length}`,
    ...f.unresolved_reconciles.map((u: any) => `  person ${u.person_id} <${u.email}> dispatching since ${u.since}`),
    ...(f.deferred_campaigns.length ? ["", "Deferred campaigns:", ...f.deferred_campaigns.map((d: any) => `  #${d.campaign_id} ${d.company}: ${d.deferred_ticks} tick(s), ${d.last_deferred_reason}`)] : []),
    ...(f.recent_errors.length ? ["", "Recent errors:", ...f.recent_errors.map((e: any) => `  ${e.started_at}: ${e.error}`)] : []),
    "", "Stop everything: set postman_cron_enabled to false, or POSTMAN_CRON_MODE=disabled in Vercel.",
  ];
  return lines.join("\n");
}

// ---------- One tick ----------

export async function runPostmanCron(opts: { mode?: CronMode } = {}) {
  const cfg = cronConfig();
  const mode = opts.mode ?? cfg.mode;
  if (mode === "disabled") return { status: "disabled", reason: "POSTMAN_CRON_MODE is disabled (default)" };
  const settings = await postmanSettings();
  if (mode === "send" && !settings.postman_cron_enabled) return { status: "disabled", reason: "postman_cron_enabled is false (default)" };
  const dry = mode === "dry-run";
  const now = postmanIO.now();
  const holder = randomUUID();
  if (!(await acquireLease(holder))) return { status: "already_running" };
  const budget = new Budget(now.getTime() + cfg.budgetMs);
  const run = await one("INSERT INTO postman_cron_runs (mode) VALUES ($1) RETURNING id", [mode]);
  const errors: string[] = [];
  const report: any = { status: dry ? "dry_run" : "finished", mode, run_id: run.id, now: now.toISOString(), postman_cron_enabled: settings.postman_cron_enabled, precedence: LIMIT_PRECEDENCE };
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); } catch (e) { errors.push(`${name}: ${errMsg(e)}`); console.error(`Postman cron ${name} failed:`, errMsg(e)); return null; }
  };
  try {
    // Mailbox: one token per run. A failure is reported, never an HTTP 500.
    const mailbox = await step("mailbox", () => postmanMailbox());
    report.mailbox = mailbox ? { ok: true, sender: mailbox.sender } : { ok: false, error: errors.find((e) => e.startsWith("mailbox")) };

    report.reconcile = await step("reconcile", () => reconcileAll(mailbox, dry));
    if (!dry && mailbox) report.bounces = await step("bounces", () => sweepBounces(mailbox, budget));

    const streak = await bounceStreakStop();
    if (streak) {
      report.bounce_streak = streak;
      if (!dry) {
        const suspended = await suspendGrants(streak);
        report.suspended_grants = suspended.map((g) => g.id);
        for (const g of suspended) {
          if (mailbox) await step("notify", () => notifyOwner(mailbox, "alert", `suspend:${g.id}:${pacificParts(now).ymd}`, `Postman stopped: standing auth #${g.id} suspended`,
            `${streak}\n\nStanding auth #${g.id} is suspended (not revoked). Nothing more will be sent until you look.\nResume with: npm run grant:unsuspend -- --id ${g.id}`));
        }
      }
    }
    const drift = await templateDrift();
    if (drift) report.template_drift = drift;

    const win = sendWindow(now, settings.postman_cron_window_start_hour, settings.postman_cron_window_end_hour);
    report.window = win;
    const grant = await activeGrant();
    const gProblem = grantProblem(grant, now, { templateHash: templateHash(), sender: cfg.sender });
    report.standing_auth = grant ? { id: grant.id, valid: !gProblem, problem: gProblem, expires_at: grant.expires_at, daily_cap: grant.daily_cap } : { valid: false, problem: gProblem };
    const usableGrant = gProblem ? null : grant;

    // Discovery: before and during the window. Leaves at least half the budget for sending when the window is open.
    const discoveryBudget = win.open ? new Budget(postmanIO.now().getTime() + Math.floor(budget.left() / 2)) : budget;
    const disc = (await step("discovery", () => discover({ budget: discoveryBudget, settings, dry, openaiKey: cfg.openaiKey, model: cfg.openaiModel }))) ?? emptyDiscovery();
    if (!dry && usableGrant && !streak) await step("auto_approve", () => autoApprove(usableGrant, settings, disc as DiscoveryReport));
    report.discovery = disc;

    const head = await postmanHeadroom({ grant: usableGrant ? { id: usableGrant.id, daily_cap: usableGrant.daily_cap } : null, settings });
    report.headroom = head;
    const cs = await eligibleCampaigns(usableGrant?.id ?? null);
    const approvedVerified = Number((await one(`SELECT count(*)::int n FROM postman_people WHERE status = 'approved' AND campaign_id = ANY($1::int[])
      AND (email_source = 'apollo' OR ($2::boolean AND email_source = 'public'))`, [cs.map((c) => c.id), settings.postman_allow_public])).n);
    report.eligible_campaigns = cs.map((c) => ({ id: c.id, company: c.company, approval_mode: c.approval_mode }));

    const blocker = streak ? "bounce streak" : drift ? "template drift" : !win.open ? `outside the send window (${win.reason})`
      : report.reconcile?.unresolved?.length ? "unresolved dispatch" : !mailbox ? "mailbox unavailable" : head.headroom <= 0 ? `no headroom (${head.binding})` : null;
    report.blocked_by = blocker;
    if (dry) {
      report.would_send = blocker && blocker !== "mailbox unavailable" ? 0 : Math.min(head.headroom, approvedVerified);
      report.would_send_note = "upper bound: per-campaign pacing, the canary wave and the time budget can lower it";
      report.sent = 0;
    } else {
      const d = !blocker && cs.length ? await step("drain", () => drain(cs, usableGrant, settings, mailbox!, budget, cfg)) : null;
      report.drain = d;
      report.sent = d?.sent ?? 0;
      report.flagged_campaigns = await trackDeferrals(cs, d, blocker, settings.postman_cron_defer_flag_ticks);
      if (win.after_end && mailbox && budget.has(15_000)) {
        report.digest = await step("digest", async () => notifyOwner(mailbox, "digest", `digest:${pacificParts(now).ymd}`, `Postman digest ${pacificParts(now).ymd}`, digestText(await digestFacts(now))));
      }
    }
  } finally {
    report.errors = errors;
    await q("UPDATE postman_cron_runs SET finished_at = now(), report = $2, error = $3 WHERE id = $1",
      [run.id, JSON.stringify({ ...report, precedence: undefined }), errors.length ? errors.join(" | ") : null]).catch(() => undefined);
    await releaseLease(holder).catch(() => undefined);
  }
  return report;
}
