// Administrator, code first. Database and network pieces of the auto-apply design: employer routing,
// the answer pipeline (standard -> form plan cache -> answer bank -> template -> one model call -> Claude),
// portal credentials, email codes, confirmation emails, the funnel and the admin cron.
import { createHash } from "node:crypto";
import { q as dbq, one as dbone, getSetting, setSetting } from "./db.js";
import { STANDARD, resolveStandard, numberTokens, detectAts, type Question, type Filled } from "./adminRules.js";
import { probeCompany, fetchBoard, getJson, detectBoard, type Posting } from "./scoutAts.js";
import { fetchAtsQuestions } from "./atsQuestions.js";
import { writeAnswer, writerIO, type WriterIO } from "./answerWriter.js";
import {
  tierFor, matchPosting, formPlanKey, normalizeLabel, templateAnswer, worstOption, buildFunnel, confirmationPause, missedSlots,
  extractEmailCode, emailCodeQuery, isConfirmation, confirmationQuery, loginDomainOk, portalPassword, credentialKey, encryptSecret, decryptSecret,
  type FinishOption, type Tier,
} from "./autoApply.js";
import { pacificParts } from "./postmanCronRules.js";

type Q = typeof dbq;
type One = typeof dbone;

// ---------- Brain helpers (shared with administrator.ts) ----------

export async function activeFactIds(query: Q = dbq): Promise<Set<number>> {
  return new Set((await query("SELECT id FROM facts WHERE active")).map((r: any) => r.id));
}

/** Every number in an active brain fact or an approved answer: the only numbers a written answer may use. */
export async function brainNumbers(query: Q = dbq): Promise<Set<string>> {
  const rows = await query("SELECT fact AS t FROM facts WHERE active UNION ALL SELECT answer AS t FROM answers WHERE approved");
  const out = new Set<string>();
  for (const r of rows as any[]) for (const t of numberTokens(String(r.t))) { out.add(t.base); if (t.unit) out.add(t.base + t.unit); }
  return out;
}

const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !/^(the|and|you|your|for|are|what|why|how|this|with|our|have|would|tell|about)$/.test(w)));
export const overlap = (a: string, b: string) => {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
};

// ---------- Employer routing (no model) ----------

export const routeIO = { probe: probeCompany, board: fetchBoard };
const ROUTE_TTL_DAYS = 7;

export type Board = { ats: string; token: string; external_id: string; url: string } | { none: true };

/**
 * Find the employer's own posting for a LinkedIn job by asking the public board APIs, matched by title.
 * The result is stored on the job (extracted.board) so this runs once per job per week.
 */
export async function routeJob(job: { id: number; company: string; role: string; url: string; location?: string | null; extracted?: any }, query: Q = dbq, io = routeIO): Promise<{ ats: string; url: string; routed: "direct" | "board" | "none" | "cached" }> {
  const direct = detectAts(job.url);
  if (tierFor(direct) < 3) return { ats: direct, url: job.url, routed: "direct" };
  const saved = job.extracted?.board as (Board & { routed_at?: string }) | undefined;
  if (saved && saved.routed_at && Date.now() - Date.parse(saved.routed_at) < ROUTE_TTL_DAYS * 86400000) {
    return "none" in saved ? { ats: direct, url: job.url, routed: "cached" } : { ats: saved.ats, url: saved.url, routed: "cached" };
  }
  let board: Board = { none: true };
  let posting: Posting | null = null;
  const found = await io.probe(job.company).catch(() => null);
  if (found) {
    const postings = (await io.board(found.ats, found.token).catch(() => null)) ?? [];
    posting = matchPosting(job.role, postings, job.location);
    if (posting) board = { ats: posting.ats, token: posting.token, external_id: posting.external_id, url: posting.url };
  }
  await query(`UPDATE jobs SET extracted = jsonb_set(coalesce(extracted, '{}'::jsonb), '{board}', $2::jsonb),
      description = CASE WHEN coalesce(description, '') = '' THEN $3 ELSE description END,
      salary_min = coalesce(salary_min, $4), salary_max = coalesce(salary_max, $5), updated_at = now() WHERE id = $1`,
    [job.id, JSON.stringify({ ...board, routed_at: new Date().toISOString() }), posting?.description ?? null, posting?.salary_min ?? null, posting?.salary_max ?? null]);
  return "none" in board ? { ats: direct, url: job.url, routed: "none" } : { ats: board.ats, url: board.url, routed: "board" };
}

export function jobTier(j: { url: string; extracted?: any }): { ats: string; tier: Tier; apply_url: string } {
  const b = j.extracted?.board;
  if (b && !b.none && b.ats && b.url) return { ats: b.ats, tier: tierFor(b.ats), apply_url: b.url };
  if (j.extracted?.apply_type === "easy_apply") return { ats: "linkedin_easy_apply", tier: 3, apply_url: j.url };
  const ats = detectAts(j.url);
  return { ats, tier: tierFor(ats), apply_url: j.url };
}

export const questionIO = { fetchJson: (u: string) => getJson(u, 8000) };
export async function apiQuestions(url: string, io = questionIO) {
  return fetchAtsQuestions(url, io.fetchJson).catch(() => null);
}

// ---------- The answer pipeline ----------

const stdValue = (id: string) => STANDARD.find((s) => s.id === id)!.value({});

export type FillResult = {
  filled: (Filled & { answer_id?: number })[];
  needs_writing: { label: string; options?: string[]; max_chars?: number; required?: boolean; start_from: any[] }[];
  blocked: { label: string; blocked: string }[];
  optional_left_blank: string[];
  unanswerable_required: string[];
  option: FinishOption;
  plan_key: string;
  cache_hit: boolean;
  model_calls: number;
};

/** Pick ~40 brain facts most related to the question and posting, for the one model call. */
async function factsFor(query: Q, question: string, jd: string): Promise<string[]> {
  const rows = (await query("SELECT fact FROM facts WHERE active AND category NOT IN ('rules','eeo','contact','resume_routing','preferences')")) as any[];
  const key = `${question} ${jd.slice(0, 2000)}`;
  return rows.map((r) => ({ f: String(r.fact), s: overlap(key, r.fact) })).sort((a, b) => b.s - a.s).slice(0, 40).map((x) => x.f);
}

export async function answerQuestions(
  app: { id: number; company: string; role: string; ats: string | null; jd_text: string | null; source: string | null },
  questions: Question[],
  db: { q: Q; one: One },
  opts: { allowModel: boolean; writer?: WriterIO; env?: NodeJS.ProcessEnv } = { allowModel: true },
): Promise<FillResult> {
  const { q, one } = db;
  const facts = await activeFactIds(q);
  const jd = app.jd_text ?? "";
  const ctx = { jd, source: app.source ?? "LinkedIn" };
  const reuse = (await getSetting("admin_reuse_unapproved_answers", one)) !== false;
  const bankAll = (await q(`SELECT id, question, answer, company, approved FROM answers
    WHERE reusable AND (approved OR ($1::boolean AND question_type IN ('written_by_autopilot','written_by_model')))`, [reuse])) as any[];
  // An unapproved answer that names its own company is only reused for that company.
  const bank = bankAll.filter((b) => b.approved || !b.company || b.company.toLowerCase() === app.company.toLowerCase() || !String(b.answer).toLowerCase().includes(String(b.company).toLowerCase()));
  const labels = questions.filter((x) => x.type !== "hidden").map((x) => x.label);
  const key = formPlanKey(app.ats ?? "other", labels);
  const planRow = await one("SELECT plan FROM form_plans WHERE key = $1", [key]);
  const plan: Record<string, { kind: string; answer_id?: number }> = planRow?.plan ?? {};
  const templOk = [34, 16].every((f) => facts.has(f));
  const slots = { company: app.company, role: app.role, jd, title: stdValue("current_title"), employer: stdValue("current_company"), portfolio: stdValue("portfolio") };
  const env = opts.env ?? process.env;
  const modelOn = opts.allowModel && !!env.ANTHROPIC_API_KEY && (await getSetting("admin_model_answers", one)) !== false;
  let nums: Set<string> | null = null;

  const out: FillResult = { filled: [], needs_writing: [], blocked: [], optional_left_blank: [], unanswerable_required: [], option: "code", plan_key: key, cache_hit: false, model_calls: 0 };
  const used: FinishOption[] = [];
  const newPlan: typeof plan = {};

  for (const qn of questions) {
    if (qn.type === "hidden") continue;
    const n = normalizeLabel(qn.label);
    if (/resume|\bcv\b/i.test(qn.label) && (qn.type === "file" || /upload|attach/i.test(qn.label))) {
      out.filled.push({ label: qn.label, value: "upload resume", source: "resume", fact_ids: [] }); newPlan[n] = { kind: "resume" }; used.push("code"); continue;
    }
    if (qn.type === "file") { // other attachments (cover letter file, transcript): optional ones stay blank
      if (qn.required) { out.needs_writing.push({ label: qn.label, required: true, start_from: [] }); out.unanswerable_required.push(qn.label); used.push("claude"); }
      else { out.optional_left_blank.push(qn.label); newPlan[n] = { kind: "skip" }; }
      continue;
    }
    const s = resolveStandard(qn, ctx, facts);
    if (s && "blocked" in s) { out.blocked.push(s); continue; }
    if (s) { out.filled.push(s); newPlan[n] = { kind: "standard" }; used.push("code"); continue; }

    const cached = plan[n];
    if (cached?.kind === "bank" && cached.answer_id) {
      const b = bank.find((x) => x.id === cached.answer_id);
      if (b && (!qn.max_chars || b.answer.length <= qn.max_chars)) {
        out.filled.push({ label: qn.label, value: b.answer, source: "bank", fact_ids: [], answer_id: b.id }); newPlan[n] = cached; used.push("cache"); continue;
      }
    }
    if (cached?.kind === "skip" && qn.required === false && !qn.options?.length) { out.optional_left_blank.push(qn.label); newPlan[n] = cached; continue; }

    if (!qn.options?.length) {
      const exact = bank.find((b) => normalizeLabel(b.question) === n && (!qn.max_chars || b.answer.length <= qn.max_chars));
      const best = exact ? { b: exact, score: 1 } : bank.map((b) => ({ b, score: overlap(qn.label, b.question) })).sort((x, y) => y.score - x.score)[0];
      if (best && best.score >= 0.75 && (!qn.max_chars || best.b.answer.length <= qn.max_chars)) {
        out.filled.push({ label: qn.label, value: best.b.answer, source: "bank", fact_ids: [], answer_id: best.b.id }); newPlan[n] = { kind: "bank", answer_id: best.b.id }; used.push("cache"); continue;
      }
      if (templOk) {
        const t = templateAnswer(qn.label, slots, qn.max_chars);
        if (t) { out.filled.push({ label: qn.label, value: t, source: "template", fact_ids: [34, 16] }); newPlan[n] = { kind: "template" }; used.push("code"); continue; }
      }
    }
    if (qn.required === false && !qn.options?.length) { out.optional_left_blank.push(qn.label); newPlan[n] = { kind: "skip" }; continue; }

    if (modelOn && !qn.options?.length) {
      nums ??= await brainNumbers(q);
      out.model_calls++;
      const w = await writeAnswer({ question: qn.label, max_chars: qn.max_chars, company: app.company, role: app.role, jd, facts: await factsFor(q, qn.label, jd) }, nums, opts.writer ?? writerIO, env);
      await q("INSERT INTO admin_model_usage (application_id, question, model, input_tokens, output_tokens, outcome) VALUES ($1,$2,$3,$4,$5,$6)",
        [app.id, qn.label.slice(0, 300), env.ADMIN_ANSWER_MODEL || env.ANTHROPIC_MODEL || "claude-haiku-4-5", "tokens" in w ? w.tokens.input : null, "tokens" in w ? w.tokens.output : null, "answer" in w ? "ok" : w.error]);
      if ("answer" in w) {
        const row = await one("INSERT INTO answers (question, answer, question_type, company, approved, reusable, application_id) VALUES ($1,$2,'written_by_model',$3,false,true,$4) RETURNING id", [qn.label, w.answer, app.company, app.id]);
        out.filled.push({ label: qn.label, value: w.answer, source: "model", fact_ids: [], answer_id: row.id }); newPlan[n] = { kind: "bank", answer_id: row.id }; used.push("model"); continue;
      }
    }
    const near = bank.map((b) => ({ id: b.id, question: b.question, answer: b.answer, score: overlap(qn.label, b.question) })).filter((x) => x.score >= 0.3).sort((x, y) => y.score - x.score).slice(0, 3);
    out.needs_writing.push({ label: qn.label, options: qn.options, max_chars: qn.max_chars, required: qn.required, start_from: near });
    if (qn.required !== false) out.unanswerable_required.push(qn.label);
    used.push("claude");
  }

  out.cache_hit = !!planRow && !out.needs_writing.length && !out.blocked.length && labels.every((l) => !!plan[normalizeLabel(l)]);
  out.option = out.cache_hit && !used.includes("model") ? "cache" : worstOption(used);
  if (!out.needs_writing.length && !out.blocked.length) {
    await q(`INSERT INTO form_plans (key, ats, labels, plan) VALUES ($1,$2,$3,$4)
      ON CONFLICT (key) DO UPDATE SET plan = EXCLUDED.plan, hits = form_plans.hits + 1, updated_at = now()`, [key, app.ats ?? "other", labels, JSON.stringify(newPlan)]);
  }
  return out;
}

// ---------- Portal credentials (runner only; never returned over MCP) ----------

const host = (u: string) => new URL(u).hostname.toLowerCase();

/** Look up, or create, the login for one employer portal. The password leaves the server only for a page on the
 * portal's own host. A new account uses JAMIE_PORTAL_PASSWORD, then the fixed variant, then random. */
export async function portalCredential(a: { employer: string; ats: string; portal_url: string; page_url: string; create?: boolean; username?: string }, env = process.env, query: Q = dbq, find: One = dbone) {
  if (!loginDomainOk(a.page_url, a.portal_url)) return { refused: true as const, reason: "page is not on the portal's own https host" };
  const key = credentialKey(env.CREDENTIAL_KEY);
  const h = host(a.portal_url);
  const row = await find("SELECT * FROM portal_credentials WHERE host = $1 ORDER BY verified DESC, id DESC LIMIT 1", [h]);
  if (row && !a.create) return { id: row.id, username: row.username, password: decryptSecret(row.password_box, key), variant: row.password_variant, exists: true };
  if (!a.create) return { none: true as const };
  const base = env.JAMIE_PORTAL_PASSWORD;
  if (!base || base.length < 10) return { refused: true as const, reason: "JAMIE_PORTAL_PASSWORD is not set (10+ characters)" };
  const username = a.username ?? env.JAMIE_PORTAL_EMAIL;
  if (!username) return { refused: true as const, reason: "JAMIE_PORTAL_EMAIL is not set" };
  const variant = row ? row.password_variant + 1 : 0;
  const password = portalPassword(base, variant);
  const saved = await find(`INSERT INTO portal_credentials (employer, ats, portal_url, host, username, password_box, password_variant)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (host, username) DO UPDATE SET password_box = EXCLUDED.password_box, password_variant = EXCLUDED.password_variant, verified = false
    RETURNING id`, [a.employer, a.ats, a.portal_url, h, username, encryptSecret(password, key), variant]);
  return { id: saved.id, username, password, variant, exists: false };
}

export async function credentialResult(id: number, ok: boolean, query: Q = dbq) {
  await query(ok ? "UPDATE portal_credentials SET verified = true, last_login_at = now() WHERE id = $1" : "UPDATE portal_credentials SET verified = false WHERE id = $1", [id]);
  return { recorded: true };
}

// ---------- Email codes (runner only) ----------

export type GmailIO = { token: () => Promise<string>; get: (token: string, path: string) => Promise<{ status: number; json: any }> };

function bodyParts(payload: any): { text: string; html: string } {
  let text = "", html = "";
  const walk = (p: any) => {
    if (!p) return;
    const data = p.body?.data ? Buffer.from(String(p.body.data).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "";
    if (p.mimeType === "text/plain") text += data; else if (p.mimeType === "text/html") html += data;
    (p.parts ?? []).forEach(walk);
  };
  walk(payload);
  return { text: text || html.replace(/<[^>]+>/g, " "), html };
}

/** One search for a code or verification link sent to the plus address from the portal's domain in the last 10 minutes,
 * newer than since_ms. The runner polls this for up to 90 seconds, retries once, then parks the job. */
export async function findEmailCode(a: { to: string; from_domain: string; since_ms: number }, io: GmailIO) {
  const token = await io.token();
  const list = await io.get(token, `messages?maxResults=5&q=${encodeURIComponent(emailCodeQuery(a.to, a.from_domain))}`);
  if (list.status !== 200) return { error: `Gmail HTTP ${list.status}` };
  for (const m of list.json?.messages ?? []) {
    const full = await io.get(token, `messages/${m.id}?format=full`);
    if (full.status !== 200) continue;
    if (Number(full.json?.internalDate ?? 0) < a.since_ms) continue;
    const { text, html } = bodyParts(full.json?.payload);
    const hit = extractEmailCode(text, html);
    if (hit) return hit;
  }
  return { none: true };
}

// ---------- Confirmations, funnel, auto-pause ----------

/** Mark submitted applications confirmed when their confirmation email has arrived. */
export async function scanConfirmations(io: GmailIO, query: Q = dbq, limit = 25) {
  const apps = (await query(`SELECT id, company, submitted_at FROM applications WHERE status = 'submitted' AND confirmed_at IS NULL
    AND submitted_at > now() - interval '14 days' ORDER BY submitted_at DESC LIMIT $1`, [limit])) as any[];
  if (!apps.length) return { checked: 0, confirmed: 0 };
  const token = await io.token();
  let confirmed = 0;
  for (const a of apps) {
    const r = await io.get(token, `messages?maxResults=3&q=${encodeURIComponent(confirmationQuery(a.company, 15))}`);
    if (r.status !== 200) continue;
    for (const m of r.json?.messages ?? []) {
      const meta = await io.get(token, `messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`);
      if (meta.status !== 200) continue;
      const hdr = (n: string) => (meta.json?.payload?.headers ?? []).find((h: any) => h.name === n)?.value ?? "";
      if (Number(meta.json?.internalDate ?? 0) < new Date(a.submitted_at).getTime() - 3600000) continue;
      if (isConfirmation({ subject: hdr("Subject"), snippet: meta.json?.snippet, from: hdr("From") }, a.company)) {
        await query("UPDATE applications SET confirmed_at = to_timestamp($2 / 1000.0), confirmation_source = 'gmail' WHERE id = $1 AND confirmed_at IS NULL", [a.id, Number(meta.json.internalDate)]);
        confirmed++; break;
      }
    }
  }
  return { checked: apps.length, confirmed };
}

export async function funnel(days = 1, query: Q = dbq) {
  const jobs = (await query(`SELECT url, extracted, status FROM jobs WHERE (source = 'linkedin_saved' OR status IN ('shortlisted','handed_off','applied'))
    AND greatest(found_at, coalesce(saved_seen_at, found_at)) > now() - make_interval(days => $1)`, [days])) as any[];
  const apps = (await query(`SELECT ats_tier, ats, url, status, confirmed_at IS NOT NULL AS confirmed, reason_code, finish_option FROM applications
    WHERE created_at > now() - make_interval(days => $1) AND status <> 'dry_run'`, [days])) as any[];
  return buildFunnel(
    jobs.map((j) => ({ tier: jobTier(j).tier, status: j.status })),
    apps.map((a) => ({ tier: (a.ats_tier ?? tierFor(a.ats)) as Tier, status: a.status, confirmed: a.confirmed, reason: a.reason_code, option: a.finish_option })),
  );
}

export async function maybeAutoPause(find: One = dbone, execute: Q = dbq) {
  // If no confirmation has ever been matched, the server's mailbox is probably not the one applications use:
  // that is a setup problem (shown in the digest), not a reason to pause.
  const ever = await find("SELECT count(*)::int n FROM applications WHERE confirmed_at IS NOT NULL AND confirmed_at > now() - interval '30 days'");
  if (!ever?.n) return null;
  const s = await find(`SELECT count(*)::int aged_submitted, count(confirmed_at)::int aged_confirmed FROM applications
    WHERE status = 'submitted' AND submitted_at BETWEEN now() - interval '7 days' AND now() - interval '1 day'`);
  const why = confirmationPause(s ?? { aged_submitted: 0, aged_confirmed: 0 },
    Number((await getSetting("admin_confirm_min_sample", find)) ?? 10), Number((await getSetting("admin_confirm_min_rate", find)) ?? 0.3));
  const paused = await getSetting<string | null>("admin_paused_reason", find);
  if (why && (!paused || paused === "null")) { await setSetting("admin_paused_reason", why, execute); return why; }
  return null;
}

/** Plain-text daily digest: funnel by tier with options and reasons, parked jobs with links, model calls. */
export async function adminDigest(query: Q = dbq) {
  const f = await funnel(1, query);
  const parked = (await query(`SELECT company, role, coalesce(park_url, apply_url, url) link, reason_code FROM applications
    WHERE status = 'handoff' AND updated_at > now() - interval '1 day' ORDER BY updated_at DESC LIMIT 30`)) as any[];
  const model = (await query("SELECT count(*)::int n, coalesce(sum(input_tokens + output_tokens), 0)::int t FROM admin_model_usage WHERE created_at > now() - interval '1 day'"))[0] as any;
  const lines = ["Jamie auto-apply, last 24 hours", ""];
  for (const r of f) {
    lines.push(`Tier ${r.tier}: saved ${r.saved}, queued ${r.queued}, attempted ${r.attempted}, submitted ${r.submitted}, confirmed ${r.confirmed}`);
    if (Object.keys(r.options).length) lines.push(`  finished by: ${Object.entries(r.options).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    if (Object.keys(r.reasons).length) lines.push(`  reasons: ${Object.entries(r.reasons).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  }
  lines.push("", `Server model calls: ${model?.n ?? 0} (${model?.t ?? 0} tokens)`);
  const conf = (await query(`SELECT count(*) FILTER (WHERE confirmed_at IS NOT NULL)::int c, count(*)::int n FROM applications
    WHERE status = 'submitted' AND submitted_at > now() - interval '7 days'`))[0] as any;
  if (conf?.n >= 5 && !conf.c) lines.push(`Setup check: none of ${conf.n} submissions this week matched a confirmation email. Applications use ${process.env.JAMIE_APPLY_EMAIL ?? "vishwamehta1029@gmail.com"}; the server reads ${process.env.GMAIL_APPLY_REFRESH_TOKEN ? "that inbox and " : ""}${process.env.GMAIL_SENDER ?? "its sending inbox"}. Set GMAIL_APPLY_REFRESH_TOKEN or forward that inbox (docs/auto-apply.md). The confirmation auto-pause stays off until one matches.`);
  if (parked.length) { lines.push("", "Parked for you (one step each):"); for (const p of parked) lines.push(`- ${p.company}: ${p.role} [${p.reason_code ?? "other"}] ${p.link ?? ""}`); }
  const paused = await getSetting<string | null>("admin_paused_reason");
  if (paused && paused !== "null") lines.unshift(`PAUSED: ${paused}`, "");
  return lines.join("\n");
}

export async function missedRunCheck(now: Date, query: Q = dbq) {
  const runs = (await query("SELECT started_at FROM admin_runs WHERE started_at > now() - interval '30 hours' AND NOT dry_run")) as any[];
  const p = pacificParts(now);
  return missedSlots(p, runs.map((r) => pacificParts(new Date(r.started_at))));
}

/** Hash for alert dedupe keys. */
export const shortHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 12);
export { detectBoard };
