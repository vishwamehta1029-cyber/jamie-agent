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
import { gmailToken, gmail } from "./entrepreneur.js";
import {
  pickVariant, salaryFor, resolveStandard, checkAnswer, numberTokens, detectAts, normRole,
  ATS_PLAYBOOK, RESUME_FILES, type Variant, type Question, type Filled,
} from "./adminRules.js";

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

async function activeFactIds(query = q): Promise<Set<number>> {
  return new Set((await query("SELECT id FROM facts WHERE active")).map((r: any) => r.id));
}

/** Every number that appears in an active brain fact or an approved answer: the only numbers a written answer may use. */
async function brainNumbers(query = q): Promise<Set<string>> {
  const rows = await query("SELECT fact AS t FROM facts WHERE active UNION ALL SELECT answer AS t FROM answers WHERE approved");
  const out = new Set<string>();
  for (const r of rows as any[]) for (const t of numberTokens(String(r.t))) { out.add(t.base); if (t.unit) out.add(t.base + t.unit); }
  return out;
}

const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !/^(the|and|you|your|for|are|what|why|how|this|with|our|have|would|tell|about)$/.test(w)));
const overlap = (a: string, b: string) => {
  const A = tokens(a), B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return n / Math.min(A.size, B.size);
};

export async function findDuplicate(company: string, role: string, url?: string | null, query = q) {
  const rows = await query("SELECT id, company, role, url, status, submitted_at FROM applications WHERE lower(company) = lower($1) AND status NOT IN ('skipped','failed','retry')", [company]);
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
  if (!process.env.GMAIL_REFRESH_TOKEN) return { checked: false };
  try {
    const token = await gmailToken();
    const name = company.replace(/["()]/g, " ").replace(/\s+/g, " ").trim();
    const count = async (query: string) => {
      const r = await gmail(token, `messages?maxResults=3&q=${encodeURIComponent(query)}`);
      if (r.status !== 200) throw new Error(`Gmail HTTP ${r.status}`);
      return (r.json?.messages ?? []).length as number;
    };
    const confirmations = await count(`"${name}" ("thank you for applying" OR "application received" OR "we received your application" OR "thanks for applying") newer_than:365d -in:sent`);
    const outreach = await count(`in:sent "${name}" newer_than:365d`);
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
      description: "Administrator: start an autopilot run (call first, every time). Returns run_id and the per-run cap, or stop if autopilot paused itself. Also closes out applications a crashed run left half-done (they go to Vishwa to check, never retried).",
      inputSchema: { trigger: z.string().optional().describe("scheduled, or what Vishwa asked"), platform: platform.optional() },
    },
    async ({ trigger, platform }) => {
      const paused = await pausedReason();
      if (paused) return ok({ stop: true, reason: paused, fix: "Vishwa checks the failures, then says to unpause (jamie_admin_unpause)" });
      const stale = await q(`UPDATE applications SET status = 'handoff', handoff_reason = 'A run stopped mid-application; check whether it was submitted', updated_at = now()
        WHERE status = 'in_progress' AND autopilot AND updated_at < now() - interval '2 hours'
        AND NOT EXISTS (SELECT 1 FROM admin_runs r WHERE r.id = applications.run_id AND r.finished_at IS NULL AND r.worker_token IS NOT NULL)
        RETURNING company, role`);
      const cap = Number((await getSetting("admin_run_cap")) ?? 15);
      const token = platform ? randomUUID() : null;
      const run = await one("INSERT INTO admin_runs (cap, trigger, worker_platform, worker_token, heartbeat_at) VALUES ($1, $2, $3, $4, CASE WHEN $4::uuid IS NOT NULL THEN now() END) RETURNING id", [cap, trigger ?? null, platform ?? null, token]);
      return ok({ run_id: run.id, ...(token ? { worker_token: token } : {}), cap, mass_apps: await massToday(), stale_moved_to_handoff: stale, next: "jamie_admin_queue, then prepare each job with this run_id" });
    }
  );

  server.registerTool(
    "jamie_admin_finish_run",
    {
      description: "Administrator: end a run and get its summary (submitted, answers Jamie wrote, handoffs, failures). Put the summary in the handoff and the final message.",
      inputSchema: { run_id: z.number().int(), worker_token: workerToken },
    },
    async ({ run_id, worker_token }) => transaction(async ({ q, one }) => {
      if (!(await ownsRun(one, run_id, worker_token))) return ok({ stop: true, reason: "Worker no longer owns this run." });
      const apps = await q("SELECT id, company, role, url, status, resume_used, handoff_reason, notes FROM applications WHERE run_id = $1 ORDER BY id", [run_id]);
      if (worker_token && apps.some((app) => app.status === "in_progress")) {
        return ok({ stop: true, reason: "Reconcile the in-progress application before finishing." });
      }
      const written = await q(`SELECT a.company, s.question, s.answer FROM submitted_answers s JOIN applications a ON a.id = s.application_id
        JOIN answers w ON w.id = s.answer_id WHERE a.run_id = $1 AND w.question_type = 'written_by_autopilot'`, [run_id]);
      const by = (st: string) => (apps as any[]).filter((a) => a.status === st);
      const summary = {
        submitted: by("submitted").map((a) => `${a.company}: ${a.role} (${a.resume_used})`),
        handoffs: by("handoff").map((a) => `${a.company}: ${a.role} (${a.handoff_reason}) ${a.url}`),
        failed: by("failed").map((a) => `${a.company}: ${a.role} (${String(a.notes ?? "").split("\n").pop()})`),
        skipped: by("skipped").length,
        written_answers: written,
        paused: await pausedReason(one),
        mass_apps_today: await massToday(one),
      };
      const finished = await one("UPDATE admin_runs SET finished_at = now(), summary = $2 WHERE id = $1 AND finished_at IS NULL AND worker_token IS NOT DISTINCT FROM $3::uuid RETURNING id", [run_id, JSON.stringify(summary), worker_token ?? null]);
      if (!finished) return ok({ stop: true, reason: "Worker no longer owns this run." });
      return ok(summary);
    })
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
      description: "Administrator: the next jobs to apply to. Vishwa's LinkedIn saved jobs come first (her picks), then Scout's shortlist by fit. Duplicates are already removed in code; each comes with its resume pick and ATS. If it's empty, read her LinkedIn Jobs tracker (Saved) and add each job with jamie_scout_add_job source linkedin_saved.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional() },
    },
    async ({ limit }) => {
      const jobs = await q("SELECT id, company, role, url, fit_score, fit_reason, status, resume, source FROM jobs WHERE status IN ('shortlisted','handed_off') ORDER BY (source = 'linkedin_saved') DESC, fit_score DESC NULLS LAST, id LIMIT 200");
      const out: any[] = [];
      for (const j of jobs as any[]) {
        if (out.length >= (limit ?? 10)) break;
        const dup = await findDuplicate(j.company, j.role, j.url);
        if (dup) { await q("UPDATE jobs SET status = 'applied' WHERE id = $1 AND $2::text = 'submitted'", [j.id, dup.status]); continue; }
        const ats = detectAts(j.url);
        const pv = ["fde", "ai_engineer", "gtm"].includes(j.resume) ? { variant: j.resume as Variant } : pickVariant(j.role);
        out.push({ scout_job_id: j.id, her_pick: j.source === "linkedin_saved", company: j.company, role: j.role, url: j.url, ats, resume: RESUME_FILES[pv.variant], fit: j.fit_score, why: j.fit_reason, needs_vishwa: ATS_PLAYBOOK[ats]?.handoff ?? null });
      }
      return ok({
        autopilot: (await getSetting("admin_autopilot")) !== false, mass_apps: await massToday(), queue: out,
        ...(out.length ? {} : { next: "Queue is empty: open https://www.linkedin.com/jobs-tracker/ (Saved), and for each saved job open it, get_page_text, and send it to jamie_scout_add_job with source linkedin_saved and external_id = the LinkedIn job id. Then call jamie_admin_queue again." }),
      });
    }
  );

  server.registerTool(
    "jamie_admin_prepare",
    {
      description: "Administrator: start one application. Code checks duplicates and the daily mass cap, picks the resume, works out salary, opens the application record, and returns the ATS playbook, past lessons and a 15-minute resume link (resume.url), so jamie_admin_resume is not needed. include_kit true also returns the browser kit, so jamie_playbook include_kit is not needed.",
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
      },
    },
    async (a) => transaction(async ({ q, one }) => {
      const paused = await pausedReason(one);
      if (paused) return ok({ stop: true, reason: paused });
      if (a.run_id) {
        if (!(await ownsRun(one, a.run_id, a.worker_token))) return ok({ stop: true, reason: "Worker no longer owns this run." });
        const run = await one("SELECT cap, finished_at FROM admin_runs WHERE id = $1", [a.run_id]);
        if (!run || run.finished_at) return ok({ stop: true, reason: "run not open; call jamie_admin_start_run" });
        const counts = await one(`SELECT count(*) FILTER (WHERE status IN ('submitted', 'in_progress'))::int AS used,
          count(*) FILTER (WHERE status = 'in_progress')::int AS in_progress FROM applications WHERE run_id = $1`, [a.run_id]);
        if (a.worker_token && counts.in_progress > 0) return ok({ stop: true, reason: "Reconcile the in-progress application before preparing another role." });
        const used = counts.used;
        if (used >= run.cap) return ok({ stop: true, reason: `run cap reached (${used}/${run.cap}); call jamie_admin_finish_run` });
      }
      const dup = await findDuplicate(a.company, a.role, a.url, q);
      if (dup) return ok({ skip: true, reason: `already ${dup.status} (application #${dup.id})`, application: dup });
      const prior = a.force_after_gmail ? { checked: false } : await gmailPrior(a.company);
      if (prior.checked && (prior.confirmations ?? 0) > 0) {
        if (a.scout_job_id) await q("UPDATE jobs SET status = 'skipped' WHERE id = $1", [a.scout_job_id]);
        return ok({ skip: true, reason: `Gmail has an application confirmation from ${a.company} in the last year, so this job was skipped. Move to the next job. If Vishwa wants it anyway, prepare again with force_after_gmail true.`, gmail: prior });
      }
      const tier = a.tier ?? "mass";
      if (tier === "mass") {
        const m = await massToday(one);
        if (m.used >= m.cap) return ok({ stop: true, reason: `daily mass cap reached (${m.used}/${m.cap}); tell Vishwa and stop mass apps for today` });
      }
      const ats = detectAts(a.url);
      const signedIn = await one("SELECT id FROM applications WHERE status = 'retry' AND lower(company) = lower($1) LIMIT 1", [a.company]);
      // Use the posting Scout already stored, so the model never copies it into this call
      const job = a.scout_job_id ? await one("SELECT description, resume FROM jobs WHERE id = $1", [a.scout_job_id]) : null;
      const jd = a.job_description ?? job?.description ?? "";
      const pv = pickVariant(a.role, jd);
      const range = extractSalary(jd);
      const autopilot = (await getSetting("admin_autopilot", one)) !== false;
      const app = await one(
        `INSERT INTO applications (company, role, url, location, ats, resume_used, tier, status, job_id, jd_text, source, autopilot, run_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'in_progress',$8,$9,$10,$11,$12) RETURNING id`,
        [a.company, a.role, a.url, a.location ?? null, ats, RESUME_FILES[pv.variant], tier, a.scout_job_id ? String(a.scout_job_id) : null, jd || null, a.source ?? "LinkedIn", autopilot, a.run_id ?? null]
      );
      if (a.scout_job_id) await q("UPDATE jobs SET status = 'handed_off' WHERE id = $1", [a.scout_job_id]);
      const lessons = await q(
        `SELECT left(lesson, 450) lesson FROM lessons WHERE topic = $1 OR topic = 'ats:any'
         ORDER BY (lesson ILIKE '%' || $2 || '%') DESC, id DESC LIMIT 5`, [`ats:${ats}`, a.company]);
      const play = { ...ATS_PLAYBOOK[ats] };
      if (signedIn) { play.handoff = undefined; await q("UPDATE applications SET status = 'skipped', notes = concat_ws(E'\\n', notes, 'Retried after Vishwa signed in') WHERE id = $1", [signedIn.id]); }
      return ok({
        vishwa_signed_in: !!signedIn,
        application_id: app.id,
        gmail_checked: prior.checked ? { confirmations: 0, outreach: (prior as any).outreach ?? 0 } : "not checked by server: search Gmail yourself before submitting",
        autopilot,
        resume: { variant: pv.variant, filename: RESUME_FILES[pv.variant], why: pv.why, ...(play.handoff ? {} : { url: resumeLink(pv.variant), expires_in_min: 15 }) },
        salary: salaryFor(jd, range),
        ats, upload_resume_to: play.resume, ats_notes: play.notes, lessons: lessons.map((l: any) => l.lesson),
        handoff: play.handoff ?? null,
        next: play.handoff
          ? `Call jamie_admin_done outcome "handoff" with reason "${play.handoff}".`
          : "Open the form, run the kit, __jamie.scan(), jamie_admin_fill with every question, then await __jamie.run(values, resume.url, resume.filename).",
        ...(a.include_kit && !play.handoff ? { kit: KIT } : {}),
      });
    })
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
      description: "Administrator: send every question on the form (label, type, options, required, max_chars). Code answers all factual ones (contact, links, work authorization, sponsorship, salary, start date, education, EEO, yes/no logistics) and reuses saved answers. Only needs_writing comes back for you to write, using the posting's exact keywords and only facts from the brain.",
      inputSchema: {
        application_id: z.number().int(),
        worker_token: workerToken,
        questions: z.array(z.object({ label: z.string(), type: z.string().optional(), options: z.array(z.string()).optional(), required: z.boolean().optional(), max_chars: z.number().int().optional() })),
      },
    },
    async ({ application_id, questions, worker_token }) => transaction(async ({ q, one }) => {
      const application = await one("SELECT run_id FROM applications WHERE id = $1", [application_id]);
      if (application?.run_id && !(await ownsRun(one, application.run_id, worker_token))) {
        return ok({ stop: true, reason: "Worker no longer owns this run." });
      }
      const app = await one("SELECT * FROM applications WHERE id = $1 FOR UPDATE", [application_id]);
      if (!app) return ok({ refused: true, reason: "no such application" });
      const facts = await activeFactIds(q);
      const ctx = { jd: app.jd_text ?? "", source: app.source ?? "LinkedIn" };
      const bank = await q("SELECT id, question, answer, role_type FROM answers WHERE approved AND reusable");
      const filled: (Filled & { answer_id?: number })[] = [];
      const needs: any[] = [];
      const blocked: any[] = [];
      const skippedOptional: string[] = [];
      for (const qn of questions as Question[]) {
        if (/resume|\bcv\b/i.test(qn.label) && (qn.type === "file" || /upload|attach/i.test(qn.label))) { filled.push({ label: qn.label, value: `upload ${app.resume_used}`, source: "resume", fact_ids: [] }); continue; }
        const s = resolveStandard(qn, ctx, facts);
        if (s && "blocked" in s) { blocked.push(s); continue; }
        if (s) { filled.push(s); continue; }
        const best = (bank as any[]).map((b) => ({ b, score: overlap(qn.label, b.question) })).sort((x, y) => y.score - x.score)[0];
        if (best && best.score >= 0.75 && (!qn.max_chars || best.b.answer.length <= qn.max_chars) && !qn.options?.length) {
          filled.push({ label: qn.label, value: best.b.answer, source: "bank", fact_ids: [], answer_id: best.b.id });
          continue;
        }
        if (qn.required === false && !qn.options?.length) { skippedOptional.push(qn.label); continue; }
        const near = (bank as any[]).map((b) => ({ id: b.id, question: b.question, answer: b.answer, score: overlap(qn.label, b.question) })).filter((x) => x.score >= 0.3).sort((x, y) => y.score - x.score).slice(0, 3);
        needs.push({ label: qn.label, options: qn.options, max_chars: qn.max_chars, start_from: near });
      }
      await q("UPDATE applications SET status = 'in_progress', updated_at = now() WHERE id = $1", [application_id]);
      return ok({
        filled, needs_writing: needs, blocked, optional_left_blank: skippedOptional,
        rules_for_writing: [
          "Use only facts in Jamie's brain; mirror the posting's exact keywords where true",
          "Short and specific; her voice; no em dashes; never frame learning or ramping up as a challenge",
          "Run jamie_admin_check on everything you write, fix every problem, then submit",
        ],
      });
    })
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
      description: "Administrator: close out an application. outcome submitted (after the confirmation page shows), handoff (needs a sign-in, account, CAPTCHA, or anything only Vishwa can do), or skipped. For submitted, pass every answer that went in; code re-checks written answers, logs them for Vishwa's review, saves new ones to the answer bank and marks the Scout job applied.",
      inputSchema: {
        application_id: z.number().int(),
        worker_token: workerToken,
        outcome: z.enum(["submitted", "handoff", "skipped", "failed"]).describe("failed = something broke and it was NOT submitted (counts toward the auto-pause)"),
        answers: z.array(z.object({ question: z.string(), answer: z.string(), source: z.string().describe("standard:*, bank, resume, or written"), answer_id: z.number().int().optional() })).optional(),
        confirmation: z.string().optional().describe("Confirmation text or URL from the ATS"),
        reason: z.string().optional(),
      },
    },
    async ({ application_id, outcome, answers, confirmation, reason, worker_token }) => transaction(async ({ q, one }) => {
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
      if (outcome !== "submitted") {
        await q("UPDATE applications SET status = $2, notes = concat_ws(E'\\n', notes, $3::text), handoff_reason = $4, updated_at = now() WHERE id = $1",
          [application_id, outcome, reason ?? null, outcome === "handoff" ? reason ?? "needs Vishwa" : null]);
        if (outcome === "failed") {
          const paused = await recordOutcome("failed", reason, one, q);
          return ok({ recorded: "failed", application_id, paused, next: paused ? "Stop the run now: jamie_admin_finish_run" : "Move to the next job" });
        }
        if (app.job_id && outcome === "skipped") await q("UPDATE jobs SET status = 'skipped' WHERE id::text = $1", [app.job_id]);
        return ok({ recorded: outcome, application_id });
      }
      const written = (answers ?? []).filter((a) => a.source === "written");
      const nums = await brainNumbers(q);
      const bad = written.map((a) => ({ question: a.question, problems: checkAnswer(a.answer, { brainNumbers: nums }) })).filter((r) => r.problems.length);
      if (bad.length) return ok({ refused: true, reason: "written answers still have problems; this should have been fixed before submitting", bad });
      for (const a of (answers ?? []).filter((x) => !x.source.startsWith("standard:") && x.source !== "resume")) {
        let answerId = a.answer_id ?? null;
        if (a.source === "written") {
          const row = await one("INSERT INTO answers (question, answer, question_type, company, approved, reusable, application_id) VALUES ($1,$2,'written_by_autopilot',$3,false,true,$4) RETURNING id", [a.question, a.answer, app.company, application_id]);
          answerId = row.id;
        } else if (answerId) await q("UPDATE answers SET times_used = times_used + 1, updated_at = now() WHERE id = $1", [answerId]);
        await q("INSERT INTO submitted_answers (application_id, question, answer, answer_id) VALUES ($1,$2,$3,$4)", [application_id, a.question, a.answer, answerId]);
      }
      await q("UPDATE applications SET status = 'submitted', submitted_at = now(), notes = concat_ws(E'\\n', notes, $2::text), updated_at = now() WHERE id = $1", [application_id, confirmation ? `Confirmation: ${confirmation}` : null]);
      if (app.job_id) await q("UPDATE jobs SET status = 'applied' WHERE id::text = $1", [app.job_id]);
      await recordOutcome("submitted", undefined, one, q);
      return ok({ submitted: application_id, logged_answers: (answers ?? []).length, written_answers_for_vishwa_to_review: written.length, mass_apps: await massToday(one) });
    })
  );

  server.registerTool(
    "jamie_admin_report",
    {
      description: "Administrator: what autopilot did. Submitted applications, the answers it wrote (for Vishwa to read after the fact), and handoffs waiting on her.",
      inputSchema: { days: z.number().int().min(1).max(60).optional() },
    },
    async ({ days }) => {
      const d = days ?? 1;
      const submitted = await q("SELECT id, company, role, resume_used, tier, submitted_at FROM applications WHERE status = 'submitted' AND submitted_at > now() - ($1 || ' days')::interval ORDER BY submitted_at DESC", [String(d)]);
      const written = await q(`SELECT a.company, s.question, s.answer FROM submitted_answers s JOIN applications a ON a.id = s.application_id
        JOIN answers w ON w.id = s.answer_id WHERE w.question_type = 'written_by_autopilot' AND s.approved_at > now() - ($1 || ' days')::interval ORDER BY s.id DESC`, [String(d)]);
      const handoffs = await q("SELECT id, company, role, url, handoff_reason FROM applications WHERE status = 'handoff' ORDER BY updated_at DESC");
      return ok({ submitted, written_answers: written, handoffs_waiting_for_vishwa: handoffs, mass_apps_today: await massToday() });
    }
  );
}
