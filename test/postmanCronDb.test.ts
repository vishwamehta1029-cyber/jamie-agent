// Postman cron against a real Postgres. Gmail, Apollo, OpenAI, LinkedIn and the thumbnail are all mocked:
// any unmocked network call throws. Run with a throwaway database:
//   TEST_DATABASE_URL=postgres://localhost:5432/jamie_test npm test
// Without TEST_DATABASE_URL these tests are skipped (the pure tests in postmanCronRules.test.ts still run).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { promises as dns } from "node:dns";

const DB = process.env.TEST_DATABASE_URL;
if (DB) {
  if (!/localhost|127\.0\.0\.1|\/tmp|host=\//.test(DB)) throw new Error("TEST_DATABASE_URL must point at a local throwaway database");
  process.env.DATABASE_URL = DB;
  delete process.env.POSTGRES_URL;
}
process.env.GMAIL_SENDER = "owner@example.com";
process.env.POSTMAN_SEND_DELAY_MS = "0";
process.env.POSTMAN_SEND_JITTER_MS = "0";
process.env.POSTMAN_TIME_BUDGET_MS = "120000";
delete process.env.OPENAI_API_KEY;
delete process.env.APOLLO_API_KEY;
delete process.env.POSTMAN_CRON_MODE;

const { q, one, setSetting } = await import("../src/db.ts");
const { SCHEMA } = await import("../src/schema.ts");
const postman = await import("../src/postman.ts");
const { postmanIO, renderEmail, FIXED_SENTENCES, templateHash, registerPostmanTools, sendPostmanEmail, makeSendCtx, nextPostmanEmail, resetThumbnailMemo } = postman;
const cron = await import("../src/postmanCron.ts");
const { postmanHeadroom } = await import("../src/postmanLimits.ts");
const { discover, personalLine } = await import("../src/postmanDiscovery.ts");
const { ingestSavedJobs } = await import("../src/intake.ts");
const { activate } = await import("../scripts/grant.ts");
const apiPostman = (await import("../api/postman.ts")).default;

const opts = { skip: !DB };
const SENDER = "owner@example.com";

// ---------- Mocks ----------

type Gm = { profile: string; failToken: boolean; sendStatus: number; outreach: string[]; notices: string[]; sentMatches: any[]; bounceIds: string[]; bounceMsgs: Record<string, any>; calls: string[] };
let gm: Gm;
const realIO = { ...postmanIO };
const decodeTo = (raw: string) => Buffer.from(raw, "base64url").toString("utf8").match(/^To: (.*)$/m)?.[1]?.trim() ?? "";

function installGmail() {
  gm = { profile: SENDER, failToken: false, sendStatus: 200, outreach: [], notices: [], sentMatches: [], bounceIds: [], bounceMsgs: {}, calls: [] };
  let n = 0;
  postmanIO.gmailToken = async () => { if (gm.failToken) throw new Error("Gmail token refresh failed (HTTP 400, invalid_grant)"); return "tok"; };
  postmanIO.gmail = async (_t: string, path: string, init: RequestInit = {}) => {
    gm.calls.push(path);
    if (path === "profile") return { status: 200, json: { emailAddress: gm.profile }, text: "" };
    if (path === "messages/send") {
      const to = decodeTo(JSON.parse(String(init.body)).raw);
      if (to === SENDER) { gm.notices.push(to); return { status: 200, json: { id: `n${++n}` }, text: "" }; }
      if (gm.sendStatus !== 200) return { status: gm.sendStatus, json: null, text: "rateLimitExceeded" };
      gm.outreach.push(to);
      return { status: 200, json: { id: `m${++n}`, threadId: `t${n}` }, text: "" };
    }
    if (path.startsWith("messages?")) {
      const query = decodeURIComponent(path);
      if (query.includes("rfc822msgid:")) return { status: 200, json: { messages: gm.sentMatches }, text: "" };
      return { status: 200, json: { messages: gm.bounceIds.map((id) => ({ id })) }, text: "" };
    }
    if (path.startsWith("messages/")) {
      const id = path.split("/")[1].split("?")[0];
      return { status: 200, json: gm.bounceMsgs[id], text: "" };
    }
    throw new Error(`unmocked Gmail path ${path}`);
  };
  postmanIO.fetchThumbnail = async () => ({ status: 200, mimeType: "image/png", data: Buffer.from("png") });
  postmanIO.renderResume = async () => ({ pdf: Buffer.from("%PDF-1.4"), pages: 1, filename: "Vishwa_Mehta_Resume_FDE.pdf", sha256: "x" }) as any;
  postmanIO.sleep = async () => {};
  postmanIO.beforeClaim = null;
}

type Route = { match: RegExp; reply: (url: string, init: any) => { status: number; body: any } | Promise<{ status: number; body: any }> };
let routes: Route[] = [];
const fetchCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input?.url ?? input);
  fetchCalls.push(url);
  const r = routes.find((x) => x.match.test(url));
  if (!r) throw new Error(`unmocked network call: ${url}`);
  const out = await r.reply(url, init);
  return new Response(typeof out.body === "string" ? out.body : JSON.stringify(out.body), { status: out.status });
}) as typeof fetch;
after(() => { globalThis.fetch = realFetch; Object.assign(postmanIO, realIO); });

// ---------- Database ----------

async function reset() {
  const tables = (await q("SELECT tablename FROM pg_tables WHERE schemaname = current_schema()")) as any[];
  await q(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  await q(SCHEMA);
  await q("INSERT INTO answers (question, answer, approved) VALUES ('Default job outreach email', $1, true)", [FIXED_SENTENCES.join("\n")]);
  await setSetting("postman_min_gap_seconds", 0);
  await setSetting("postman_cron_window_start_hour", 0);
  await setSetting("postman_cron_window_end_hour", 24);
  resetThumbnailMemo();
  routes = [];
  fetchCalls.length = 0;
  installGmail();
  delete process.env.POSTMAN_CRON_MODE;
  delete process.env.OPENAI_API_KEY;
  delete process.env.APOLLO_API_KEY;
}
if (DB) beforeEach(reset);

/** An approved campaign with n verified people, the way the cron or a chat approval leaves it. */
async function seedCampaign(o: { company?: string; n?: number; source?: string; mode?: "manual" | "standing"; cron?: boolean; grantId?: number | null; jobSaved?: boolean } = {}) {
  const company = o.company ?? "Acme";
  const domain = `${company.toLowerCase()}.com`;
  const job = o.jobSaved === false ? null : await one("INSERT INTO jobs (source, external_id, url, company, role, status, postman_state) VALUES ('linkedin_saved', $1, 'https://x', $2, 'Forward Deployed Engineer', 'saved', 'started') RETURNING id", [String(Math.floor(Math.random() * 1e9) + 1e9), company]);
  const c = await one(`INSERT INTO postman_campaigns (company, role, domain, resume_variant, target, status, approved_at, approved_quote, approval_mode, cron_eligible, standing_auth_id, job_id, created_by)
    VALUES ($1,'Forward Deployed Engineer',$2,'fde',20,'approved',now(),$3,$4,$5,$6,$7,'cron') RETURNING *`,
    [company, domain, o.mode === "standing" ? `standing auth #${o.grantId}` : "yes, send these", o.mode ?? "manual", o.cron ?? (o.mode !== "standing"), o.grantId ?? null, job?.id ?? null]);
  const people: any[] = [];
  for (let i = 0; i < (o.n ?? 2); i++) {
    const email = `p${i}@${domain}`;
    const ct = await one("INSERT INTO contacts (name, company, domain, email, email_source, email_confidence, status) VALUES ($1,$2,$3,$4,$5,'high','drafted') RETURNING id", [`Person${i} Last${i}`, company, domain, email, o.source ?? "apollo"]);
    const r = renderEmail({ first: `Person${i}`, role: c.role, company, cta: "chat", to: email });
    people.push(await one(`INSERT INTO postman_people (campaign_id, name, first_name, last_name, title, bucket, score, cta, status, contact_id, email, email_source, wave, subject, html, body, sha256)
      VALUES ($1,$2,$3,$4,'Recruiter','recruiter',70,'chat','approved',$5,$6,$7,1,$8,$9,$10,$11) RETURNING *`,
      [c.id, `Person${i} Last${i}`, `Person${i}`, `Last${i}`, ct.id, email, o.source ?? "apollo", r.subject, r.html, r.body, r.sha256]));
  }
  return { c, people };
}

async function grantRow(over: Record<string, any> = {}) {
  const g = await activate({ days: 10, cap: 100, perCompany: 20, variants: ["fde", "ai_engineer", "gtm"], sender: SENDER });
  for (const [k, v] of Object.entries(over)) await q(`UPDATE postman_standing_auth SET ${k} = $2 WHERE id = $1`, [g.id, v]);
  return one("SELECT * FROM postman_standing_auth WHERE id = $1", [g.id]);
}

const parse = (r: any) => JSON.parse(r.content[0].text);

// ---------- Tests ----------

test("a campaign created through the normal chat flow with default settings is visible to the cron only after opt-in", opts, async () => {
  const tools: Record<string, Function> = {};
  registerPostmanTools({ registerTool: (name: string, _c: any, h: Function) => { tools[name] = h; } } as any);
  const realMx = dns.resolveMx;
  dns.resolveMx = (async () => [{ exchange: "mx.acme.com", priority: 1 }]) as any;
  try {
    const ids: number[] = [];
    for (const [company, optIn] of [["Acme", true], ["Beta", false]] as const) {
      const start = parse(await tools.jamie_postman_start({ company, role: "Forward Deployed Engineer", domain: `${company.toLowerCase()}.com` }));
      assert.equal(start.company, company);
      const c = await one("SELECT target FROM postman_campaigns WHERE id = $1", [start.campaign_id]);
      assert.equal(c.target, 25, "default settings: target 25 (Phase 1 only picked target = 20)");
      parse(await tools.jamie_postman_add_people({ campaign_id: start.campaign_id, people: [
        { name: "Ada Lovelace", title: "Technical Recruiter", location: "Seattle, WA", public_email: `ada@${company.toLowerCase()}.com` },
      ] }));
      const built = parse(await tools.jamie_postman_build({ campaign_id: start.campaign_id }));
      assert.equal(built.people.length, 1);
      parse(await tools.jamie_postman_approve({ campaign_id: start.campaign_id, vishwa_said: "yes send it", cron_eligible: optIn }));
      ids.push(start.campaign_id);
    }
    const dry = await cron.runPostmanCron({ mode: "dry-run" });
    assert.deepEqual(dry.eligible_campaigns.map((c: any) => c.id), [ids[0]]);
    const row = await one("SELECT approval_mode, approved_quote FROM postman_campaigns WHERE id = $1", [ids[0]]);
    assert.deepEqual(row, { approval_mode: "manual", approved_quote: "yes send it" });
  } finally {
    dns.resolveMx = realMx;
  }
});

test("disabled mode sends nothing and touches nothing", opts, async () => {
  await seedCampaign();
  assert.deepEqual(await cron.runPostmanCron(), { status: "disabled", reason: "POSTMAN_CRON_MODE is disabled (default)" });
  // send mode still needs the database switch
  const r = await cron.runPostmanCron({ mode: "send" });
  assert.equal(r.status, "disabled");
  assert.match(r.reason, /postman_cron_enabled/);
  assert.equal(gm.calls.length, 0);
  assert.equal(fetchCalls.length, 0);
  assert.equal(Number((await one("SELECT count(*) n FROM postman_cron_runs")).n), 0);
});

test("send mode with the switch on drains standing and opted-in campaigns, and the digest skips sends", opts, async () => {
  const g = await grantRow();
  await seedCampaign({ company: "Acme", n: 3, mode: "standing", grantId: g.id });
  await seedCampaign({ company: "Beta", n: 2, mode: "manual", cron: true });
  await seedCampaign({ company: "Gamma", n: 2, mode: "manual", cron: false });
  await setSetting("postman_cron_enabled", true);
  await setSetting("postman_cron_window_end_hour", 24);
  const r = await cron.runPostmanCron({ mode: "send" });
  assert.equal(r.status, "finished", JSON.stringify(r.errors));
  assert.equal(r.sent, 5);
  assert.equal(gm.outreach.length, 5);
  assert.ok(!gm.outreach.some((t) => t.includes("gamma")), "not opted in");
  // Round-robin: the first two sends hit different companies.
  assert.notEqual(gm.outreach[0].split("@")[1], gm.outreach[1].split("@")[1]);
  // The digest goes to GMAIL_SENDER only and never into sends.
  await setSetting("postman_cron_window_start_hour", 0);
  await setSetting("postman_cron_window_end_hour", 0);
  const d = await cron.runPostmanCron({ mode: "send" });
  assert.equal(d.digest?.sent, true);
  assert.deepEqual(gm.notices, [SENDER]);
  assert.equal(Number((await one("SELECT count(*) n FROM sends")).n), 5);
  assert.equal(Number((await one("SELECT count(*) n FROM sends WHERE lower(to_email) = $1", [SENDER])).n), 0);
  await cron.runPostmanCron({ mode: "send" });
  assert.equal(gm.notices.length, 1, "digest once per day");
});

test("dry-run with Gmail unavailable returns structured output, never a 500, and sends nothing", opts, async () => {
  await seedCampaign();
  gm.failToken = true;
  const r = await cron.runPostmanCron({ mode: "dry-run" });
  assert.equal(r.status, "dry_run");
  assert.equal(r.mailbox.ok, false);
  assert.match(r.mailbox.error, /invalid_grant/);
  assert.equal(r.sent, 0);
  assert.ok(r.would_send >= 0);
  assert.equal(gm.outreach.length, 0);
  // Through the HTTP handler too
  process.env.CRON_SECRET = "s".repeat(20);
  process.env.POSTMAN_CRON_MODE = "dry-run";
  let status = 0; let body = "";
  const res: any = { statusCode: 200, setHeader() {}, end(b: string) { status = this.statusCode; body = b; } };
  await apiPostman({ method: "GET", headers: { authorization: `Bearer ${"s".repeat(20)}` } } as any, res);
  assert.equal(status, 200);
  assert.equal(JSON.parse(body).mailbox.ok, false);
});

test("dry-run verifies the exact mailbox and reports how many it would send", opts, async () => {
  await seedCampaign({ n: 3 });
  const ok = await cron.runPostmanCron({ mode: "dry-run" });
  assert.deepEqual(ok.mailbox, { ok: true, sender: SENDER });
  assert.equal(ok.would_send, 3);
  assert.ok(ok.headroom.limits.length >= 3);
  gm.profile = "someone-else@example.com";
  const wrong = await cron.runPostmanCron({ mode: "dry-run" });
  assert.equal(wrong.mailbox.ok, false);
  assert.match(wrong.mailbox.error, /different mailbox/);
  assert.equal(gm.outreach.length, 0);
});

test("defer vs skip: limits leave people approved; per-person blocks skip", opts, async () => {
  const { c, people } = await seedCampaign({ n: 2 });
  await setSetting("daily_send_limit", 0);
  const r = parse(await nextPostmanEmail(c.id, true, { skipBounceCheck: true }));
  assert.equal(r.wait, true);
  assert.equal(r.deferred, true);
  assert.equal((await one("SELECT count(*)::int n FROM postman_people WHERE status = 'approved'")).n, 2);
  // Paused guessed sends also defer (guessed address, paused): nobody is skipped.
  await setSetting("daily_send_limit", 250);
  await setSetting("guessing_paused", true);
  await q("UPDATE contacts SET email_source = 'guessed' WHERE id = $1", [people[0].contact_id]);
  const p = parse(await nextPostmanEmail(c.id, true, { skipBounceCheck: true }));
  assert.equal(p.deferred, true);
  assert.equal((await one("SELECT status FROM postman_people WHERE id = $1", [people[0].id])).status, "approved");
  await setSetting("guessing_paused", false);
  // Dead end: that person is skipped, the next one sends.
  await q("UPDATE contacts SET status = 'dead_end', email_source = 'apollo' WHERE id = $1", [people[0].contact_id]);
  const s = parse(await nextPostmanEmail(c.id, true, { skipBounceCheck: true }));
  assert.equal(s.sent, true);
  assert.equal((await one("SELECT status FROM postman_people WHERE id = $1", [people[0].id])).status, "skipped");
});

test("headroom: the smallest limit binds, Entrepreneur sends count, and the cap is a setting", opts, async () => {
  const { people } = await seedCampaign({ n: 1 });
  for (let i = 0; i < 5; i++) await q("INSERT INTO sends (contact_id, to_email) VALUES ($1, $2)", [people[0].contact_id, `ent${i}@yc.com`]);
  await setSetting("daily_send_limit", 6);
  let h = await postmanHeadroom();
  assert.equal(h.headroom, 1);
  assert.equal(h.binding, "daily_send_limit");
  await setSetting("daily_send_limit", 250);
  await setSetting("postman_cron_daily_cap", 0);
  h = await postmanHeadroom();
  assert.equal(h.headroom, 0);
  assert.equal(h.binding, "postman_cron_daily_cap");
  assert.match(h.window, /rolling 24 hours/);
});

test("race: another sender lands between the headroom check and the claim", opts, async () => {
  const { c, people } = await seedCampaign({ n: 1 });
  await setSetting("daily_send_limit", 1);
  postmanIO.beforeClaim = async () => { await q("INSERT INTO sends (contact_id, to_email) VALUES ($1, 'entrepreneur@yc.com')", [people[0].contact_id]); };
  const r = parse(await nextPostmanEmail(c.id, true, { skipBounceCheck: true }));
  assert.equal(r.wait, true);
  assert.equal(r.deferred, true);
  assert.equal(gm.outreach.length, 0);
  assert.equal((await one("SELECT status FROM postman_people WHERE id = $1", [people[0].id])).status, "approved");
});

test("race: the cron and a manual send for the same recipient send exactly once", opts, async () => {
  const { c, people } = await seedCampaign({ n: 1 });
  const p = people[0];
  const ctx = await makeSendCtx();
  // The manual send runs while the cron's claim is held: it must wait, not send.
  postmanIO.beforeClaim = async () => {
    postmanIO.beforeClaim = null;
    await q("UPDATE postman_people SET status = 'dispatching' WHERE id = $1", [p.id]);
    const manual = parse(await sendPostmanEmail(c, { ...p, status: "approved" }, ctx));
    assert.equal(manual.wait, true);
    await q("UPDATE postman_people SET status = 'approved' WHERE id = $1", [p.id]);
  };
  const first = parse(await sendPostmanEmail(c, p, ctx));
  assert.equal(first.sent, true);
  const second = parse(await sendPostmanEmail(c, p, ctx));
  assert.equal(second.sent, undefined);
  assert.equal(gm.outreach.length, 1);
  assert.equal((await one("SELECT count(*)::int n FROM sends")).n, 1);
});

test("postman_require_claimed_send refuses the legacy payload; off by default", opts, async () => {
  const { c } = await seedCampaign({ n: 1 });
  const legacy = parse(await nextPostmanEmail(c.id, false));
  assert.ok(legacy.gmail_send_message, "legacy path works while the setting is false");
  await setSetting("postman_require_claimed_send", true);
  const refused = parse(await nextPostmanEmail(c.id, false));
  assert.equal(refused.refused, true);
  assert.match(refused.reason, /send_via_gmail/);
});

test("lease lock: one holder at a time, expiry self-heals, release is holder-checked", opts, async () => {
  assert.equal(await cron.acquireLease("a", 60), true);
  assert.equal(await cron.acquireLease("b", 60), false);
  await cron.releaseLease("b");
  assert.equal(await cron.acquireLease("b", 60), false, "only the holder releases");
  await q(`UPDATE settings SET value = jsonb_build_object('until', (now() - interval '1 second')::text, 'holder', 'a') WHERE key = 'postman_cron_lock'`);
  assert.equal(await cron.acquireLease("b", 60), true, "expired lease is taken over");
  await setSetting("postman_cron_enabled", true);
  assert.equal((await cron.runPostmanCron({ mode: "send" })).status, "already_running");
  await cron.releaseLease("b");
  assert.equal((await cron.runPostmanCron({ mode: "send" })).status, "finished");
  const lock = await one("SELECT value FROM settings WHERE key = 'postman_cron_lock'");
  assert.equal(new Date(lock.value.until).getTime(), 0, "a finished tick releases its lease");
});

test("reconcile logs a unique Sent match and never resends; no match stays on hold and blocks sending", opts, async () => {
  const { people } = await seedCampaign({ n: 2 });
  await q("UPDATE postman_people SET status = 'dispatching' WHERE id = $1", [people[0].id]);
  await setSetting("postman_cron_enabled", true);
  const held = await cron.runPostmanCron({ mode: "send" });
  assert.equal(held.reconcile.unresolved.length, 1);
  assert.equal(held.blocked_by, "unresolved dispatch");
  assert.equal(gm.outreach.length, 0, "never resends, and nothing else goes out while a dispatch is unresolved");
  gm.sentMatches = [{ id: "g1", threadId: "th1" }];
  const fixed = await cron.runPostmanCron({ mode: "send" });
  assert.equal(fixed.reconcile.resolved, 1);
  const p0 = await one("SELECT p.status, s.gmail_message_id FROM postman_people p JOIN sends s ON s.id = p.send_id WHERE p.id = $1", [people[0].id]);
  assert.deepEqual(p0, { status: "sent", gmail_message_id: "g1" });
  assert.ok(!gm.outreach.includes(people[0].email), "the reconciled person was never sent again");
  gm.sentMatches = [{ id: "a" }, { id: "b" }];
  await q("UPDATE postman_people SET status = 'dispatching' WHERE id = $1", [people[1].id]);
  const ambiguous = await cron.runPostmanCron({ mode: "send" });
  assert.equal(ambiguous.reconcile.unresolved[0].matches, 2);
});

test("bounce sweep: oldest first, committed per batch, forward progress across ticks, regardless of campaign status", opts, async () => {
  const { c, people } = await seedCampaign({ n: 3 });
  for (const [i, p] of people.entries()) {
    const s = await one(`INSERT INTO sends (contact_id, to_email, sent_at) VALUES ($1,$2, now() - make_interval(hours => $3)) RETURNING id`, [p.contact_id, p.email, 30 - i]);
    await q("UPDATE postman_people SET status = 'sent', send_id = $2 WHERE id = $1", [p.id, s.id]);
  }
  await q("UPDATE postman_campaigns SET status = 'stopped' WHERE id = $1", [c.id]);
  gm.bounceIds = ["b1"];
  gm.bounceMsgs = { b1: { threadId: "x", internalDate: String(Date.now()), snippet: `Address not found ${people[2].email}`, payload: {} } };
  const mb = await postman.postmanMailbox();
  const budget = { has: () => true } as any;
  const first = await cron.sweepBounces(mb, budget, 2);
  assert.deepEqual([first.due, first.checked, first.bounced], [2, 2, 0]);
  const oldest = (await q("SELECT checked_1h, checked_24h FROM sends ORDER BY sent_at")) as any[];
  assert.deepEqual(oldest.map((s) => s.checked_24h), [true, true, false]);
  const second = await cron.sweepBounces(mb, budget, 2);
  assert.deepEqual([second.due, second.bounced], [1, 1]);
  assert.equal((await one("SELECT bounced FROM sends ORDER BY sent_at DESC LIMIT 1")).bounced, true);
  const third = await cron.sweepBounces(mb, budget, 2);
  assert.equal(third.due, 0);
});

test("bounce streak suspends (not revokes) the grant, alerts GMAIL_SENDER only, and stops sending", opts, async () => {
  const g = await grantRow();
  const { people } = await seedCampaign({ n: 2, mode: "standing", grantId: g.id });
  for (let i = 0; i < 3; i++) await q("INSERT INTO sends (contact_id, to_email, bounced) VALUES ($1, $2, TRUE)", [people[0].contact_id, `x${i}@acme.com`]);
  await setSetting("postman_cron_enabled", true);
  const r = await cron.runPostmanCron({ mode: "send" });
  assert.deepEqual(r.suspended_grants, [g.id]);
  assert.equal(r.blocked_by, "bounce streak");
  const row = await one("SELECT revoked, suspended_reason FROM postman_standing_auth WHERE id = $1", [g.id]);
  assert.equal(row.revoked, false);
  assert.match(row.suspended_reason, /last 3/);
  assert.deepEqual(gm.notices, [SENDER]);
  assert.equal(gm.outreach.length, 0);
});

test("standing auth control: an unchanged grant does send (so the refusals below are real)", opts, async () => {
  const g = await grantRow();
  await seedCampaign({ n: 2, mode: "standing", grantId: g.id });
  await setSetting("postman_cron_enabled", true);
  const r = await cron.runPostmanCron({ mode: "send" });
  assert.equal(r.standing_auth.valid, true);
  assert.equal(r.sent, 2);
});

for (const [name, change, why] of [
  ["template drift", async () => { await q("UPDATE answers SET answer = 'edited'"); }, (r: any) => assert.match(r.template_drift, /no longer has/)],
  ["expiry", async (id: number) => { await q("UPDATE postman_standing_auth SET starts_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id = $1", [id]); }, (r: any) => assert.match(r.standing_auth.problem, /expired/)],
  ["revocation", async (id: number) => { await q("UPDATE postman_standing_auth SET revoked = TRUE WHERE id = $1", [id]); }, (r: any) => assert.match(r.standing_auth.problem, /no standing authorization/)],
  ["mailbox change", async () => { process.env.GMAIL_SENDER = "new@example.com"; gm.profile = "new@example.com"; }, (r: any) => assert.match(r.standing_auth.problem, /different mailbox/)],
  ["suspension", async (id: number) => { await q("UPDATE postman_standing_auth SET suspended_reason = 'manual' WHERE id = $1", [id]); }, (r: any) => assert.match(r.standing_auth.problem, /suspended/)],
] as const) {
  test(`standing auth: the cron refuses to send on ${name}`, opts, async () => {
    const g = await grantRow();
    await seedCampaign({ n: 2, mode: "standing", grantId: g.id });
    await setSetting("postman_cron_enabled", true);
    try {
      await change(g.id);
      const r = await cron.runPostmanCron({ mode: "send" });
      why(r);
      assert.equal(r.sent, 0, JSON.stringify(r.standing_auth));
      assert.equal(gm.outreach.length, 0);
    } finally {
      process.env.GMAIL_SENDER = SENDER;
    }
  });
}

test("grants: 30-day maximum in code and in the table; no MCP tool can create one", opts, async () => {
  await assert.rejects(activate({ days: 31, cap: 10, perCompany: 20, variants: ["fde"], sender: SENDER }), /at most 30/);
  await assert.rejects(q("INSERT INTO postman_standing_auth (template_hash, allowed_resume_variants, daily_cap, expires_at, bound_sender) VALUES ('h', '{fde}', 1, now() + interval '31 days', 'x')"));
  await assert.rejects(activate({ days: 5, cap: 401, perCompany: 20, variants: ["fde"], sender: SENDER }), /postman_cron_daily_cap/);
  const tools: string[] = [];
  registerPostmanTools({ registerTool: (name: string) => tools.push(name) } as any);
  const { buildServer } = await import("../src/server.ts");
  const srv: any = buildServer("all");
  const all = Object.keys(srv._registeredTools ?? {});
  assert.ok(all.length > 20);
  assert.ok(!all.some((t) => /grant|standing/i.test(t)), "no tool can create or activate a grant");
  const g = await activate({ days: 5, cap: 10, perCompany: 20, variants: ["fde"], sender: SENDER });
  assert.equal(g.template_hash, templateHash());
});

test("intake: upsert by LinkedIn job id, re-sync dedupes, application status untouched", opts, async () => {
  const app = await one("INSERT INTO applications (company, role, status) VALUES ('Acme', 'Forward Deployed Engineer', 'saved') RETURNING id");
  const body = { jobs: [
    { job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme", location: "San Francisco, CA" },
    { url: "https://www.linkedin.com/jobs/view/ai-engineer-at-beta-4099999999", title: "AI Engineer", company: "Beta" },
  ] };
  const a = await ingestSavedJobs(body);
  assert.deepEqual([a.ok, (a as any).inserted, (a as any).already_known], [true, 2, 0]);
  await q("UPDATE jobs SET postman_state = 'started' WHERE external_id = '4012345678'");
  const b = await ingestSavedJobs(body);
  assert.deepEqual([(b as any).inserted, (b as any).already_known], [0, 2]);
  const rows = (await q("SELECT external_id, source, status, postman_state FROM jobs ORDER BY external_id")) as any[];
  assert.deepEqual(rows, [
    { external_id: "4012345678", source: "linkedin_saved", status: "saved", postman_state: "started" },
    { external_id: "4099999999", source: "linkedin_saved", status: "saved", postman_state: "queued" },
  ]);
  assert.equal((await one("SELECT status FROM applications WHERE id = $1", [app.id])).status, "saved");
  const { intakeAuthorized } = await import("../api/intake.ts");
  const secret = "i".repeat(40);
  assert.equal(intakeAuthorized(`Bearer ${secret}`, { INTAKE_SECRET: secret }), true);
  assert.equal(intakeAuthorized(`Bearer ${secret}x`, { INTAKE_SECRET: secret }), false);
  assert.equal(intakeAuthorized(`Bearer short`, { INTAKE_SECRET: "short" }), false);
  assert.equal(intakeAuthorized(`Bearer ${secret}`, { INTAKE_SECRET: secret, CRON_SECRET: secret }), false, "must differ from CRON_SECRET");
});

const NAMES = ["Avery Stone", "Blake Rivers", "Casey Moore", "Drew Hale", "Emery Quinn", "Finley Park", "Gray Ellis", "Harper Vance", "Indy Cole", "Jules Marsh"];
const searchBodies: any[] = [];
function apolloRoutes(o: { people: number; verified?: (i: number) => boolean; employees?: number }) {
  let match = 0;
  searchBodies.length = 0;
  routes.push(
    { match: /linkedin\.com\/jobs-guest/, reply: () => ({ status: 200, body: "<html><body>" + "We need a Forward Deployed Engineer to ship AI agents for customers. ".repeat(5) + "</body></html>" }) },
    { match: /mixed_companies\/search/, reply: () => ({ status: 200, body: { organizations: [{ id: "org1", name: "Acme", primary_domain: "acme.com", estimated_num_employees: o.employees }] } }) },
    { match: /mixed_people\/api_search/, reply: (_u, init) => { searchBodies.push(JSON.parse(init.body)); return ({ status: 200, body: { people: Array.from({ length: o.people }, (_, i) => ({ id: `ap${i}`, first_name: `F${i}`, last_name_obfuscated: "x***", title: i % 2 ? "Technical Recruiter" : "Forward Deployed Engineer", country: "United States", city: "Seattle", state: "Washington" })) } }); } },
    { match: /people\/match/, reply: (_u, init) => {
      const id = JSON.parse(init.body).id;
      const i = Number(String(id).slice(2));
      match++;
      const ok = o.verified ? o.verified(i) : true;
      const [first, last] = NAMES[i].split(" ");
      return { status: 200, body: { person: { id, name: NAMES[i], first_name: first, last_name: last, title: "Engineer", email: `${first.toLowerCase()}@acme.com`, email_status: ok ? "verified" : "guessed", city: "Seattle", state: "Washington", country: "United States" } } };
    } },
  );
  return () => match;
}

test("discovery: saved job -> Apollo -> verified people -> review; standing auth approves in code with its own quote", opts, async () => {
  process.env.APOLLO_API_KEY = "test";
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme", location: "Seattle, WA" }] });
  const matches = apolloRoutes({ people: 6, verified: (i) => i !== 3 });
  const g = await grantRow();
  await setSetting("postman_cron_enabled", true);
  await setSetting("postman_cron_people_per_campaign", 4);
  const r = await cron.runPostmanCron({ mode: "send" });
  assert.equal(r.discovery.campaigns_started, 1, JSON.stringify({ e: r.errors, d: r.discovery }));
  assert.equal(r.discovery.verified, 4);
  assert.equal(r.discovery.auto_approved, 1);
  assert.equal(matches(), 5, "enrichment stops at the target");
  const c = await one("SELECT * FROM postman_campaigns WHERE created_by = 'cron'");
  assert.equal(c.approval_mode, "standing");
  assert.equal(c.approved_quote, `standing auth #${g.id}`);
  assert.equal(c.personal_line, "The focus on forward deployed engineering in this role stood out to me.");
  assert.equal(c.personal_line_source, "rules");
  const bodies = (await q("SELECT body FROM postman_people WHERE campaign_id = $1", [c.id])) as any[];
  assert.ok(bodies.length && bodies.every((x) => x.body.includes(c.personal_line)), "every rendered email carries the campaign's personal line");
  const srcs = (await q("SELECT DISTINCT email_source FROM postman_people WHERE campaign_id = $1", [c.id])) as any[];
  assert.deepEqual(srcs.map((x) => x.email_source), ["apollo"]);
  assert.equal(r.sent, 4);
  assert.ok(!fetchCalls.some((u) => /openai/.test(u)), "rules produced the line, so no model call");
  const credits = Number((await one("SELECT sum(credits) n FROM apollo_usage WHERE reason LIKE 'postman%'")).n);
  assert.equal(credits, 6, "1 organization search + 5 matches; people search is free");
  // Re-running intake for the same job does not start a second campaign.
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme" }] });
  const again = await cron.runPostmanCron({ mode: "send" });
  assert.equal(again.discovery.campaigns_started, 0);
});

test("Apollo: the Postman daily credit budget stops enrichment; Entrepreneur credits do not count", opts, async () => {
  process.env.APOLLO_API_KEY = "test";
  await q("INSERT INTO apollo_usage (reason, credits) VALUES ('entrepreneur: people match', 100)");
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme" }] });
  const matches = apolloRoutes({ people: 10 });
  await setSetting("postman_apollo_daily_credits", 3);
  const r = await discover({ budget: { has: () => true }, dry: false, openaiKey: false, model: "m" });
  assert.equal(matches(), 2, "1 credit for the organization, then 2 matches");
  assert.ok(r.notes.some((n) => /credit budget/.test(n)));
  assert.equal(Number((await one("SELECT sum(credits) n FROM apollo_usage WHERE reason LIKE 'postman%'")).n), 3);
  const c = await one("SELECT status FROM postman_campaigns");
  assert.equal(c.status, "finding", "resumes tomorrow");
  // Dry-run never calls Apollo.
  fetchCalls.length = 0;
  await discover({ budget: { has: () => true }, dry: true, openaiKey: false, model: "m" });
  assert.equal(fetchCalls.length, 0);
});

test("personalization: rules first, then a validated model call, else the standard template", opts, async () => {
  const job = { id: 1, description: "We are a retail company that sells shoes in stores. Join our merchandising group and help plan seasonal assortments." };
  assert.deepEqual(await personalLine(job, null, { openaiKey: false, model: "m", dry: false }), { line: null, source: "fallback" });
  let calls = 0;
  routes.push({ match: /api\.openai\.com/, reply: () => { calls++; return { status: 200, body: { choices: [{ message: { content: "my years of experience in AI" } }], usage: { prompt_tokens: 50, completion_tokens: 5 } } }; } });
  process.env.OPENAI_API_KEY = "test";
  assert.deepEqual(await personalLine(job, null, { openaiKey: true, model: "m", dry: false }), { line: null, source: "fallback" });
  assert.equal(calls, 2, "one retry, then fall back");
  routes = [{ match: /api\.openai\.com/, reply: () => ({ status: 200, body: { choices: [{ message: { content: "seasonal assortments" } }], usage: { prompt_tokens: 50, completion_tokens: 3 } } }) }];
  assert.deepEqual(await personalLine(job, null, { openaiKey: true, model: "m", dry: false }), { line: "The focus on seasonal assortments in this role stood out to me.", source: "llm" });
  routes = [{ match: /api\.openai\.com/, reply: () => { throw new Error("timeout"); } }];
  assert.deepEqual(await personalLine(job, null, { openaiKey: true, model: "m", dry: false }), { line: null, source: "fallback" });
  const usage = (await q("SELECT outcome, input_tokens FROM postman_model_usage ORDER BY id")) as any[];
  assert.equal(usage.length, 5);
  assert.match(usage[0].outcome, /rejected/);
  assert.equal(usage[2].outcome, "accepted");
  assert.match(usage[3].outcome, /^(error|http_0)$/, "a timeout or network error is logged, then the template is used");
});

test("Apollo: contact history is reused so nobody is contacted twice, and every lookup is logged exactly once", opts, async () => {
  process.env.APOLLO_API_KEY = "test";
  const old = await one("INSERT INTO contacts (name, company, email, email_source, status) VALUES ('Old Contact', 'Elsewhere', 'avery@acme.com', 'apollo', 'sent') RETURNING id");
  await q("INSERT INTO sends (contact_id, to_email) VALUES ($1, 'avery@acme.com')", [old.id]);
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme" }] });
  const matches = apolloRoutes({ people: 4 });
  const r = await discover({ budget: { has: () => true }, dry: false, openaiKey: false, model: "m" });
  assert.equal(r.already_contacted, 1);
  assert.equal(r.verified, 3);
  const emails = ((await q("SELECT email FROM postman_people ORDER BY id")) as any[]).map((x) => x.email);
  assert.ok(!emails.includes("avery@acme.com"));
  const lookups = Number((await one("SELECT count(*) n FROM apollo_usage WHERE reason = 'postman: people match (cron)'")).n);
  assert.equal(lookups, matches(), "one apollo_usage row per people/match call");
});

test("a CTA change at approval keeps the campaign's personal line", opts, async () => {
  const tools: Record<string, Function> = {};
  registerPostmanTools({ registerTool: (name: string, _c: any, h: Function) => { tools[name] = h; } } as any);
  const { c, people } = await seedCampaign({ n: 1 });
  const line = "The focus on AI agents in this role stood out to me.";
  await q("UPDATE postman_campaigns SET status = 'review', approved_at = NULL, personal_line = $2 WHERE id = $1", [c.id, line]);
  await q("UPDATE postman_people SET status = 'picked' WHERE id = $1", [people[0].id]);
  parse(await tools.jamie_postman_approve({ campaign_id: c.id, vishwa_said: "yes", cta_changes: [{ person_id: people[0].id, cta: "refer" }] }));
  const p = await one("SELECT body, cta FROM postman_people WHERE id = $1", [people[0].id]);
  assert.equal(p.cta, "refer");
  assert.ok(p.body.includes(line));
});

test("jamie_postman_intake queues tagged saved jobs through the connector and dedupes", opts, async () => {
  const tools: Record<string, Function> = {};
  registerPostmanTools({ registerTool: (name: string, _c: any, h: Function) => { tools[name] = h; } } as any);
  const jobs = [{ job_id: "4498361209", title: "Forward Deploy Engineer", company: "Parasail", location: "San Mateo, CA" }];
  assert.deepEqual([parse(await tools.jamie_postman_intake({ jobs })).inserted], [1]);
  assert.deepEqual([parse(await tools.jamie_postman_intake({ jobs })).already_known], [1]);
  assert.equal((await one("SELECT postman_state FROM jobs WHERE external_id = '4498361209'")).postman_state, "queued");
});

test("small companies are searched without a title filter and capped at postman_small_company_people", opts, async () => {
  process.env.APOLLO_API_KEY = "test";
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deploy Engineer", company: "Acme" }] });
  apolloRoutes({ people: 10, employees: 58 });
  await setSetting("postman_small_company_people", 3);
  await discover({ budget: { has: () => true }, dry: false, openaiKey: false, model: "m" });
  assert.equal(searchBodies[0].person_titles, undefined, "no title filter for a 58-person company");
  const c = await one("SELECT target FROM postman_campaigns WHERE created_by = 'cron'");
  assert.equal(c.target, 3);
  assert.equal(Number((await one("SELECT count(*) n FROM postman_people")).n), 3);
});

test("large or unknown-size companies keep the title filter, including startup titles", opts, async () => {
  process.env.APOLLO_API_KEY = "test";
  await ingestSavedJobs({ jobs: [{ job_id: "4012345678", title: "Forward Deployed Engineer", company: "Acme" }] });
  apolloRoutes({ people: 4, employees: 5000 });
  await discover({ budget: { has: () => true }, dry: false, openaiKey: false, model: "m" });
  assert.ok(searchBodies[0].person_titles.includes("Member of Technical Staff"));
  assert.equal((await one("SELECT target FROM postman_campaigns WHERE created_by = 'cron'")).target, 20);
});
