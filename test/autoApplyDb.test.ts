// Auto-apply against a real Postgres (its own schema, so it can run beside the other DB tests), plus an
// end-to-end runner test: Playwright drives a local copy of a Greenhouse-style form, in dry-run and live.
// Every network call is mocked: board APIs, Gmail, the model. Nothing reaches a real site or sends email.
//   TEST_DATABASE_URL=postgres://localhost:5432/jamie_test npm test
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import pg from "pg";

const DB = process.env.TEST_DATABASE_URL;
if (DB) {
  if (!/localhost|127\.0\.0\.1|\/tmp|host=\//.test(DB)) throw new Error("TEST_DATABASE_URL must point at a local throwaway database");
  const c = new pg.Client({ connectionString: DB });
  await c.connect(); await c.query("CREATE SCHEMA IF NOT EXISTS autoapply"); await c.end();
  process.env.DATABASE_URL = `${DB}${DB.includes("?") ? "&" : "?"}options=-c%20search_path%3Dautoapply`;
  delete process.env.POSTGRES_URL;
}
process.env.JAMIE_SECRET = "test-secret-".padEnd(40, "x");
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GMAIL_REFRESH_TOKEN;
delete process.env.RUNNER_TIER2;

const { q, one, setSetting } = await import("../src/db.ts");
const { SCHEMA } = await import("../src/schema.ts");
const auto = await import("../src/adminAuto.ts");
const { callTool, runnerOp, toolClient } = await import("../src/runnerApi.ts");
const { runAdminCron } = await import("../src/adminCron.ts");
const opts = { skip: !DB };

const JD = "You will deploy AI agents and LLM applications for customers, build API integrations in Python and own customer deployments. Agents everywhere.";
const GH_URL = "https://job-boards.greenhouse.io/acme/jobs/4001";
const GH_QUESTIONS = {
  questions: [
    { label: "First Name", required: true, fields: [{ type: "input_text" }] },
    { label: "Last Name", required: true, fields: [{ type: "input_text" }] },
    { label: "Email", required: true, fields: [{ type: "input_text" }] },
    { label: "Phone", required: false, fields: [{ type: "input_text" }] },
    { label: "Resume/CV", required: true, fields: [{ type: "input_file" }] },
    { label: "LinkedIn Profile", required: false, fields: [{ type: "input_text" }] },
    { label: "Will you now or in the future require sponsorship?", required: true, fields: [{ type: "multi_value_single_select", values: [{ label: "Yes" }, { label: "No" }] }] },
    { label: "Are you legally authorized to work in the United States?", required: true, fields: [{ type: "multi_value_single_select", values: [{ label: "Yes" }, { label: "No" }] }] },
    { label: "Why do you want to work at Acme?", required: true, fields: [{ type: "textarea" }] },
    { label: "How did you hear about this job?", required: false, fields: [{ type: "multi_value_single_select", values: [{ label: "LinkedIn" }, { label: "Other" }] }] },
  ],
};

let questionCalls = 0;
auto.questionIO.fetchJson = async (u: string) => { questionCalls++; return /boards-api\.greenhouse\.io\/v1\/boards\/acme\/jobs\/4001\?questions=true/.test(u) ? GH_QUESTIONS : null; };
const realRoute = { ...auto.routeIO };
after(() => Object.assign(auto.routeIO, realRoute));
auto.routeIO.probe = async () => null;
auto.routeIO.board = async () => null;

// Any tool, in-process (the runner itself is limited to RUNNER_TOOLS; see the 403 test).
const tool = async (name: string, args: any = {}) => {
  const r: any = await (await toolClient()).callTool({ name, arguments: args });
  return JSON.parse(r.content[0].text);
};

async function reset() {
  const tables = (await q("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()")) as any[];
  if (tables.length) await q(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  await q(SCHEMA);
  await setSetting("admin_saved_since", null); // the saves cutoff has its own test
  await q("INSERT INTO facts (id, category, fact, source) SELECT g, 'test', 'fact number ' || g, 'test' FROM generate_series(1, 170) g ON CONFLICT DO NOTHING");
  await q("SELECT setval('facts_id_seq', 200)");
  auto.routeIO.probe = async () => null;
  auto.routeIO.board = async () => null;
  questionCalls = 0;
}
if (DB) beforeEach(reset);

async function job(o: { company: string; role?: string; url: string; source?: string; status?: string; fit?: number | null; description?: string | null }) {
  return (await one(`INSERT INTO jobs (source, external_id, url, company, role, status, fit_score, description) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [o.source ?? "linkedin_saved", randomBytes(4).toString("hex"), o.url, o.company, o.role ?? "Forward Deployed Engineer", o.status ?? "saved", o.fit ?? null, o.description === undefined ? JD : o.description])).id as number;
}

async function startRun(dry = false) { return tool("jamie_admin_start_run", { platform: "runner", dry_run: dry }); }

test("queue: tier first, then saved picks, then fit; claude gets tier 2 and passed-down jobs", opts, async () => {
  await setSetting("admin_saved_only", false); await setSetting("admin_code_only", false);
  await job({ company: "LinkedCo", url: "https://www.linkedin.com/jobs/view/123456/", fit: 99 });
  await job({ company: "Greenco", url: "https://job-boards.greenhouse.io/greenco/jobs/1", source: "linkedin_search", status: "shortlisted", fit: 50 });
  await job({ company: "Leverco", url: "https://jobs.lever.co/leverco/abc", fit: 10 });
  await job({ company: "Dayco", url: "https://dayco.wd5.myworkdayjobs.com/x/job/1" });
  const r = await tool("jamie_admin_queue", { limit: 10 });
  assert.deepEqual(r.queue.map((j: any) => [j.company, j.tier]), [["Leverco", 1], ["Greenco", 1], ["Dayco", 2], ["LinkedCo", 3]]);
  const runner = await tool("jamie_admin_queue", { for: "runner", max_tier: 1 });
  assert.deepEqual(runner.queue.map((j: any) => j.company), ["Leverco", "Greenco"]);
  let claude = await tool("jamie_admin_queue", { for: "claude" });
  assert.equal(claude.runner_offline, true);
  assert.deepEqual(claude.queue.map((j: any) => j.company), ["Leverco", "Greenco", "Dayco", "LinkedCo"], "runner not installed yet: Claude keeps everything");
  await q("INSERT INTO admin_runs (cap, worker_platform) VALUES (15, 'runner')");
  claude = await tool("jamie_admin_queue", { for: "claude" });
  assert.deepEqual(claude.queue.map((j: any) => j.company), ["Dayco", "LinkedCo"], "runner alive: tier 2 and 3 only");
  assert.deepEqual(claude.tier2.map((j: any) => j.company), ["Dayco"]);
});

test("routing: a LinkedIn job is matched to the employer's own board posting by title", opts, async () => {
  const id = await job({ company: "Acme", url: "https://www.linkedin.com/jobs/view/555555/", description: null });
  auto.routeIO.probe = async () => ({ ats: "greenhouse", token: "acme", jobs: 2 });
  auto.routeIO.board = async () => [
    { ats: "greenhouse", token: "acme", external_id: "9", title: "Account Executive", url: "https://job-boards.greenhouse.io/acme/jobs/9", location: null, work_mode: null, posted_at: null, description: "", salary_min: null, salary_max: null },
    { ats: "greenhouse", token: "acme", external_id: "4001", title: "Forward Deployed Engineer", url: GH_URL, location: "Seattle", work_mode: null, posted_at: null, description: JD, salary_min: 110000, salary_max: 150000 },
  ] as any;
  const row = await one("SELECT * FROM jobs WHERE id = $1", [id]);
  assert.deepEqual(await auto.routeJob(row), { ats: "greenhouse", url: GH_URL, routed: "board" });
  const after = await one("SELECT description, salary_min, extracted FROM jobs WHERE id = $1", [id]);
  assert.equal(after.description, JD);
  assert.equal(after.salary_min, 110000);
  auto.routeIO.probe = async () => { throw new Error("should use the cached route"); };
  assert.equal((await auto.routeJob({ ...row, extracted: after.extracted })).routed, "cached");
  const qd = await tool("jamie_admin_queue", {});
  assert.deepEqual([qd.queue[0].tier, qd.queue[0].url, qd.queue[0].ats], [1, GH_URL, "greenhouse"]);
});

test("prepare: API questions and precheck before any browser; fill: template, then form plan cache on the next job", opts, async () => {
  const run = await startRun();
  const j1 = await job({ company: "Acme", url: GH_URL });
  const p = await tool("jamie_admin_prepare", { company: "Acme", role: "Forward Deployed Engineer", url: GH_URL, scout_job_id: j1, run_id: run.run_id, worker_token: run.worker_token, client: "runner" });
  assert.equal(p.tier, 1);
  assert.equal(p.questions_source, "greenhouse_api");
  assert.equal(p.precheck.unanswerable_required.length, 0);
  assert.equal(p.precheck.model_calls, 0);
  assert.match(p.next, /Open apply_url/);
  const questions = GH_QUESTIONS.questions.map((x) => ({ label: x.label, type: x.fields[0].type === "textarea" ? "textarea" : x.fields[0].type === "input_file" ? "file" : x.fields[0].type.startsWith("multi") ? "select" : "text", required: x.required, options: (x.fields[0] as any).values?.map((v: any) => v.label) }));
  const f1 = await tool("jamie_admin_fill", { application_id: p.application_id, worker_token: run.worker_token, questions });
  assert.equal(f1.needs_writing.length, 0);
  assert.equal(f1.model_calls, 0);
  const why = f1.filled.find((x: any) => /why/i.test(x.label));
  assert.equal(why.source, "template");
  assert.match(why.value, /Acme/);
  assert.equal(f1.filled.find((x: any) => /sponsorship/.test(x.label)).value, "Yes");
  await tool("jamie_admin_done", { application_id: p.application_id, worker_token: run.worker_token, outcome: "submitted", confirmation: "Thank you for applying", finish_option: "api",
    answers: f1.filled.map((x: any) => ({ question: x.label, answer: x.value, source: x.source })) });
  // Same form at another company: the plan is cached
  const j2 = await job({ company: "Globex", url: "https://job-boards.greenhouse.io/globex/jobs/77" });
  const p2 = await tool("jamie_admin_prepare", { company: "Globex", role: "Forward Deployed Engineer", url: "https://job-boards.greenhouse.io/globex/jobs/77", scout_job_id: j2, run_id: run.run_id, worker_token: run.worker_token });
  const f2 = await tool("jamie_admin_fill", { application_id: p2.application_id, worker_token: run.worker_token, questions: questions.map((x) => ({ ...x, label: x.label.replace("Acme", "Globex") })) });
  assert.equal(f2.cache_hit, false, "the why-question label differs, so a new plan");
  await tool("jamie_admin_done", { application_id: p2.application_id, worker_token: run.worker_token, outcome: "skipped" });
  const j3 = await job({ company: "Initech", url: "https://job-boards.greenhouse.io/initech/jobs/8" });
  const p3 = await tool("jamie_admin_prepare", { company: "Initech", role: "Forward Deployed Engineer", url: "https://job-boards.greenhouse.io/initech/jobs/8", scout_job_id: j3, run_id: run.run_id, worker_token: run.worker_token });
  const f3 = await tool("jamie_admin_fill", { application_id: p3.application_id, worker_token: run.worker_token, questions });
  assert.equal(f3.cache_hit, true);
  assert.equal(f3.option, "cache");
  assert.match(f3.filled.find((x: any) => /why/i.test(x.label)).value, /Initech/, "templates are recomputed for the new company");
  const plan = await one("SELECT hits FROM form_plans WHERE key = $1", [f3.plan_key ?? (await one("SELECT form_plan_key k FROM applications WHERE id = $1", [p3.application_id])).k]);
  assert.ok(plan.hits >= 1);
});

test("model option: one validated call, saved to the bank, so the next match is code", opts, async () => {
  const app = await one("INSERT INTO applications (company, role, ats, jd_text, status) VALUES ('Acme','FDE','greenhouse',$1,'in_progress') RETURNING id, company, role, ats, jd_text, source", [JD]);
  const qs = [{ label: "Describe a time you shipped under pressure", type: "textarea", required: true }];
  let calls = 0;
  const writer = { post: async () => { calls++; return { status: 200, json: { content: [{ type: "text", text: "I shipped an AI agent for a customer launch in one week." }], usage: { input_tokens: 100, output_tokens: 20 } } }; } };
  const r1 = await auto.answerQuestions(app, qs, { q, one }, { allowModel: true, writer, env: { ANTHROPIC_API_KEY: "k" } as any });
  assert.equal(r1.option, "model");
  assert.equal(calls, 1);
  assert.equal((await one("SELECT question_type FROM answers WHERE id = $1", [r1.filled[0].answer_id])).question_type, "written_by_model");
  assert.equal((await one("SELECT count(*)::int n FROM admin_model_usage WHERE outcome = 'ok'")).n, 1);
  const app2 = await one("INSERT INTO applications (company, role, ats, jd_text, status) VALUES ('Globex','FDE','lever',$1,'in_progress') RETURNING id, company, role, ats, jd_text, source", [JD]);
  const r2 = await auto.answerQuestions(app2, qs, { q, one }, { allowModel: true, writer, env: { ANTHROPIC_API_KEY: "k" } as any });
  assert.equal(calls, 1, "no second model call");
  assert.equal(r2.filled[0].source, "bank");
  // Without a key and nothing in the bank: Claude (needs_writing), required -> unanswerable
  const app3 = await one("INSERT INTO applications (company, role, ats, jd_text, status) VALUES ('Hooli','FDE','ashby','',  'in_progress') RETURNING id, company, role, ats, jd_text, source");
  const r3 = await auto.answerQuestions(app3, [{ label: "What is your favorite compiler pass?", type: "textarea", required: true }], { q, one }, { allowModel: true, env: {} as any });
  assert.deepEqual(r3.unanswerable_required, ["What is your favorite compiler pass?"]);
  assert.equal(r3.option, "claude");
});

test("done: reason codes, options, Claude's fallback list, dry run never counts", opts, async () => {
  await setSetting("admin_code_only", false);
  const run = await startRun();
  const mk = async (company: string) => (await tool("jamie_admin_prepare", { company, role: "FDE", url: `https://job-boards.greenhouse.io/${company.toLowerCase()}/jobs/1`, run_id: run.run_id, worker_token: run.worker_token, job_description: JD })).application_id;
  let id = await mk("A1");
  let d = await tool("jamie_admin_done", { application_id: id, worker_token: run.worker_token, outcome: "handoff", reason: "hCaptcha after submit" });
  assert.equal(d.reason_code, "captcha");
  let row = await one("SELECT status, finish_option, reason_code FROM applications WHERE id = $1", [id]);
  assert.deepEqual(row, { status: "handoff", finish_option: "parked", reason_code: "captcha" });
  id = await mk("B2");
  await tool("jamie_admin_done", { application_id: id, worker_token: run.worker_token, outcome: "handoff", reason_code: "unknown_form", pass_to_claude: true, park_url: "https://x" });
  const cq = await tool("jamie_admin_queue", { for: "claude" });
  assert.deepEqual(cq.fallback.map((x: any) => [x.company, x.reason_code]), [["B2", "unknown_form"]]);
  // Claude re-prepares it: allowed (not a duplicate), and the passed-down record is closed
  const again = await tool("jamie_admin_prepare", { company: "B2", role: "FDE", url: "https://job-boards.greenhouse.io/b2/jobs/1", run_id: run.run_id, worker_token: run.worker_token, job_description: JD });
  assert.ok(again.application_id, JSON.stringify(again));
  assert.equal((await one("SELECT status FROM applications WHERE id = $1", [id])).status, "skipped");
  await tool("jamie_admin_done", { application_id: again.application_id, worker_token: run.worker_token, outcome: "failed", reason: "page did not load" });
  assert.equal((await one("SELECT reason_code FROM applications WHERE id = $1", [again.application_id])).reason_code, "page_load_failed");
  id = await mk("C3");
  await tool("jamie_admin_done", { application_id: id, worker_token: run.worker_token, outcome: "dry_run", finish_option: "code" });
  assert.equal((await one("SELECT count(*)::int n FROM applications WHERE status = 'dry_run'")).n, 1);
  const dup = await tool("jamie_admin_prepare", { company: "C3", role: "FDE", url: "https://job-boards.greenhouse.io/c3/jobs/1", run_id: run.run_id, worker_token: run.worker_token, job_description: JD });
  assert.ok(dup.application_id, "a dry run is not a duplicate");
  await tool("jamie_admin_done", { application_id: dup.application_id, worker_token: run.worker_token, outcome: "skipped" });
  const fin = await tool("jamie_admin_finish_run", { run_id: run.run_id, worker_token: run.worker_token });
  assert.match(fin.text, /1 parked for Vishwa/);
  assert.match(fin.text, /A1: FDE \[captcha\]/);
  const report = await tool("jamie_admin_report", {});
  assert.deepEqual(Object.keys(report).sort(), ["counts", "for_claude", "mass_apps_today", "parked", "paused"]);
});

test("portal credentials: encrypted at rest, released only on the portal host, variant on re-create", opts, async () => {
  const env = { CREDENTIAL_KEY: randomBytes(32).toString("hex"), JAMIE_PORTAL_PASSWORD: "Base-Passw0rd-123", JAMIE_PORTAL_EMAIL: "v+jobs@gmail.com" } as any;
  const portal = "https://acme.wd5.myworkdayjobs.com/";
  const off: any = await auto.portalCredential({ employer: "Acme", ats: "workday", portal_url: portal, page_url: "https://evil.example.com/login", create: true }, env);
  assert.equal(off.refused, true);
  assert.equal(((await auto.portalCredential({ employer: "Acme", ats: "workday", portal_url: portal, page_url: portal + "login" }, env)) as any).none, true);
  const c: any = await auto.portalCredential({ employer: "Acme", ats: "workday", portal_url: portal, page_url: portal + "login", create: true }, env);
  assert.deepEqual([c.username, c.password, c.variant], ["v+jobs@gmail.com", "Base-Passw0rd-123", 0]);
  const stored = await one("SELECT password_box FROM portal_credentials WHERE id = $1", [c.id]);
  assert.ok(!stored.password_box.includes("Passw0rd"));
  const got: any = await auto.portalCredential({ employer: "Acme", ats: "workday", portal_url: portal, page_url: portal + "x" }, env);
  assert.equal(got.password, "Base-Passw0rd-123");
  const v1: any = await auto.portalCredential({ employer: "Acme", ats: "workday", portal_url: portal, page_url: portal + "x", create: true }, env);
  assert.equal(v1.variant, 1);
  assert.notEqual(v1.password, c.password);
  const viaApi: any = await runnerOp({ op: "credential", employer: "Acme", ats: "workday", portal_url: portal, page_url: "https://evil.example.com/" }, env);
  assert.equal(viaApi.json.refused, true);
  assert.equal((await runnerOp({ op: "tool", name: "jamie_update_settings", args: {} })).status, 403, "runner can't reach other tools");
});

const gmailFake = (msgs: Record<string, any>, listFor: (qq: string) => string[]) => ({
  token: async () => "t",
  get: async (_t: string, path: string) => {
    if (path.startsWith("messages?")) return { status: 200, json: { messages: listFor(decodeURIComponent(path.split("q=")[1])).map((id) => ({ id })) } };
    const id = path.split("/")[1].split("?")[0];
    return msgs[id] ? { status: 200, json: msgs[id] } : { status: 404, json: {} };
  },
});

test("email code: newest code from the portal's domain, nothing older than the sign-in", opts, async () => {
  const now = Date.now();
  const b64 = (s: string) => Buffer.from(s).toString("base64url");
  const io = gmailFake({
    old: { internalDate: String(now - 600000), payload: { mimeType: "text/plain", body: { data: b64("Your code is 111111") } } },
    new: { internalDate: String(now + 1000), payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64("Your verification code is 482913") } }] } },
  }, (qq) => (qq.includes("from:myworkday.com") ? ["old", "new"] : []));
  assert.deepEqual(await auto.findEmailCode({ to: "v+jobs@gmail.com", from_domain: "myworkday.com", since_ms: now }, io), { code: "482913" });
  assert.deepEqual(await auto.findEmailCode({ to: "v+jobs@gmail.com", from_domain: "other.com", since_ms: now }, io), { none: true });
});

test("confirmations, funnel, confirmation auto-pause, missed runs", opts, async () => {
  const a = await one("INSERT INTO applications (company, role, ats, ats_tier, status, submitted_at, finish_option) VALUES ('Acme','FDE','greenhouse',1,'submitted', now() - interval '1 hour','code') RETURNING id");
  const t = Date.now();
  const io = gmailFake({ m1: { internalDate: String(t), snippet: "We received your application", payload: { headers: [{ name: "Subject", value: "Thank you for applying to Acme" }, { name: "From", value: "Acme <no-reply@acme.com>" }] } } },
    (qq) => (qq.startsWith('"Acme"') ? ["m1"] : []));
  assert.deepEqual(await auto.scanConfirmations(io), { checked: 1, confirmed: 1 });
  assert.ok((await one("SELECT confirmed_at FROM applications WHERE id = $1", [a.id])).confirmed_at);
  const f = await auto.funnel(1);
  assert.deepEqual([f[0].tier, f[0].submitted, f[0].confirmed, f[0].options], [1, 1, 1, { code: 1 }]);
  assert.equal(await auto.maybeAutoPause(), null);
  await q("UPDATE applications SET confirmed_at = NULL"); // mailbox never matched: no pause
  await q("INSERT INTO applications (company, role, status, submitted_at) SELECT 'Zz' || g, 'FDE', 'submitted', now() - interval '2 days' FROM generate_series(1, 12) g");
  assert.equal(await auto.maybeAutoPause(), null);
  await q("DELETE FROM applications WHERE company LIKE 'Zz%'");
  await q("UPDATE applications SET confirmed_at = now() WHERE id = $1", [a.id]);
  await q("INSERT INTO applications (company, role, status, submitted_at) SELECT 'Co' || g, 'FDE', 'submitted', now() - interval '2 days' FROM generate_series(1, 12) g");
  assert.match((await auto.maybeAutoPause())!, /only 0 of 12/);
  const stop = await startRun();
  assert.equal(stop.stop, true);
  assert.ok((await startRun(true)).run_id, "a dry run still starts while paused");
  await setSetting("admin_paused_reason", null);
  await q("DELETE FROM admin_runs");
  await q("INSERT INTO admin_runs (cap, started_at) VALUES (15, $1)", ["2026-12-11T17:50:00Z"]); // 09:50 Pacific
  assert.deepEqual(await auto.missedRunCheck(new Date("2026-12-11T23:30:00Z")), [15]); // 15:30 Pacific, no 13:50 run
  const digest = await auto.adminDigest();
  assert.match(digest, /Tier 1: saved \d+, queued \d+, attempted \d+, submitted \d+, confirmed 1/);
});

test("saved-count check skips an unchanged tracker scan; admin cron routes without Gmail", opts, async () => {
  assert.equal((await tool("jamie_intake_saved_count", { saved_count: 40 })).scan, true);
  await tool("jamie_intake_saved_count", { saved_count: 40, scanned: true });
  assert.equal((await tool("jamie_intake_saved_count", { saved_count: 40 })).scan, false);
  assert.equal((await tool("jamie_intake_saved_count", { saved_count: 41 })).scan, true);
  // One intake feeds both: untagged saved jobs go to Administrator only, tagged ones to Postman too
  await tool("jamie_postman_intake", { jobs: [{ job_id: "900001", title: "FDE", company: "Untagged" , postman: false }, { job_id: "900002", title: "FDE", company: "Tagged" }] });
  const rows = await q("SELECT company, postman_state FROM jobs WHERE external_id IN ('900001','900002') ORDER BY company");
  assert.deepEqual(rows.map((r: any) => [r.company, r.postman_state]), [["Tagged", "queued"], ["Untagged", null]]);
  const aq = await tool("jamie_admin_queue", { limit: 10 });
  assert.deepEqual(aq.queue.map((j: any) => j.company).sort(), ["Tagged", "Untagged"]);
  await q("DELETE FROM jobs");
  await job({ company: "Acme", url: "https://www.linkedin.com/jobs/view/777777/" });
  auto.routeIO.probe = async () => ({ ats: "greenhouse", token: "acme", jobs: 1 });
  auto.routeIO.board = async () => [{ ats: "greenhouse", token: "acme", external_id: "4001", title: "Forward Deployed Engineer", url: GH_URL, location: null, work_mode: null, posted_at: null, description: JD, salary_min: null, salary_max: null }] as any;
  const r: any = await runAdminCron({ budgetMs: 30000 });
  assert.deepEqual(r.route, { tried: 1, board: 1, none: 0 });
  assert.equal(r.confirmations, undefined, "no Gmail, no Gmail steps");
});

test("saved-only (default): the queue holds only LinkedIn saved jobs; Scout finds never enter it", opts, async () => {
  await job({ company: "SavedCo", url: "https://jobs.lever.co/savedco/abc" });
  await job({ company: "SavedShort", url: "https://job-boards.greenhouse.io/savedshort/jobs/2", status: "shortlisted" });
  await job({ company: "ScoutCo", url: "https://job-boards.greenhouse.io/scoutco/jobs/1", source: "linkedin_search", status: "shortlisted", fit: 99 });
  await job({ company: "BoardCo", url: "https://jobs.ashbyhq.com/boardco/1", source: "career_page", status: "shortlisted", fit: 99 });
  const r = await tool("jamie_admin_queue", { limit: 10 });
  assert.deepEqual(r.queue.map((j: any) => j.company).sort(), ["SavedCo", "SavedShort"]);
  const runner = await tool("jamie_admin_queue", { for: "runner", max_tier: 1 });
  assert.deepEqual(runner.queue.map((j: any) => j.company).sort(), ["SavedCo", "SavedShort"]);
});

test("code-only (default): Claude's list is empty and pass_to_claude parks the job for Vishwa", opts, async () => {
  await job({ company: "Dayco", url: "https://dayco.wd5.myworkdayjobs.com/x/job/1" });
  await q("INSERT INTO admin_runs (cap, worker_platform) VALUES (15, 'runner')");
  const cq = await tool("jamie_admin_queue", { for: "claude" });
  assert.equal(cq.code_only, true);
  assert.deepEqual([cq.fallback, cq.queue], [[], []]);
  const run = await startRun();
  const id = (await tool("jamie_admin_prepare", { company: "Z9", role: "FDE", url: "https://job-boards.greenhouse.io/z9/jobs/1", run_id: run.run_id, worker_token: run.worker_token, job_description: JD })).application_id;
  await tool("jamie_admin_done", { application_id: id, worker_token: run.worker_token, outcome: "handoff", reason_code: "unknown_form", pass_to_claude: true, park_url: "https://x" });
  const row = await one("SELECT status, finish_option FROM applications WHERE id = $1", [id]);
  assert.deepEqual(row, { status: "handoff", finish_option: "parked" });
});

test("saved since: only saves synced at or after the cutoff are queued (today onward)", opts, async () => {
  const old = await job({ company: "OldSave", url: "https://jobs.lever.co/oldsave/a" });
  const today = await job({ company: "TodaySave", url: "https://jobs.lever.co/todaysave/b" });
  await job({ company: "NeverSynced", url: "https://jobs.lever.co/neversynced/c" });
  await q("UPDATE jobs SET saved_seen_at = '2026-12-15T23:38:00Z' WHERE id = $1", [old]);
  await q("UPDATE jobs SET saved_seen_at = '2026-12-16T01:38:00Z' WHERE id = $1", [today]);
  await setSetting("admin_saved_since", "2026-12-16T00:10:00Z");
  const r = await tool("jamie_admin_queue", { for: "runner", max_tier: 1 });
  assert.deepEqual(r.queue.map((j: any) => j.company), ["TodaySave"]);
  await setSetting("admin_saved_since", null);
  const all = await tool("jamie_admin_queue", { for: "runner", max_tier: 1 });
  assert.equal(all.queue.length, 3);
});

test("intake: the real apply link routes the job; Easy Apply is labeled; the queue uses it", opts, async () => {
  const { ingestSavedJobs } = await import("../src/intake.ts");
  await setSetting("admin_saved_since", null);
  const r = await ingestSavedJobs({ jobs: [
    { job_id: "4501540918", title: "Associate Cloud Support Engineer", company: "Digital Ocean", apply_type: "external", apply_url: "https://www.digitalocean.com/careers/position/apply?gh_jid=8351045&gh_src=x" },
    { job_id: "4502747115", title: "AI Engineer", company: "Uneek Global", apply_type: "easy_apply" },
    { job_id: "4500127580", title: "Solutions Engineer", company: "Google", apply_type: "external", apply_url: "https://www.google.com/about/careers/applications/jobs/results/1" },
  ] });
  assert.equal((r as any).inserted, 3);
  const q1 = await tool("jamie_admin_queue", { limit: 10 });
  const by = Object.fromEntries(q1.queue.map((j: any) => [j.company, [j.tier, j.ats, j.url]]));
  assert.deepEqual(by["Digital Ocean"], [1, "greenhouse", "https://boards.greenhouse.io/embed/job_app?token=8351045"]);
  assert.deepEqual(by["Uneek Global"].slice(0, 2), [3, "linkedin_easy_apply"]);
  assert.deepEqual(by["Google"].slice(0, 2), [3, "linkedin"]);
  // a later sync that resolves the link updates a job already known
  await ingestSavedJobs({ jobs: [{ job_id: "4500127580", title: "Solutions Engineer", company: "Google", apply_type: "external", apply_url: "https://jobs.lever.co/google/abc" }] });
  const q2 = await tool("jamie_admin_queue", { limit: 10 });
  assert.equal(q2.queue.find((j: any) => j.company === "Google").ats, "lever");
});

// ---------- end to end: the runner on a local Greenhouse-style form ----------

const FORM = `<!doctype html><html><body><h1>Forward Deployed Engineer at Acme</h1>
<form id="f">
<label for="fn">First Name *</label><input id="fn" required>
<label for="ln">Last Name *</label><input id="ln" required>
<label for="em">Email *</label><input id="em" type="email" required>
<label for="ph">Phone</label><input id="ph" type="tel">
<label for="cv">Resume/CV *</label><input id="cv" type="file" required>
<label for="li">LinkedIn Profile</label><input id="li">
<label for="sp">Will you now or in the future require sponsorship? *</label><select id="sp" required><option value="">Select...</option><option>Yes</option><option>No</option></select>
<label for="au">Are you legally authorized to work in the United States? *</label><select id="au" required><option value="">Select...</option><option>Yes</option><option>No</option></select>
<label for="why">Why do you want to work at Acme? *</label><textarea id="why" required></textarea>
<label for="hh">How did you hear about this job?</label><select id="hh"><option value="">Select...</option><option>LinkedIn</option><option>Other</option></select>
<label><input type="checkbox" id="pp" required> I acknowledge the privacy policy</label>
<div style="visibility:hidden;position:absolute;top:0;left:0"><iframe src="https://www.recaptcha.net/recaptcha/enterprise/bframe?hl=en" style="width:1000px;height:150px"></iframe></div>
<button type="submit">Submit application</button>
</form>
<script>document.getElementById('f').addEventListener('submit',e=>{e.preventDefault();window.__sent={fn:fn.value,why:why.value,sp:sp.value,cv:cv.files.length,pp:pp.checked};
document.body.innerHTML='<h2>Thank you for applying to Acme! Your application has been received.</h2>'})</script></body></html>`;

const runnerDir = new URL("../runner/", import.meta.url);
const canBrowse = existsSync(new URL("node_modules/playwright", runnerDir)) && existsSync("/usr/bin/google-chrome");

async function runRunner(dry: boolean) {
  const { main, CFG } = await import("../runner/jamie-runner.mjs");
  const { chromium } = await import(new URL("node_modules/playwright/index.mjs", runnerDir).href);
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "jr-")), { channel: "chrome", headless: true });
  const sent: any[] = [];
  await ctx.route("https://job-boards.greenhouse.io/**", (r: any) => r.fulfill({ status: 200, contentType: "text/html", body: FORM }));
  await ctx.route("https://www.recaptcha.net/**", (r: any) => r.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" }));
  await ctx.exposeBinding("__report", (_s: any, v: any) => sent.push(v));
  const pdf = join(mkdtempSync(join(tmpdir(), "jr-pdf-")), "Vishwa_Mehta_Resume_FDE.pdf");
  writeFileSync(pdf, "%PDF-1.4\n%%EOF\n");
  const api = { tool: async (n: string, a: any) => (await callTool(n, a)).json, api: async (b: any) => (await runnerOp(b)).json };
  try {
    const out = await main({ ...CFG, secret: "s".repeat(40), dry, maxJobs: 5, tier2: false }, { api, context: ctx, download: async () => pdf, noSpacing: true, noHold: true });
    const pages = ctx.pages();
    const state = pages.length ? await pages[pages.length - 1].evaluate(() => (window as any).__sent ?? null).catch(() => null) : null;
    return { out, state };
  } finally { await ctx.close(); }
}

test("runner dry run: a tier 1 job is filled end to end with zero model calls, never submitted", { skip: !DB || !canBrowse }, async () => {
  process.env.ANTHROPIC_API_KEY = "must-not-be-called";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, i: any) => { if (String(u?.url ?? u).includes("anthropic")) throw new Error("model called"); return realFetch(u, i); }) as any;
  try {
    await job({ company: "Acme", url: GH_URL });
    const { out } = await runRunner(true);
    assert.deepEqual(out.results.map((r: any) => [r.company, r.result, r.model_calls]), [["Acme", "dry_run", 0]], JSON.stringify(out.results));
    assert.ok(out.results[0].fields >= 10, `filled ${out.results[0].fields} fields`);
    const app = await one("SELECT status, finish_option, submitted_at FROM applications WHERE company = 'Acme'");
    assert.deepEqual([app.status, app.finish_option, app.submitted_at], ["dry_run", "api", null]);
    assert.equal((await one("SELECT count(*)::int n FROM admin_model_usage")).n, 0);
    const run = await one("SELECT dry_run, summary->>'text' AS text FROM admin_runs ORDER BY id DESC LIMIT 1");
    assert.equal(run.dry_run, true);
    assert.match(run.text, /^DRY RUN\. /);
  } finally { globalThis.fetch = realFetch; delete process.env.ANTHROPIC_API_KEY; }
});

test("runner live: submits on the local form, reads the confirmation, records option and answers", { skip: !DB || !canBrowse }, async () => {
  await job({ company: "Acme", url: GH_URL });
  const { out } = await runRunner(false);
  assert.deepEqual(out.results.map((r: any) => [r.result, r.option]), [["submitted", "api"]], JSON.stringify(out.results));
  const app = await one("SELECT status, finish_option, notes FROM applications WHERE company = 'Acme'");
  assert.equal(app.status, "submitted");
  assert.match(app.notes, /Thank you for applying to Acme/);
  const answers = await q("SELECT question, answer FROM submitted_answers ORDER BY id");
  assert.ok(answers.some((a: any) => /why do you want/i.test(a.question) && /Acme/.test(a.answer)));
  assert.equal((await one("SELECT status FROM jobs WHERE company = 'Acme'")).status, "applied");
});
