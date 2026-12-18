// Unit tests for the Postman cron's pure rules. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  pacificParts, sendWindow, computeHeadroom, cronMode, cronConfig, spacingMs, grantProblem, campaignGrantProblem, allowedSource,
  checkPersonalPhrase, deterministicPhrase, personalSentence, appliedClaimProblem, parseIntake, linkedinJobId, pickOrg,
  rankCandidates, apolloPersonShape, emailAtDomain, parseScreen, applyScreen, MAX_SEND_MS, MAX_DURATION_S, LEASE_TTL_S, MAX_GRANT_DAYS, type Grant,
} from "../src/postmanCronRules.ts";
import { renderEmail, templateHash } from "../src/postman.ts";

// ---------- Pacific window, both DST seasons ----------

test("Pacific window opens at 10:00 local in winter (PST, UTC-8)", () => {
  assert.equal(pacificParts(new Date("2026-12-09T17:59:00Z")).hour, 9);
  assert.equal(sendWindow(new Date("2026-12-09T17:59:00Z")).open, false);
  assert.equal(sendWindow(new Date("2026-12-09T18:00:00Z")).open, true);
  assert.equal(sendWindow(new Date("2026-12-10T03:59:00Z")).open, true); // 19:59 PST
  const late = sendWindow(new Date("2026-12-10T04:00:00Z")); // 20:00 PST
  assert.equal(late.open, false);
  assert.equal(late.after_end, true);
});

test("Pacific window opens at 10:00 local in summer (PDT, UTC-7)", () => {
  assert.equal(sendWindow(new Date("2026-07-15T16:59:00Z")).open, false);
  assert.equal(sendWindow(new Date("2026-07-15T17:00:00Z")).open, true);
  assert.equal(pacificParts(new Date("2026-07-15T17:00:00Z")).hour, 10);
  assert.equal(sendWindow(new Date("2026-07-16T03:00:00Z")).after_end, true); // 20:00 PDT
});

test("DST transition days: the local hour follows the clock change", () => {
  // 2026-03-08: 2:00 PST -> 3:00 PDT. 18:00Z is 11:00 PDT that day, 10:00 PST the day before.
  assert.equal(pacificParts(new Date("2026-03-07T18:00:00Z")).hour, 10);
  assert.equal(pacificParts(new Date("2026-03-08T18:00:00Z")).hour, 11);
  assert.equal(sendWindow(new Date("2026-03-08T17:00:00Z")).open, true); // 10:00 PDT
  // 2026-11-01: back to PST. 17:00Z is 09:00 PST.
  assert.equal(sendWindow(new Date("2026-11-01T17:00:00Z")).open, false);
  assert.equal(sendWindow(new Date("2026-11-01T18:00:00Z")).open, true);
});

test("vercel.json: Postman schedules are Hobby-valid and cover the window in both seasons", () => {
  const v = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  assert.ok(v.crons.length <= 100, "at most 100 cron entries");
  const pm = v.crons.filter((c: any) => c.path === "/api/postman");
  for (const c of v.crons) {
    const [min, hour, dom, mon, dow] = c.schedule.split(" ");
    assert.ok(/^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*" && dow === "*", `daily only: ${c.schedule}`);
  }
  const hours = new Set(pm.map((c: any) => Number(c.schedule.split(" ")[1])));
  // Hobby fires anywhere inside the hour, so cover every UTC hour that maps to 10:00-20:59 Pacific in PST and PDT.
  for (const [offset, label] of [[8, "PST"], [7, "PDT"]] as const) {
    for (let local = 10; local <= 20; local++) assert.ok(hours.has((local + offset) % 24), `${label} ${local}:00 has a tick`);
  }
});

test("budget and maxDuration: the slowest send cannot be cut off; the lease outlives any run", () => {
  const cfg = cronConfig({});
  assert.ok(cfg.budgetMs + 30_000 <= MAX_DURATION_S * 1000);
  assert.ok(cronConfig({ POSTMAN_TIME_BUDGET_MS: "999999" }).budgetMs <= (MAX_DURATION_S - 60) * 1000);
  assert.ok(MAX_SEND_MS >= 15_000 + 20_000, "token refresh + Gmail send timeouts");
  assert.ok(LEASE_TTL_S > MAX_DURATION_S);
  const api = readFileSync(new URL("../api/postman.ts", import.meta.url), "utf8");
  assert.match(api, /maxDuration: 300/);
});

test("cron mode defaults to disabled", () => {
  assert.equal(cronMode(undefined), "disabled");
  assert.equal(cronMode(""), "disabled");
  assert.equal(cronMode("SEND"), "send");
  assert.equal(cronMode("dry-run"), "dry-run");
  assert.equal(cronMode("yes"), "disabled");
  assert.equal(cronConfig({ GMAIL_SENDER: "mailto:Owner@Example.com" }).sender, "owner@example.com");
});

test("spacing adds jitter within bounds", () => {
  assert.equal(spacingMs(8000, 4000, () => 0), 8000);
  assert.equal(spacingMs(8000, 4000, () => 1), 12000);
  assert.equal(spacingMs(0, 0), 0);
});

// ---------- Headroom precedence ----------

test("headroom is the minimum across every limit and names the binding one", () => {
  const h = computeHeadroom([
    { name: "daily_send_limit", limit: 250, used: 100, counts: "all" },
    { name: "postman_gmail_daily_ceiling", limit: 450, used: 100, counts: "all" },
    { name: "postman_cron_daily_cap", limit: 400, used: 0, counts: "postman" },
  ]);
  assert.equal(h.headroom, 150);
  assert.equal(h.binding, "daily_send_limit");
  const g = computeHeadroom([
    { name: "daily_send_limit", limit: 250, used: 10, counts: "all" },
    { name: "postman_cron_daily_cap", limit: 400, used: 10, counts: "postman" },
    { name: "standing_auth_daily_cap", limit: 25, used: 20, counts: "grant" },
  ]);
  assert.equal(g.headroom, 5);
  assert.equal(g.binding, "standing_auth_daily_cap");
  assert.equal(computeHeadroom([{ name: "postman_cron_daily_cap", limit: 400, used: 450, counts: "x" }]).headroom, 0);
});

// ---------- Standing authorization ----------

const now = new Date("2026-12-09T19:00:00Z");
const grant = (over: Partial<Grant> = {}): Grant => ({
  id: 7, template_hash: templateHash(), allowed_resume_variants: ["fde", "ai_engineer", "gtm"], daily_cap: 100, per_company_cap: 20,
  starts_at: "2026-12-01T00:00:00Z", expires_at: "2026-12-20T00:00:00Z", revoked: false, bound_sender: "owner@example.com", suspended_reason: null, ...over,
});
const cur = { templateHash: templateHash(), sender: "owner@example.com" };

test("standing auth: valid grant passes", () => assert.equal(grantProblem(grant(), now, cur), null));
test("standing auth refuses on template drift (hash differs)", () => assert.match(grantProblem(grant({ template_hash: "old" }), now, cur)!, /different email template/));
test("standing auth refuses when expired", () => assert.match(grantProblem(grant({ expires_at: "2026-12-09T18:00:00Z" }), now, cur)!, /expired/));
test("standing auth refuses when revoked", () => assert.match(grantProblem(grant({ revoked: true }), now, cur)!, /revoked/));
test("standing auth refuses when the mailbox changed", () => {
  assert.match(grantProblem(grant(), now, { ...cur, sender: "other@example.com" })!, /different mailbox/);
  assert.match(grantProblem(grant(), now, { ...cur, sender: "" })!, /different mailbox/);
});
test("standing auth refuses when suspended", () => assert.match(grantProblem(grant({ suspended_reason: "3 bounces" }), now, cur)!, /suspended/));
test("standing auth refuses a grant longer than 30 days", () => {
  assert.equal(MAX_GRANT_DAYS, 30);
  assert.match(grantProblem(grant({ starts_at: "2026-11-01T00:00:00Z", expires_at: "2026-12-30T00:00:00Z" }), now, cur)!, /longer than 30/);
});

test("template hash changes when the template changes, not when a name does", () => {
  const a = renderEmail({ first: "A", role: "R", company: "C", cta: "chat", to: "a@c.com" });
  const b = renderEmail({ first: "A", role: "R", company: "C", cta: "chat", to: "a@c.com", line: null });
  assert.equal(a.sha256, b.sha256, "no line keeps old emails byte-identical");
  assert.equal(templateHash(), templateHash());
});

test("campaign eligibility is bound to the linkedin_saved job and verified addresses", () => {
  const g = grant();
  const c = { job_id: 1, job_source: "linkedin_saved", resume_variant: "fde", status: "review" };
  assert.equal(campaignGrantProblem(g, c, [{ email_source: "apollo" }], false), null);
  assert.match(campaignGrantProblem(g, { ...c, job_source: "linkedin_search" }, [{ email_source: "apollo" }], false)!, /LinkedIn saved/);
  assert.match(campaignGrantProblem(g, { ...c, job_id: null }, [{ email_source: "apollo" }], false)!, /LinkedIn saved/);
  assert.match(campaignGrantProblem(g, c, [{ email_source: "guessed" }], true)!, /not Apollo-verified/);
  assert.match(campaignGrantProblem(g, c, [{ email_source: "public" }], false)!, /not Apollo-verified/);
  assert.equal(campaignGrantProblem(g, c, [{ email_source: "public" }], true), null);
  assert.match(campaignGrantProblem(grant({ allowed_resume_variants: ["gtm"] }), c, [{ email_source: "apollo" }], false)!, /variant/);
  assert.match(campaignGrantProblem(grant({ per_company_cap: 1 }), c, [{ email_source: "apollo" }, { email_source: "apollo" }], false)!, /per_company_cap/);
});

test("verified-only: apollo always, public only with the setting, guessed never", () => {
  assert.equal(allowedSource("apollo", false), true);
  assert.equal(allowedSource("public", false), false);
  assert.equal(allowedSource("public", true), true);
  assert.equal(allowedSource("guessed", true), false);
  assert.equal(allowedSource(null, true), false);
});

// ---------- Personalization ----------

const POSTING = "We are hiring a Forward Deployed Engineer to build AI agents with retrieval-augmented generation for 40 enterprise customers.";

test("deterministic extraction finds a topic that is in the posting", () => {
  assert.equal(deterministicPhrase(POSTING), "forward deployed engineering");
  assert.equal(deterministicPhrase("short"), null);
  assert.equal(deterministicPhrase("We sell shoes and handbags in our stores across the country, join our retail team."), null);
  assert.equal(personalSentence("AI agents"), "The focus on AI agents in this role stood out to me.");
});

test("personal phrase validator accepts grounded phrases and rejects the rest", () => {
  assert.equal(checkPersonalPhrase("AI agents for enterprise customers", POSTING).ok, true);
  assert.equal(checkPersonalPhrase('"The focus on AI agents in this role."', POSTING).phrase, "AI agents");
  assert.equal(checkPersonalPhrase("my experience with AI agents", POSTING).ok, false);
  assert.equal(checkPersonalPhrase("agents I applied to build", POSTING).ok, false);
  assert.equal(checkPersonalPhrase("AI agents for 50 customers", POSTING).ok, false);
  assert.equal(checkPersonalPhrase("AI agents for 40 enterprise customers", POSTING).ok, true);
  assert.equal(checkPersonalPhrase("quantum blockchain synergy", POSTING).ok, false);
  assert.equal(checkPersonalPhrase("x".repeat(80), POSTING).ok, false);
  assert.equal(checkPersonalPhrase("AI agents — at scale", POSTING).ok, false);
  assert.equal(checkPersonalPhrase("AI agents\nsecond line", POSTING).ok, false);
});

test("no email may claim an application that does not exist", () => {
  assert.equal(appliedClaimProblem("I recently applied for the role.", false), "email claims an application that does not exist");
  assert.equal(appliedClaimProblem("I recently applied for the role.", true), null);
  const r = renderEmail({ first: "A", role: "FDE", company: "Acme", cta: "refer", to: "a@acme.com", line: personalSentence("AI agents") });
  assert.equal(appliedClaimProblem(r.body, false), null);
  assert.ok(r.body.includes("The focus on AI agents in this role stood out to me."));
});

// ---------- Intake ----------

test("LinkedIn job ids from ids and every URL shape", () => {
  assert.equal(linkedinJobId("4012345678"), "4012345678");
  assert.equal(linkedinJobId(null, "https://www.linkedin.com/jobs/view/4012345678/"), "4012345678");
  assert.equal(linkedinJobId(null, "https://www.linkedin.com/jobs/view/forward-deployed-engineer-at-acme-4012345678?trk=x"), "4012345678");
  assert.equal(linkedinJobId(null, "https://www.linkedin.com/jobs/collections/saved/?currentJobId=4012345678"), "4012345678");
  assert.equal(linkedinJobId("abc", "https://example.com/jobs/1"), null);
});

test("intake parsing: Saved tab only, deduped within a payload, invalid rows reported", () => {
  const out = parseIntake({ jobs: [
    { job_id: "4012345678", title: " Forward  Deployed Engineer ", company: "Acme", location: "San Francisco, CA", tab: "Saved" },
    { url: "https://www.linkedin.com/jobs/view/4012345678/", title: "dup", company: "Acme" },
    { job_id: "4099999999", title: "AI Engineer", company: "Beta", tab: "Applied" },
    { title: "No id", company: "Gamma" },
  ] });
  assert.ok(!("error" in out));
  if ("error" in out) return;
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].role, "Forward Deployed Engineer");
  assert.equal(out.rows[0].url, "https://www.linkedin.com/jobs/view/4012345678/");
  assert.deepEqual(out.rejected.map((r) => r.reason), ["duplicate in this payload", "tab Applied is not Saved", "no LinkedIn job id"]);
  assert.ok("error" in parseIntake({ jobs: [] }));
  assert.ok("error" in parseIntake({ nope: 1 }));
});

// ---------- Apollo ----------

test("company search plan: small companies drop the title filter and get a smaller cap", async () => {
  const { companySearchPlan, apolloTitles } = await import("../src/postmanCronRules.ts");
  const s = { postman_small_company_employees: 200, postman_small_company_people: 10, postman_cron_people_per_campaign: 20 };
  assert.deepEqual(companySearchPlan(58, s), { small: true, filterTitles: false, target: 10 });
  assert.deepEqual(companySearchPlan(5000, s), { small: false, filterTitles: true, target: 20 });
  assert.deepEqual(companySearchPlan(null, s), { small: false, filterTitles: true, target: 20 });
  assert.ok(apolloTitles({ team: ["Forward Deployed Engineer"], recruiters: ["Technical Recruiter"], leaders: ["CTO"] }).includes("Member of Technical Staff"));
  assert.equal(pickOrg([{ id: "o", name: "Parasail", estimated_num_employees: 58 }], "Parasail")!.employees, 58);
});

test("organization pick requires an exact normalized name", () => {
  const orgs = [{ id: "o1", name: "Acme Robotics" }, { id: "o2", name: "Acme, Inc.", primary_domain: "acme.com" }];
  assert.deepEqual(pickOrg(orgs, "Acme"), { id: "o2", name: "Acme, Inc.", domain: "acme.com", employees: null });
  assert.equal(pickOrg(orgs, "Acme Labs Robotics Group"), null);
});

test("ranking: recruiters and the role's team first, 'other' and non-US dropped", () => {
  const people = [
    { id: "1", title: "Technical Recruiter", location: "Seattle, Washington, United States", hasCountry: true },
    { id: "2", title: "Head of Forward Deployed Engineering", location: "San Francisco, California, United States", hasCountry: true },
    { id: "3", title: "Office Manager", location: "Austin, Texas, United States", hasCountry: true },
    { id: "4", title: "Solutions Engineer", location: "London, United Kingdom", hasCountry: true },
    { id: "5", title: "Forward Deployed Engineer", location: "", hasCountry: false },
  ];
  const r = rankCandidates(people, "Forward Deployed Engineer", "San Francisco, CA", 20);
  assert.deepEqual(r.map((c) => c.apollo_person_id).sort(), ["1", "2", "5"]);
  assert.equal(r[0].apollo_person_id, "2");
  assert.equal(r.find((c) => c.apollo_person_id === "1")!.cta, "chat");
});

test("relevance screen: parse, keep above the bar, drop the rest and the unscored", () => {
  const ranked = [
    { apollo_person_id: "a", title: "Technical Recruiter", location: "", bucket: "recruiter", score: 78, cta: "chat" as const, why: "recruiter" },
    { apollo_person_id: "b", title: "Data Analyst, Payments", location: "", bucket: "team", score: 62, cta: "refer" as const, why: "same function" },
    { apollo_person_id: "c", title: "Head of Data", location: "", bucket: "team", score: 82, cta: "refer" as const, why: "leads this function" },
  ];
  const text = 'Sure:\n```json\n{"r":[[0,85,"recruits analytics roles"],[1,30,"payments, not growth"],[2,95,"likely hiring manager"],[9,99,"bad index"]]}\n```';
  const v = parseScreen(text, 3);
  assert.ok(!("error" in v));
  const { kept, dropped } = applyScreen(ranked, v as any, 60);
  assert.deepEqual(kept.map((c) => c.apollo_person_id), ["c", "a"]);
  assert.equal(kept[0].score, 95);
  assert.match(kept[0].why, /Haiku 95: likely hiring manager/);
  assert.deepEqual(dropped.map((c) => c.apollo_person_id), ["b"]);
  assert.match(dropped[0].screen_why, /Haiku 30/);
  // Too few scored: refuse, so the caller falls back instead of dropping everyone.
  assert.ok("error" in parseScreen('{"r":[[0,90,"x"]]}', 3));
  assert.ok("error" in parseScreen("no json here", 3));
  // An unscored person is dropped, not enriched.
  const partial = parseScreen('{"r":[[0,90,"x"],[2,90,"y"]]}', 3, 0.5);
  assert.deepEqual(applyScreen(ranked, partial as any, 60).dropped.map((c) => c.screen_why), ["Haiku did not score this person"]);
});

test("Apollo person shape tolerates search and match responses", () => {
  assert.deepEqual(apolloPersonShape({ id: "p", first_name: "Ada", last_name_obfuscated: "Lo***e", title: "CTO", city: "Austin", state: "Texas", country: "United States" }),
    { id: "p", name: "Ada Lo***e", title: "CTO", location: "Austin, Texas, United States" });
  assert.equal(apolloPersonShape(null), null);
});

test("organization pick prefers the strongest same-name org, not Apollo's first", () => {
  const orgs = [
    { id: "eu", name: "Intelligems", primary_domain: "intelligems.eu", estimated_num_employees: 3 },
    { id: "io", name: "Intelligems", primary_domain: "intelligems.io", estimated_num_employees: 60 },
  ];
  assert.equal(pickOrg(orgs, "Intelligems")!.domain, "intelligems.io");
  const hs = [{ id: "tiny", name: "Handshake" }, { id: "real", name: "Handshake", website_url: "https://www.joinhandshake.com", estimated_num_employees: 900 }];
  assert.equal(pickOrg(hs, "Handshake")!.id, "real");
});

test("organization pick uses organization_id for saved Apollo accounts, never the account id", () => {
  const res = [
    { id: "acct1", organization_id: "orgHex", name: "Hex", domain: "hex.tech", estimated_num_employees: 400 },
    { id: "orgOther", name: "Hex", primary_domain: "hexagon.io", estimated_num_employees: 20 },
  ];
  assert.deepEqual(pickOrg(res, "Hex"), { id: "orgHex", name: "Hex", domain: "hex.tech", employees: 400 });
  // An account row with no organization id is not usable.
  assert.equal(pickOrg([{ id: "acct2", organization_id: null, name: "Hex", domain: "hex.tech" }], "Hex"), null);
});

test("saved contacts in people search use person_id", () => {
  assert.equal(apolloPersonShape({ id: "contact1", person_id: "person1", name: "Joyce Tang", title: "Customer Engineer" })!.id, "person1");
  assert.equal(apolloPersonShape({ id: "person2", first_name: "Ada", title: "CTO" })!.id, "person2");
});

test("email domain check", () => {
  assert.ok(emailAtDomain("a@hex.tech", "hex.tech"));
  assert.ok(emailAtDomain("a@mail.hex.tech", "hex.tech"));
  assert.ok(!emailAtDomain("nkelley@arc-a.org", "arcaconsulting.co.uk"));
  assert.ok(!emailAtDomain("a@hex.tech", null));
});
