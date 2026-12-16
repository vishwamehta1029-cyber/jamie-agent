// Administrator: applies to jobs end to end. Code decides the resume, every factual answer, the salary,
// duplicates and caps, and checks every written answer. The LLM only drives the browser and writes the
// few free-text answers code can't. Autopilot (Vishwa's choice, Nov 20 2026): no approval stops.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { q, one, getSetting, setSetting, transaction } from "./db.js";
import { loadItems, seedStylist } from "./stylist.js";
import { buildModel, renderPdf } from "./stylistResume.js";
import { extractSalary } from "./scoutParse.js";
import { resumeLink } from "./links.js";
import { KIT } from "./kit.js";
import { gmailToken, gmail, applyMailboxes } from "./entrepreneur.js";
import {
  pickVariant, salaryFor, checkAnswer, detectAts, normRole,
  ATS_PLAYBOOK, RESUME_FILES, type Variant, type Question,
} from "./adminRules.js";
import { activeFactIds, brainNumbers, routeJob, jobTier, apiQuestions, answerQuestions, funnel } from "./adminAuto.js";
import { tierFor, queueOrder, reasonCode, confirmationQuery, FINISH_OPTIONS, REASONS, type Tier } from "./autoApply.js";
import { postmanMailbox } from "./postman.js";
import { notifyOwner } from "./postmanCron.js";

// Scope and mode (Dec 15 2026, Vishwa): apply ONLY to jobs she saved on LinkedIn, and only in code (the local runner).
//   admin_saved_only (default true): the queue holds LinkedIn saved jobs only; Scout and other sources never enter it.
//   admin_code_only  (default true): nothing is passed down to Claude; what the runner can't finish is parked for her.
//   admin_saved_since (ISO time, Dec 15 2026): only saves the LinkedIn sync sent at or after this time. The sync stops
//   sending saves from before today (scripts/scrape_linkedin_saved.py backlog), so older rows age out of the queue.
export async function queueWhere(): Promise<string> {
  if ((await getSetting("admin_saved_only")) === false) return "(status IN ('shortlisted','handed_off') OR (source = 'linkedin_saved' AND status = 'saved'))";
  const since = await getSetting<string | null>("admin_saved_since");
  const t = since && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : null;
  return `(source = 'linkedin_saved' AND status IN ('saved','shortlisted','handed_off')${t ? ` AND saved_seen_at >= '${t}'::timestamptz` : ""})`;
}
export const codeOnly = async () => (await getSetting("admin_code_only")) !== false;

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

export async function findDuplicate(company: string, role: string, url?: string | null, query = q) {
  const rows = await query("SELECT id, company, role, url, status, submitted_at FROM applications WHERE lower(company) = lower($1) AND status NOT IN ('skipped','failed','retry','claude_queue','dry_run')", [company]);
  return (rows as any[]).find((r) => (url && r.url === url) || normRole(r.role) === normRole(role)) ?? null;
}

async function massToday(find = one): Promise<{ used: number; cap: number }> {
  const cap = Number((await getSetting("mass_apps_daily_cap", find)) ?? 45);
  const r = await find("SELECT count(*) n FROM applications WHERE tier = 'mass' AND status = 'submitted' AND submitted_at >= date_trunc('day', now() AT TIME ZONE 'America/Los_Angeles') AT TIME ZONE 'America/Los_Angeles'");
  return { used: Number(r?.n ?? 0), cap };
}


// Past application confirmations or outreach to this company, checked with the server's own Gmail
// connection so the model doesn't run (and read) a Gmail search for every job.
async function gmailPrior(company: string): Promise<{ checked: boolean; confirmations?: number; outreach?: number; sample?: string[] }> {
  // Every application mailbox (the application inbox and the sending inbox): a past application can be in either.
  const boxes = applyMailboxes();
  if (!boxes.length) return { checked: false };
  try {
    const name = company.replace(/["()]/g, " ").replace(/\s+/g, " ").trim();
    let confirmations = 0, outreach = 0;
    for (const box of boxes) {
      const token = await gmailToken(box.refresh);
      const count = async (query: string) => {
        const r = await gmail(token, `messages?maxResults=3&q=${encodeURIComponent(query)}`);
        if (r.status !== 200) throw new Error(`Gmail HTTP ${r.status}`);
        return (r.json?.messages ?? []).length as number;
      };
      confirmations += await count(confirmationQuery(name));
      outreach += await count(`in:sent "${name}" newer_than:365d`);
    }
    return { checked: true, confirmations, outreach };
  } catch {
    return { checked: false };
  }
}

export async function renderResume(variant: Variant) {
  let items = await loadItems();
  if (!items.some((i) => i.surfaces.includes(`resume:${variant}`))) { await seedStylist(); items = await loadItems(); }
  if (!items.some((i) => i.surfaces.includes(`resume:${variant}`))) throw new Error(`no resume content for ${variant}`);
  const { pdf, pages } = await renderPdf(buildModel(items, `resume:${variant}`));
  return { pdf, pages, filename: RESUME_FILES[variant], sha256: createHash("sha256").update(pdf).digest("hex").slice(0, 16) };
}

/** Fail-safe state. Paused means autopilot stopped itself; only Vishwa (or jamie_admin_unpause on her word) restarts it. */
async function pausedReason(find = one): Promise<string | null> {
  const r = await getSetting<string | null>("admin_paused_reason", find);
  return r && r !== "null" ? r : null;
}

async function recordOutcome(outcome: "submitted" | "failed", reason?: string, find = one, execute = q) {
  if (outcome === "submitted") { await setSetting("admin_failure_streak", 0, execute); return null; }
  const streak = Number((await getSetting("admin_failure_streak", find)) ?? 0) + 1;
  await setSetting("admin_failure_streak", streak, execute);
  const max = Number((await getSetting("admin_max_failure_streak", find)) ?? 3);
  if (streak >= max) {
    const why = `Paused after ${streak} failed applications in a row (last: ${reason ?? "unknown"})`;
    await setSetting("admin_paused_reason", why, execute);
    return why;
  }
  return null;
}

export async function adminStatus() {
  const r = await one(`SELECT
      count(*) FILTER (WHERE status = 'handoff') AS handoffs,
      count(*) FILTER (WHERE status = 'submitted' AND autopilot AND submitted_at > now() - interval '24 hours') AS autopilot_24h
    FROM applications`);
  return { paused: await pausedReason(), handoffs_waiting_for_vishwa: Number(r?.handoffs ?? 0), submitted_by_autopilot_last_24h: Number(r?.autopilot_24h ?? 0) };
}

const workerToken = z.string().uuid().optional();
const platform = z.string().min(1).max(40).describe("Which client: claude, chatgpt, or any other");
const checkpoint = z.object({
  stage: z.enum(["saved_jobs", "scout_search", "applying", "reconcile"]),
  scout_run_id: z.number().int().positive().optional(),
  saved_job_ids: z.array(z.string().regex(/^\d+$/)).max(100).optional(),
});

async function ownsRun(find: typeof one, runId: number, token?: string) {
  const run = await find("SELECT worker_token, finished_at FROM admin_runs WHERE id = $1 FOR UPDATE", [runId]);
  return !!run && !run.finished_at && (run.worker_token ?? undefined) === token;
}

export function registerAdministratorTools(server: McpServer) {
  server.registerTool("jamie_admin_resume_status", {
    description: "Read recent unfinished Administrator runs, shared checkpoints and recorded counts without changing ownership.",
    inputSchema: {},
  }, async () => {
    const runs = await q(`SELECT r.id AS run_id, r.started_at, r.cap, r.worker_platform, r.heartbeat_at, r.checkpoint,
      count(a.id) FILTER (WHERE a.status = 'submitted')::int AS submitted,
      count(a.id) FILTER (WHERE a.status = 'in_progress')::int AS in_progress
      FROM admin_runs r LEFT JOIN applications a ON a.run_id = r.id
      WHERE r.finished_at IS NULL GROUP BY r.id ORDER BY r.id DESC LIMIT 10`);
    return ok({ runs, paused: await pausedReason(), mass_apps: await massToday() });
  });

  server.registerTool("jamie_admin_takeover", {
    description: "Claim an interrupted run on another platform. An expired heartbeat permits takeover after 30 minutes. Set interruption_confirmed only when the user or prior client has confirmed the worker stopped. Reconcile in-progress applications before continuing.",
    inputSchema: { run_id: z.number().int().positive(), platform, interruption_confirmed: z.boolean().default(false) },
  }, async ({ run_id, platform, interruption_confirmed }) => {
    const paused = await pausedReason();
    if (paused) return ok({ stop: true, reason: paused });
    const token = randomUUID();
    const run = await one(`UPDATE admin_runs SET worker_platform = $2, worker_token = $3, heartbeat_at = now()
      WHERE id = $1 AND finished_at IS NULL AND
        ((heartbeat_at IS NOT NULL AND heartbeat_at < now() - interval '30 minutes')
         OR ($4 AND (worker_platform IS NULL OR worker_platform <> $2)))
      RETURNING id AS run_id, cap, checkpoint`, [run_id, platform, token, interruption_confirmed]);
    if (!run) return ok({ stop: true, reason: "Run is finished, missing, or still owned by an active worker." });
    const reconcile = await q(`SELECT id AS application_id, company, role, url FROM applications
      WHERE run_id = $1 AND status = 'in_progress' ORDER BY id`, [run_id]);
    return ok({ ...run, worker_token: token, reconcile,
      next: "Check each in-progress role for a submission receipt. Record confirmed submissions or hand off uncertain cases with jamie_admin_done. Resume Saved jobs first." });
  });

  server.registerTool("jamie_admin_checkpoint", {
    description: "Renew the run heartbeat and optionally save the next stage, Scout run ID and pending LinkedIn Saved IDs. Call before each browser application, immediately before submitting, and after recording its outcome.",
    inputSchema: { run_id: z.number().int().positive(), worker_token: z.string().uuid(), checkpoint: checkpoint.optional() },
  }, async ({ run_id, worker_token, checkpoint }) => {
    const run = await one(`UPDATE admin_runs SET heartbeat_at = now(), checkpoint = coalesce($3::jsonb, checkpoint)
      WHERE id = $1 AND worker_token = $2 AND finished_at IS NULL RETURNING id, heartbeat_at`,
    [run_id, worker_token, checkpoint ? JSON.stringify(checkpoint) : null]);
    return ok(run ? { saved: true, ...run } : { stop: true, reason: "Worker no longer owns this run." });
  });

  server.registerTool(
    "jamie_admin_start_run",
    {
      description: "Administrator: start an autopilot run (call first, every time). Returns run_id and the per-run cap, or stop if autopilot paused itself. Also closes out applications a crashed run left half-done (they go to Vishwa to check, never retried). dry_run: fill but never submit (runner tests).",
      inputSchema: { trigger: z.string().optional().describe("scheduled, or what Vishwa asked"), platform: platform.optional(), dry_run: z.boolean().optional() },
    },
    async ({ trigger, platform, dry_run }) => {
      const paused = await pausedReason();
      if (paused && !dry_run) return ok({ stop: true, reason: paused, fix: "Vishwa checks the failures, then says to unpause (jamie_admin_unpause)" });
      const stale = await q(`UPDATE applications SET status = 'handoff', reason_code = coalesce(reason_code, 'other'), finish_option = 'parked', handoff_reason = 'A run stopped mid-application; check whether it was submitted', updated_at = now()
        WHERE status = 'in_progress' AND autopilot AND updated_at < now() - interval '2 hours'
        AND NOT EXISTS (SELECT 1 FROM admin_runs r WHERE r.id = applications.run_id AND r.finished_at IS NULL AND r.worker_token IS NOT NULL)
        RETURNING company, role`);
      const cap = Number((await getSetting("admin_run_cap")) ?? 15);
      const token = platform ? randomUUID() : null;
      const run = await one("INSERT INTO admin_runs (cap, trigger, worker_platform, worker_token, heartbeat_at, dry_run) VALUES ($1, $2, $3, $4, CASE WHEN $4::uuid IS NOT NULL THEN now() END, $5) RETURNING id", [cap, trigger ?? null, platform ?? null, token, !!dry_run]);
      return ok({ run_id: run.id, ...(token ? { worker_token: token } : {}), cap, dry_run: !!dry_run, mass_apps: await massToday(), stale_moved_to_handoff: stale.length, next: "jamie_admin_queue, then prepare each job with this run_id" });
    }
  );

  server.registerTool(
    "jamie_admin_finish_run",
    {
      description: "Administrator: end a run. Returns `text`, the finished summary to relay word for word (submitted, parked with links, failures, funnel). The server also emails it to Vishwa when anything was parked.",
      inputSchema: { run_id: z.number().int(), worker_token: workerToken },
    },
    async ({ run_id, worker_token }) => {
      const res = await transaction(async ({ q, one }) => {
        if (!(await ownsRun(one, run_id, worker_token))) return { stop: true, reason: "Worker no longer owns this run." } as any;
        const apps = await q("SELECT id, company, role, url, apply_url, park_url, status, resume_used, handoff_reason, reason_code, finish_option, notes FROM applications WHERE run_id = $1 ORDER BY id", [run_id]);
        if (worker_token && apps.some((app) => app.status === "in_progress")) {
          return { stop: true, reason: "Reconcile the in-progress application before finishing." } as any;
        }
        const run = await one("SELECT dry_run FROM admin_runs WHERE id = $1", [run_id]);
        const written = await q(`SELECT count(*)::int n FROM submitted_answers s JOIN applications a ON a.id = s.application_id
          JOIN answers w ON w.id = s.answer_id WHERE a.run_id = $1 AND w.question_type IN ('written_by_autopilot','written_by_model')`, [run_id]);
        const by = (st: string) => (apps as any[]).filter((a) => a.status === st);
        const m = await massToday(one);
        const summary = {
          submitted: by("submitted").map((a) => `${a.company}: ${a.role} (${a.finish_option ?? "claude"})`),
          parked: by("handoff").map((a) => `${a.company}: ${a.role} [${a.reason_code ?? "other"}] ${a.park_url ?? a.apply_url ?? a.url}`),
          for_claude: by("claude_queue").map((a) => `${a.company}: ${a.role} [${a.reason_code ?? "other"}]`),
          failed: by("failed").map((a) => `${a.company}: ${a.role} [${a.reason_code ?? "other"}]`),
          dry_run: by("dry_run").map((a) => `${a.company}: ${a.role} (filled, not submitted; ${a.finish_option})`),
          skipped: by("skipped").length,
          written_answers: written[0]?.n ?? 0,
          paused: await pausedReason(one),
          mass_apps_today: m,
        };
        const lines = [
          `${run?.dry_run ? "DRY RUN. " : ""}Run #${run_id}: ${summary.submitted.length} submitted (today ${m.used}/${m.cap}), ${summary.parked.length} parked for Vishwa, ${summary.for_claude.length} passed to Claude, ${summary.failed.length} failed, ${summary.skipped} skipped.`,
          ...(summary.paused ? [`PAUSED: ${summary.paused}`] : []),
          ...(summary.parked.length ? ["Needs Vishwa (one step each):", ...summary.parked.map((x) => `- ${x}`)] : []),
          ...(summary.submitted.length ? ["Submitted:", ...summary.submitted.map((x) => `- ${x}`)] : []),
          ...(summary.dry_run.length ? ["Dry run:", ...summary.dry_run.map((x) => `- ${x}`)] : []),
          ...(summary.failed.length ? ["Failed:", ...summary.failed.map((x) => `- ${x}`)] : []),
          ...(summary.written_answers ? [`Answers written this run: ${summary.written_answers} (saved to the answer bank; jamie_admin_report shows them)`] : []),
        ];
        const text = lines.join("\n");
        const finished = await one("UPDATE admin_runs SET finished_at = now(), summary = $2 WHERE id = $1 AND finished_at IS NULL AND worker_token IS NOT DISTINCT FROM $3::uuid RETURNING id", [run_id, JSON.stringify({ ...summary, text }), worker_token ?? null]);
        if (!finished) return { stop: true, reason: "Worker no longer owns this run." } as any;
        return { text, parked: summary.parked.length, dry: !!run?.dry_run };
      });
      if (res.stop) return ok(res);
      let emailed: unknown = false;
      if (res.parked && !res.dry && process.env.GMAIL_REFRESH_TOKEN) {
        emailed = await notifyOwner(await postmanMailbox(), "admin_run", `admin_run:${run_id}`, `Jamie: ${res.parked} job(s) parked for you`, res.text, "Jamie").catch((e) => `email failed: ${String(e?.message ?? e).slice(0, 80)}`);
      }
      return ok({ text: res.text, emailed });
    }
  );

  server.registerTool(
    "jamie_admin_signed_in",
    {
      description: "Administrator: Vishwa has signed in to the sites of jobs that were handed off (Workday, iCIMS...). Puts those jobs back in the queue so the next run applies to them using her signed-in session. Pass application_ids, or omit to retry every handoff that needed a sign-in.",
      inputSchema: { application_ids: z.array(z.number().int()).optional() },
    },
    async ({ application_ids }) => {
      const rows = application_ids?.length
        ? await q("UPDATE applications SET status = 'retry', updated_at = now() WHERE status = 'handoff' AND id = ANY($1::int[]) RETURNING id, company, role, job_id", [application_ids])
        : await q("UPDATE applications SET status = 'retry', updated_at = now() WHERE status = 'handoff' AND handoff_reason ~* 'sign|account|log ?in' RETURNING id, company, role, job_id", []);
      for (const r of rows as any[]) if (r.job_id) await q("UPDATE jobs SET status = 'shortlisted' WHERE id::text = $1", [r.job_id]);
      return ok({ back_in_queue: rows, next: "The next run applies to these using her signed-in session." });
    }
  );

  server.registerTool(
    "jamie_admin_unpause",
    {
      description: "Administrator: restart autopilot after it paused itself. Only when Vishwa says so in chat.",
      inputSchema: {},
    },
    async () => {
      const was = await pausedReason();
      await setSetting("admin_paused_reason", null);
      await setSetting("admin_failure_streak", 0);
      return ok({ unpaused: true, was_paused_for: was });
    }
  );

  server.registerTool(
    "jamie_admin_queue",
    {
      description: "Administrator: the next jobs to apply to, ordered by tier (1 Greenhouse/Lever/Ashby, 2 Workday/iCIMS/Taleo, 3 unknown), then Vishwa's LinkedIn saved picks, then fit. Duplicates removed in code; each comes with tier, ATS and the employer's own apply_url when found. for \"claude\" returns the fallback list: jobs the local runner passed down, then tier 2 and 3 (plus tier 1 when the runner has not run in 24 hours, runner_offline true). Work fallback first, then queue.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional(), for: z.enum(["runner", "claude", "any"]).optional(), max_tier: z.number().int().min(1).max(3).optional() },
    },
    async ({ limit, for: who, max_tier }) => {
      const want = limit ?? 10;
      if (who === "claude") {
        if (await codeOnly()) return ok({ fallback: [], tier2: [], queue: [], code_only: true, mass_apps: await massToday(),
          next: "Code-only mode: the local runner applies; Claude applies to nothing. Jobs it can't finish are parked for Vishwa (jamie_admin_report)." });
        // Claude's fallback list: jobs the runner passed down, then tier 2 and 3 (the runner can't do them).
        // If the runner has not run in 24 hours (not installed, Mac off), tier 1 comes back to Claude too.
        const passed = await q(`SELECT a.id application_id, a.company, a.role, coalesce(a.apply_url, a.url) url, a.ats, a.ats_tier tier, a.reason_code, a.job_id
          FROM applications a WHERE a.status = 'claude_queue' ORDER BY a.updated_at LIMIT $1`, [want]);
        const runnerAlive = !!(await one("SELECT 1 FROM admin_runs WHERE worker_platform = 'runner' AND NOT dry_run AND started_at > now() - interval '24 hours' LIMIT 1"));
        const rest: any[] = [];
        if (passed.length < want) {
          const all = (await q(`SELECT id, company, role, url, extracted, fit_score, source, resume FROM jobs WHERE ${await queueWhere()} LIMIT 400`)) as any[];
          const ordered = queueOrder(all.map((j) => ({ ...j, ...jobTier(j), saved: j.source === "linkedin_saved", fit: j.fit_score == null ? null : Number(j.fit_score) })))
            .filter((j) => j.tier >= 2 || !runnerAlive);
          for (const j of ordered) {
            if (passed.length + rest.length >= want) break;
            if (await findDuplicate(j.company, j.role, j.url)) continue;
            rest.push({ scout_job_id: j.id, tier: j.tier, company: j.company, role: j.role, url: j.apply_url, ats: j.ats });
          }
        }
        return ok({ fallback: passed.map((p: any) => ({ ...p, scout_job_id: p.job_id ? Number(p.job_id) : null, passed_down: true })),
          tier2: rest.filter((j) => j.tier === 2), queue: rest, runner_offline: !runnerAlive, mass_apps: await massToday() });
      }
      const jobs = (await q(`SELECT id, company, role, url, fit_score, fit_reason, status, resume, source, extracted FROM jobs
        WHERE ${await queueWhere()} LIMIT 400`)) as any[];
      const ordered = queueOrder(jobs.map((j) => ({ ...j, ...jobTier(j), saved: j.source === "linkedin_saved", fit: j.fit_score == null ? null : Number(j.fit_score) })));
      const out: any[] = [];
      for (const j of ordered) {
        if (out.length >= want) break;
        if (max_tier && j.tier > max_tier) continue;
        const dup = await findDuplicate(j.company, j.role, j.url);
        if (dup) { await q("UPDATE jobs SET status = 'applied' WHERE id = $1 AND $2::text = 'submitted'", [j.id, dup.status]); continue; }
        const pv = ["fde", "ai_engineer", "gtm"].includes(j.resume) ? { variant: j.resume as Variant } : pickVariant(j.role);
        out.push({ scout_job_id: j.id, tier: j.tier, her_pick: j.saved, company: j.company, role: j.role, url: j.apply_url, ats: j.ats, resume: RESUME_FILES[pv.variant], fit: j.fit });
      }
      return ok({
        autopilot: (await getSetting("admin_autopilot")) !== false, mass_apps: await massToday(), queue: out,
        ...(out.length ? {} : { next: "Queue is empty. New saved jobs arrive through the Send to Jamie bookmarklet or jamie_postman_intake." }),
      });
    }
  );

  server.registerTool(
    "jamie_admin_prepare",
    {
      description: "Administrator: start one application. Code routes a LinkedIn job to the employer's own posting, checks duplicates and the daily mass cap, picks the resume, works out salary, opens the application record, fetches the application questions from the ATS API where it has one and pre-answers them (precheck), and returns a 15-minute resume link. include_kit true also returns the browser kit.",
      inputSchema: {
        company: z.string(), role: z.string(), url: z.string(),
        scout_job_id: z.number().int().optional(),
        job_description: z.string().optional().describe("Only for jobs not from Scout. With scout_job_id the server already has the posting; do not send it."),
        tier: z.enum(["mass", "quality"]).optional(),
        location: z.string().optional(),
        source: z.string().optional().describe("Where the job was found (LinkedIn, company site...)"),
        run_id: z.number().int().optional().describe("From jamie_admin_start_run"),
        worker_token: workerToken,
        force_after_gmail: z.boolean().optional().describe("Only when Vishwa says to apply despite a past confirmation from this company"),
        include_kit: z.boolean().optional().describe("Return the browser kit too (first application of a session or subagent)"),
        client: z.enum(["runner", "claude", "other"]).optional().describe("runner = the local Playwright runner"),
      },
    },
    async (a) => {
      // Network work (routing, ATS questions) happens outside the transaction.
      const jobRow = a.scout_job_id ? await one("SELECT id, company, role, url, location, description, resume, extracted, salary_min, salary_max FROM jobs WHERE id = $1", [a.scout_job_id]) : null;
      const route = jobRow
        ? await Promise.race([routeJob(jobRow), new Promise<null>((r) => setTimeout(() => r(null), 20000))]).catch(() => null) ?? { ats: detectAts(a.url), url: a.url, routed: "none" as const }
        : { ats: detectAts(a.url), url: a.url, routed: "direct" as const };
      const applyUrl = route.url;
      const ats = route.ats;
      const tierN = tierFor(ats);
      const apiQs = tierN === 1 ? await apiQuestions(applyUrl) : null;

      const res = await transaction(async ({ q, one }) => {
        const paused = await pausedReason(one);
        let dry = false;
        if (a.run_id) {
          if (!(await ownsRun(one, a.run_id, a.worker_token))) return { stop: true, reason: "Worker no longer owns this run." };
          const run = await one("SELECT cap, finished_at, dry_run FROM admin_runs WHERE id = $1", [a.run_id]);
          if (!run || run.finished_at) return { stop: true, reason: "run not open; call jamie_admin_start_run" };
          dry = !!run.dry_run;
          const counts = await one(`SELECT count(*) FILTER (WHERE status IN ('submitted', 'in_progress'))::int AS used,
            count(*) FILTER (WHERE status = 'in_progress')::int AS in_progress FROM applications WHERE run_id = $1`, [a.run_id]);
          if (a.worker_token && counts.in_progress > 0) return { stop: true, reason: "Reconcile the in-progress application before preparing another role." };
          if (counts.used >= run.cap) return { stop: true, reason: `run cap reached (${counts.used}/${run.cap}); call jamie_admin_finish_run` };
        }
        if (paused && !dry) return { stop: true, reason: paused };
        const dup = await findDuplicate(a.company, a.role, a.url, q) ?? (applyUrl !== a.url ? await findDuplicate(a.company, a.role, applyUrl, q) : null);
        if (dup) return { skip: true, reason: `already ${dup.status} (application #${dup.id})`, application: dup };
        const prior = a.force_after_gmail ? { checked: false } : await gmailPrior(a.company);
        if (prior.checked && (prior.confirmations ?? 0) > 0) {
          if (a.scout_job_id && !dry) await q("UPDATE jobs SET status = 'skipped' WHERE id = $1", [a.scout_job_id]);
          return { skip: true, reason: `Gmail has an application confirmation from ${a.company} in the last year, so this job was skipped. Move to the next job. If Vishwa wants it anyway, prepare again with force_after_gmail true.`, gmail: prior };
        }
        const tier = a.tier ?? "mass";
        if (tier === "mass" && !dry) {
          const m = await massToday(one);
          if (m.used >= m.cap) return { stop: true, reason: `daily mass cap reached (${m.used}/${m.cap}); tell Vishwa and stop mass apps for today` };
        }
        const retried = await one(`SELECT id, status FROM applications WHERE status IN ('retry','claude_queue') AND lower(company) = lower($1)
          AND (lower(role) = lower($2) OR status = 'retry') ORDER BY id DESC LIMIT 1`, [a.company, a.role]);
        const jd = a.job_description ?? jobRow?.description ?? "";
        const pv = pickVariant(a.role, jd);
        const range = jobRow?.salary_min && jobRow?.salary_max ? { min: Number(jobRow.salary_min), max: Number(jobRow.salary_max) } : extractSalary(jd);
        const autopilot = (await getSetting("admin_autopilot", one)) !== false;
        const app = await one(
          `INSERT INTO applications (company, role, url, location, ats, resume_used, tier, status, job_id, jd_text, source, autopilot, run_id, ats_tier, apply_url)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'in_progress',$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
          [a.company, a.role, a.url, a.location ?? jobRow?.location ?? null, ats, RESUME_FILES[pv.variant], tier, a.scout_job_id ? String(a.scout_job_id) : null, jd || null, a.source ?? "LinkedIn", autopilot, a.run_id ?? null, tierN, applyUrl]
        );
        if (a.scout_job_id) await q("UPDATE jobs SET status = 'handed_off' WHERE id = $1", [a.scout_job_id]);
        const lessons = await q(
          `SELECT left(lesson, 450) lesson FROM lessons WHERE topic = $1 OR topic = 'ats:any'
           ORDER BY (lesson ILIKE '%' || $2 || '%') DESC, id DESC LIMIT 5`, [`ats:${ats}`, a.company]);
        const play = { ...ATS_PLAYBOOK[ats] };
        const tier2Runner = a.client === "runner" && tierN === 2 && process.env.RUNNER_TIER2 === "1";
        if (retried || tier2Runner) play.handoff = undefined;
        if (retried) await q("UPDATE applications SET status = 'skipped', notes = concat_ws(E'\\n', notes, $2::text) WHERE id = $1", [retried.id, `Retried as application #${app.id}`]);
        return {
          app_id: app.id, ats, tierN, applyUrl, jd, pv, range, autopilot, play, lessons, prior, retried: !!retried, tier2Runner, dry,
        };
      });
      if ((res as any).stop || (res as any).skip) return ok(res);
      const r = res as any;
      // Precheck: answer the API's questions now, so a required question nothing can answer is parked before a browser opens.
      let precheck: any = null;
      if (apiQs && !r.play.handoff) {
        const appRow = await one("SELECT id, company, role, ats, jd_text, source FROM applications WHERE id = $1", [r.app_id]);
        const pre = await answerQuestions(appRow, apiQs.questions, { q, one }, { allowModel: true });
        precheck = { option: pre.option, filled: pre.filled.length, needs_writing: pre.needs_writing.map((n) => n.label), unanswerable_required: pre.unanswerable_required, blocked: pre.blocked, model_calls: pre.model_calls };
      }
      const park = precheck && (precheck.unanswerable_required.length || precheck.blocked.length);
      return ok({
        application_id: r.app_id, tier: r.tierN, ats: r.ats, apply_url: r.applyUrl, routed: route.routed,
        vishwa_signed_in: r.retried,
        gmail_checked: r.prior.checked ? { confirmations: 0, outreach: r.prior.outreach ?? 0 } : "not checked by server: search Gmail yourself before submitting",
        autopilot: r.autopilot, dry_run: r.dry,
        resume: { variant: r.pv.variant, filename: RESUME_FILES[r.pv.variant as Variant], why: r.pv.why, ...(r.play.handoff ? {} : { url: resumeLink(r.pv.variant), expires_in_min: 15 }) },
        salary: salaryFor(r.jd, r.range),
        upload_resume_to: r.play.resume, submit: r.play.submit ?? null, ats_notes: r.play.notes, lessons: r.lessons.map((l: any) => l.lesson),
        ...(apiQs ? { questions_source: apiQs.source, questions: apiQs.questions } : {}),
        ...(precheck ? { precheck } : {}),
        ...(r.tier2Runner ? { account: { portal_url: r.applyUrl, flow: "credential op on /api/runner, then email_code op" } } : {}),
        handoff: r.play.handoff ?? null,
        next: r.play.handoff
          ? `Call jamie_admin_done outcome "handoff" with reason "${r.play.handoff}".`
          : park
            ? "A required question can't be answered from the brain. Call jamie_admin_done outcome handoff with reason_code unanswerable_question; do not open the form."
            : "Open apply_url, run the kit, __jamie.scan(), jamie_admin_fill with every question, then await __jamie.run(values, resume.url, resume.filename).",
        ...(a.include_kit && !r.play.handoff ? { kit: KIT } : {}),
      });
    }
  );

  server.registerTool(
    "jamie_admin_resume",
    {
      description: "Administrator: the current approved resume (rendered live from Stylist). Default returns a 15-minute download link, not the file: attach it in the page with the playbook's attach snippet, or download it and upload it. Send have_sha256 from an earlier call to skip work when nothing changed. format=base64 only if your client can do neither.",
      inputSchema: {
        variant: z.enum(["fde", "ai_engineer", "gtm"]),
        format: z.enum(["link", "base64"]).optional(),
        have_sha256: z.string().optional().describe("sha256 of a copy you already saved this session"),
      },
    },
    async ({ variant, format, have_sha256 }) => {
      const r = await renderResume(variant);
      const base = { filename: r.filename, pages: r.pages, sha256: r.sha256 };
      if (have_sha256 && have_sha256 === r.sha256) return ok({ ...base, unchanged: true, next: "Reuse the copy you already have." });
      if (format === "base64") return ok({ ...base, bytes: r.pdf.length, base64: r.pdf.toString("base64") });
      return ok({ ...base, url: resumeLink(variant), expires_in_min: 15 });
    }
  );

  server.registerTool(
    "jamie_admin_fill",
    {
      description: "Administrator: send every question on the form (label, type, options, required, max_chars). Code answers in order: standard facts, the cached form plan, the answer bank, code templates for common questions, then one server-side model call from brain facts (validated and saved to the bank). Only what none of those can answer comes back in needs_writing. `option` says which tier finished the answers.",
      inputSchema: {
        application_id: z.number().int(),
        worker_token: workerToken,
        allow_model: z.boolean().optional().describe("Default true. false = never call the server model (needs_writing comes back instead)"),
        questions: z.array(z.object({ label: z.string(), type: z.string().optional(), options: z.array(z.string()).optional(), required: z.boolean().optional(), max_chars: z.number().int().optional() })),
      },
    },
    async ({ application_id, questions, worker_token, allow_model }) => {
      const application = await one("SELECT run_id FROM applications WHERE id = $1", [application_id]);
      if (application?.run_id && !(await ownsRun(one, application.run_id, worker_token))) {
        return ok({ stop: true, reason: "Worker no longer owns this run." });
      }
      const app = await one("SELECT id, company, role, ats, jd_text, source, status FROM applications WHERE id = $1", [application_id]);
      if (!app) return ok({ refused: true, reason: "no such application" });
      const r = await answerQuestions(app, questions as Question[], { q, one }, { allowModel: allow_model !== false });
      await q("UPDATE applications SET status = CASE WHEN status IN ('in_progress','retry') THEN 'in_progress' ELSE status END, form_plan_key = $2, updated_at = now() WHERE id = $1", [application_id, r.plan_key]);
      return ok({
        filled: r.filled, needs_writing: r.needs_writing, blocked: r.blocked, optional_left_blank: r.optional_left_blank,
        unanswerable_required: r.unanswerable_required, option: r.option, cache_hit: r.cache_hit, model_calls: r.model_calls,
        ...(r.needs_writing.length ? { rules_for_writing: [
          "Use only facts in Jamie's brain; mirror the posting's exact keywords where true",
          "Short and specific; her voice; no em dashes; never frame learning or ramping up as a challenge",
          "Run jamie_admin_check on everything you write, fix every problem, then submit",
        ] } : {}),
      });
    }
  );

  server.registerTool(
    "jamie_admin_check",
    {
      description: "Administrator: code checks for answers you wrote (em dashes, numbers not in the brain, length limits, learning-as-a-challenge framing, inflated titles). Fix and re-check until every answer is clean.",
      inputSchema: { answers: z.array(z.object({ question: z.string(), answer: z.string(), max_chars: z.number().int().optional() })) },
    },
    async ({ answers }) => {
      const nums = await brainNumbers();
      const results = answers.map((a) => ({ question: a.question, problems: checkAnswer(a.answer, { brainNumbers: nums, max_chars: a.max_chars }) }));
      return ok({ clean: results.every((r) => !r.problems.length), results });
    }
  );

  server.registerTool(
    "jamie_admin_done",
    {
      description: "Administrator: close out an application. outcome submitted (after the confirmation page shows), handoff (parked for Vishwa: sign-in, CAPTCHA, unanswerable question...), skipped, failed, or dry_run (runner test: filled, never submitted). Pass reason_code (or a reason the server maps to one) and finish_option (which option finished it: code, api, cache, model, claude, parked). pass_to_claude puts a handoff on Claude's fallback list instead of Vishwa's. For submitted, pass every answer that went in; code re-checks written answers, logs them and saves new ones to the answer bank.",
      inputSchema: {
        application_id: z.number().int(),
        worker_token: workerToken,
        outcome: z.enum(["submitted", "handoff", "skipped", "failed", "dry_run"]).describe("failed = something broke and it was NOT submitted (counts toward the auto-pause)"),
        answers: z.array(z.object({ question: z.string(), answer: z.string(), source: z.string().describe("standard:*, bank, resume, template, model, or written"), answer_id: z.number().int().optional() })).optional(),
        confirmation: z.string().optional().describe("Confirmation text or URL from the ATS"),
        reason: z.string().optional(),
        reason_code: z.enum(REASONS).optional(),
        finish_option: z.enum(FINISH_OPTIONS).optional(),
        park_url: z.string().optional().describe("Link to the filled page Vishwa finishes in one step"),
        pass_to_claude: z.boolean().optional(),
      },
    },
    async ({ application_id, outcome, answers, confirmation, reason, worker_token, reason_code, finish_option, park_url, pass_to_claude }) => transaction(async ({ q, one }) => {
      const application = await one("SELECT run_id FROM applications WHERE id = $1", [application_id]);
      if (application?.run_id && !(await ownsRun(one, application.run_id, worker_token))) {
        return ok({ stop: true, reason: "Worker no longer owns this run." });
      }
      const app = await one("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [application_id]);
      if (!app) return ok({ refused: true, reason: "no such application" });
      if (app.status === "submitted") {
        return ok({ submitted: application_id, already_recorded: true });
      }
      if (worker_token && outcome === "submitted" && !confirmation?.trim()) {
        return ok({ refused: true, reason: "A submission receipt is required." });
      }
      const code = outcome === "submitted" ? null : reason_code ?? reasonCode(reason) ?? (outcome === "handoff" ? "other" : null);
      if (outcome !== "submitted") {
        const toClaude = !!pass_to_claude && !(await codeOnly());
        const status = outcome === "handoff" && toClaude ? "claude_queue" : outcome;
        const option = outcome === "handoff" && !toClaude ? (finish_option && finish_option !== "claude" ? finish_option : "parked") : (finish_option ?? null);
        await q(`UPDATE applications SET status = $2, notes = concat_ws(E'\\n', notes, $3::text), handoff_reason = $4, reason_code = $5,
            finish_option = coalesce($6, finish_option), park_url = coalesce($7, park_url), updated_at = now() WHERE id = $1`,
          [application_id, status, reason ?? null, outcome === "handoff" ? reason ?? code ?? "needs Vishwa" : null, code, option, park_url ?? null]);
        if (outcome === "failed") {
          const paused = await recordOutcome("failed", reason ?? code ?? undefined, one, q);
          return ok({ recorded: "failed", application_id, reason_code: code, paused, next: paused ? "Stop the run now: jamie_admin_finish_run" : "Move to the next job" });
        }
        if (app.job_id && outcome === "skipped") await q("UPDATE jobs SET status = 'skipped' WHERE id::text = $1", [app.job_id]);
        return ok({ recorded: status, application_id, reason_code: code });
      }
      const written = (answers ?? []).filter((a) => ["written", "model", "template"].includes(a.source));
      const nums = await brainNumbers(q);
      const bad = written.map((a) => ({ question: a.question, problems: checkAnswer(a.answer, { brainNumbers: nums }) })).filter((r) => r.problems.length);
      if (bad.length) return ok({ refused: true, reason: "written answers still have problems; this should have been fixed before submitting", bad });
      for (const a of (answers ?? []).filter((x) => !x.source.startsWith("standard:") && x.source !== "resume")) {
        let answerId = a.answer_id ?? null;
        if (a.source === "written" && !answerId) {
          const row = await one("INSERT INTO answers (question, answer, question_type, company, approved, reusable, application_id) VALUES ($1,$2,'written_by_autopilot',$3,false,true,$4) RETURNING id", [a.question, a.answer, app.company, application_id]);
          answerId = row.id;
        } else if (answerId) await q("UPDATE answers SET times_used = times_used + 1, updated_at = now() WHERE id = $1", [answerId]);
        await q("INSERT INTO submitted_answers (application_id, question, answer, answer_id) VALUES ($1,$2,$3,$4)", [application_id, a.question, a.answer, answerId]);
      }
      await q("UPDATE applications SET status = 'submitted', submitted_at = now(), finish_option = $3, reason_code = $4, notes = concat_ws(E'\\n', notes, $2::text), updated_at = now() WHERE id = $1",
        [application_id, confirmation ? `Confirmation: ${confirmation}` : null, finish_option ?? "claude", reason_code ?? null]);
      if (app.job_id) await q("UPDATE jobs SET status = 'applied' WHERE id::text = $1", [app.job_id]);
      await recordOutcome("submitted", undefined, one, q);
      return ok({ submitted: application_id, logged_answers: (answers ?? []).length, written_answers_for_vishwa_to_review: written.length, mass_apps: await massToday(one) });
    })
  );

  server.registerTool(
    "jamie_admin_report",
    {
      description: "Administrator: what autopilot did. Default is compact: counts computed on the server plus active items only (parked jobs waiting on Vishwa, Claude's fallback list). detail true adds every submitted application and written answer.",
      inputSchema: { days: z.number().int().min(1).max(60).optional(), detail: z.boolean().optional() },
    },
    async ({ days, detail }) => {
      const d = String(days ?? 1);
      const c = await one(`SELECT count(*) FILTER (WHERE status = 'submitted' AND submitted_at > now() - ($1 || ' days')::interval)::int submitted,
          count(*) FILTER (WHERE status = 'submitted' AND confirmed_at IS NOT NULL AND submitted_at > now() - ($1 || ' days')::interval)::int confirmed,
          count(*) FILTER (WHERE status = 'handoff')::int parked, count(*) FILTER (WHERE status = 'claude_queue')::int for_claude
        FROM applications`, [d]);
      const parked = await q("SELECT id, company, role, reason_code, coalesce(park_url, apply_url, url) link FROM applications WHERE status = 'handoff' ORDER BY updated_at DESC LIMIT 25");
      const forClaude = await q("SELECT id, company, role, reason_code FROM applications WHERE status = 'claude_queue' ORDER BY updated_at LIMIT 25");
      const base = { counts: c, mass_apps_today: await massToday(), paused: await pausedReason(), parked, for_claude: forClaude };
      if (!detail) return ok(base);
      const submitted = await q("SELECT id, company, role, resume_used, finish_option, confirmed_at IS NOT NULL confirmed, submitted_at FROM applications WHERE status = 'submitted' AND submitted_at > now() - ($1 || ' days')::interval ORDER BY submitted_at DESC", [d]);
      const written = await q(`SELECT a.company, s.question, s.answer FROM submitted_answers s JOIN applications a ON a.id = s.application_id
        JOIN answers w ON w.id = s.answer_id WHERE w.question_type IN ('written_by_autopilot','written_by_model') AND s.approved_at > now() - ($1 || ' days')::interval ORDER BY s.id DESC`, [d]);
      return ok({ ...base, submitted, written_answers: written });
    }
  );

  server.registerTool(
    "jamie_admin_funnel",
    {
      description: "Administrator: the funnel by tier (saved, queued, attempted, submitted, confirmed), which option finished each application, and reason codes. Computed in SQL; no model.",
      inputSchema: { days: z.number().int().min(1).max(60).optional() },
    },
    async ({ days }) => ok({ days: days ?? 1, tiers: await funnel(days ?? 1) })
  );

  server.registerTool(
    "jamie_intake_saved_count",
    {
      description: "LinkedIn sync: send the number on the Saved pill before scanning. scan false means the count has not changed since the last full scan, so skip it. After a full scan, call again with scanned true to record the count.",
      inputSchema: { saved_count: z.number().int().min(0), scanned: z.boolean().optional() },
    },
    async ({ saved_count, scanned }) => {
      const last = await getSetting<number | null>("linkedin_saved_count");
      if (scanned) { await setSetting("linkedin_saved_count", saved_count); return ok({ recorded: saved_count }); }
      const known = typeof last === "number";
      return ok({ scan: !known || last !== saved_count, last_scanned_count: known ? last : null });
    }
  );
}
