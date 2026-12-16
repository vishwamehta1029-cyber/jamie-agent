// Pure tests for the code-first auto-apply rules. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  tierFor, queueOrder, matchPosting, formPlanKey, normalizeLabel, templateKind, templateAnswer, postingKeywords,
  extractEmailCode, emailCodeQuery, plusAddress, isConfirmation, confirmationQuery, loginDomainOk, portalPassword,
  credentialKey, encryptSecret, decryptSecret, retryOnce, buildFunnel, confirmationPause, missedSlots, reasonCode, worstOption,
} from "../src/autoApply.ts";
import { parseGreenhouseQuestions, greenhouseJobId } from "../src/atsQuestions.ts";
import { checkAnswer, ATS_PLAYBOOK } from "../src/adminRules.ts";
import { runnerAuthorized } from "../src/runnerApi.ts";
import { writeAnswer } from "../src/answerWriter.ts";
import { valuesFor, formUrl } from "../runner/jamie-runner.mjs";

const JD = "You will deploy AI agents and LLM applications for customers, build API integrations in Python, and own customer deployments end to end. Agents, agents.";

test("tiering: no-account boards are tier 1, account portals tier 2, the rest tier 3", () => {
  assert.deepEqual(["greenhouse", "lever", "ashby", "workday", "icims", "taleo", "linkedin", "other", null].map(tierFor), [1, 1, 1, 2, 2, 2, 3, 3, 3]);
});

test("queue order: tier, then saved picks, then fit, then oldest", () => {
  const items = [
    { id: 1, tier: 3 as const, saved: true, fit: 99 },
    { id: 2, tier: 1 as const, saved: false, fit: 90 },
    { id: 3, tier: 1 as const, saved: true, fit: 10 },
    { id: 4, tier: 2 as const, saved: true, fit: null },
    { id: 5, tier: 1 as const, saved: true, fit: 50 },
    { id: 6, tier: 1 as const, saved: true, fit: 50 },
  ];
  assert.deepEqual(queueOrder(items).map((i) => i.id), [5, 6, 3, 2, 4, 1]);
});

test("employer posting match: exact title wins and prefers the same city; fuzzy needs 80%", () => {
  const ps = [{ title: "Forward Deployed Engineer", location: "New York" }, { title: "Forward Deployed Engineer", location: "Seattle, WA" }, { title: "Account Executive" }];
  assert.equal(matchPosting("Forward Deployed Engineer (Remote)", ps, "Seattle, WA")?.location, "Seattle, WA");
  assert.equal(matchPosting("Senior Forward Deployed Engineer", ps)?.title, "Forward Deployed Engineer");
  assert.equal(matchPosting("Solutions Engineer", ps), null);
});

test("form plan key ignores order, case, asterisks and duplicates", () => {
  const a = formPlanKey("greenhouse", ["First Name *", "Email", "Why Acme?"]);
  const b = formPlanKey("greenhouse", ["why acme", "EMAIL", "first name", "Email"]);
  assert.equal(a, b);
  assert.notEqual(a, formPlanKey("lever", ["First Name *", "Email", "Why Acme?"]));
  assert.equal(normalizeLabel("Phone (required) *"), "phone");
});

test("templates: kinds, keywords, and every template passes the answer checks", () => {
  assert.equal(templateKind("Why do you want to work at Acme?"), "why_company");
  assert.equal(templateKind("Why are you interested in this role?"), "why_role");
  assert.equal(templateKind("Cover Letter"), "cover_note");
  assert.equal(templateKind("Describe a hard bug"), null);
  assert.deepEqual(postingKeywords(JD).slice(0, 1), ["AI agents"]);
  const slots = { company: "Acme", role: "Forward Deployed Engineer (Remote)", jd: JD, title: "Forward Deployed Engineer", employer: "Profundity Group", portfolio: "https://vishwamehta.vercel.app/" };
  for (const label of ["Why do you want to work at Acme?", "Why this role?", "Cover letter"]) {
    const t = templateAnswer(label, slots)!;
    assert.ok(t && t.includes("Acme") || label === "Why this role?", label);
    assert.deepEqual(checkAnswer(t, { brainNumbers: new Set() }), [], t);
    assert.ok(!t.includes("("), "role suffix stripped");
  }
  assert.equal(templateAnswer("Why us?", { ...slots, jd: "Great team." }), null, "too few keywords -> model or Claude");
  assert.equal(templateAnswer("Why us?", slots, 40), null, "over the limit -> no template");
});

test("email codes: digits near 'code', verification links, never unrelated links", () => {
  assert.deepEqual(extractEmailCode("Your verification code is 482913. It expires in 10 minutes."), { code: "482913" });
  assert.deepEqual(extractEmailCode("Use code: AB12CD to sign in"), { code: "AB12CD" });
  assert.deepEqual(extractEmailCode("739201 is your security code"), { code: "739201" });
  assert.deepEqual(extractEmailCode("Click to verify", '<a href="https://x.com/unsubscribe">u</a><a href="https://acme.wd5.myworkdayjobs.com/verify?t=1&amp;u=2">v</a>'), { link: "https://acme.wd5.myworkdayjobs.com/verify?t=1&u=2" });
  assert.equal(extractEmailCode("Thanks for applying to Acme"), null);
  assert.match(emailCodeQuery("v+jobs@gmail.com", "myworkday.com"), /^to:v\+jobs@gmail\.com from:myworkday\.com newer_than:1h$/);
  assert.equal(plusAddress("vishwa@gmail.com"), "vishwa+jobs@gmail.com");
  assert.equal(plusAddress("vishwa+old@gmail.com", "jobs"), "vishwa+jobs@gmail.com");
});

test("confirmation matcher needs the company and a phrase", () => {
  assert.ok(isConfirmation({ subject: "Thank you for applying to Acme Inc." }, "Acme Inc"));
  assert.ok(isConfirmation({ subject: "Your application", snippet: "We received your application", from: "Acme Recruiting <no-reply@acme.com>" }, "Acme"));
  assert.ok(!isConfirmation({ subject: "Thank you for applying to Globex" }, "Acme"));
  assert.ok(!isConfirmation({ subject: "Acme newsletter" }, "Acme"));
  assert.match(confirmationQuery("Acme (AI)"), /^"Acme AI" \("thank you for applying"/);
});

test("credential domain check: same https host only", () => {
  const portal = "https://acme.wd5.myworkdayjobs.com/en-US/careers";
  assert.ok(loginDomainOk("https://acme.wd5.myworkdayjobs.com/en-US/careers/login", portal));
  assert.ok(!loginDomainOk("https://evil.wd5.myworkdayjobs.com/login", portal));
  assert.ok(!loginDomainOk("http://acme.wd5.myworkdayjobs.com/login", portal));
  assert.ok(!loginDomainOk("https://acme.wd5.myworkdayjobs.com.evil.io/login", portal));
  assert.ok(!loginDomainOk("not a url", portal));
});

test("password rule: base, fixed variant, then random", () => {
  assert.equal(portalPassword("BasePassw0rd", 0), "BasePassw0rd");
  const v1 = portalPassword("BasePassw0rd", 1);
  assert.equal(v1, portalPassword("BasePassw0rd", 1), "variant 1 is a fixed rule");
  assert.match(v1, /[A-Z]/); assert.match(v1, /[a-z]/); assert.match(v1, /\d/); assert.match(v1, /[^A-Za-z0-9]/);
  const r = portalPassword("x", 2);
  assert.equal(r.length, 24);
  assert.notEqual(r, portalPassword("x", 2));
});

test("encryption round trip, tamper detection, key format", () => {
  const key = credentialKey(randomBytes(32).toString("hex"));
  const box = encryptSecret("s3cret pass", key);
  assert.ok(!box.includes("s3cret"));
  assert.equal(decryptSecret(box, key), "s3cret pass");
  const parts = box.split(":"); parts[3] = Buffer.from("tampered").toString("base64");
  assert.throws(() => decryptSecret(parts.join(":"), key));
  assert.throws(() => decryptSecret(box, credentialKey(randomBytes(32).toString("base64"))));
  assert.throws(() => credentialKey("short"));
});

test("retry once: one retry on a retryable error, none otherwise", async () => {
  let n = 0;
  assert.equal(await retryOnce(async (a) => { n++; if (a === 0) throw new Error("load"); return "ok"; }), "ok");
  assert.equal(n, 2);
  n = 0;
  await assert.rejects(retryOnce(async () => { n++; throw new Error("x"); }));
  assert.equal(n, 2, "never a third try");
  n = 0;
  await assert.rejects(retryOnce(async () => { n++; throw new Error("fatal"); }, () => false));
  assert.equal(n, 1);
});

test("reason codes from free text", () => {
  const cases: [string, string][] = [
    ["Workday needs an account sign-in; hand to Vishwa", "sign_in_wall"], ["create an account to apply", "account_needed"],
    ["hCaptcha shown", "captcha"], ["resume upload failed", "upload_failed"], ["page did not load (timeout)", "page_load_failed"],
    ["can't answer: visa question not in brain", "unanswerable_question"], ["SMS code required", "sms_or_authenticator"],
    ["captcha", "captcha"], ["something odd", "other"],
  ];
  for (const [t, want] of cases) assert.equal(reasonCode(t), want, t);
  assert.equal(reasonCode(""), null);
  assert.equal(worstOption(["code", "api", "cache"]), "cache");
  assert.equal(worstOption(["code", "model", "api"]), "model");
});

test("funnel, confirmation auto-pause, missed runs", () => {
  const f = buildFunnel(
    [{ tier: 1, status: "saved" }, { tier: 1, status: "applied" }, { tier: 2, status: "shortlisted" }],
    [{ tier: 1, status: "submitted", confirmed: true, reason: null, option: "code" }, { tier: 2, status: "handoff", confirmed: false, reason: "sign_in_wall", option: "parked" }],
  );
  assert.deepEqual(f[0], { tier: 1, saved: 2, queued: 1, attempted: 1, submitted: 1, confirmed: 1, reasons: {}, options: { code: 1 } });
  assert.deepEqual(f[1].reasons, { sign_in_wall: 1 });
  assert.equal(confirmationPause({ aged_submitted: 9, aged_confirmed: 0 }), null, "too few to judge");
  assert.match(confirmationPause({ aged_submitted: 20, aged_confirmed: 2 })!, /only 2 of 20/);
  assert.equal(confirmationPause({ aged_submitted: 20, aged_confirmed: 10 }), null);
  const runs = [{ ymd: "2026-12-11", hour: 9, minute: 50 }, { ymd: "2026-12-11", hour: 20, minute: 14 }];
  assert.deepEqual(missedSlots({ ymd: "2026-12-11", hour: 10 }, runs), []);
  assert.deepEqual(missedSlots({ ymd: "2026-12-11", hour: 15 }, runs), [15]);
  assert.deepEqual(missedSlots({ ymd: "2026-12-11", hour: 21 }, runs), [15]);
  assert.deepEqual(missedSlots({ ymd: "2026-12-12", hour: 11 }, runs), [11]);
});

test("Greenhouse questions API to fill questions", () => {
  const job = {
    questions: [
      { label: "First Name", required: true, fields: [{ name: "first_name", type: "input_text", values: [] }] },
      { label: "Resume/CV", required: true, fields: [{ name: "resume", type: "input_file" }, { name: "resume_text", type: "textarea" }] },
      { label: "Will you require sponsorship?", required: true, fields: [{ name: "q1", type: "multi_value_single_select", values: [{ label: "Yes", value: 1 }, { label: "No", value: 0 }] }] },
      { label: "x", required: false, fields: [{ name: "h", type: "input_hidden" }] },
    ],
    compliance: [{ type: "eeoc", questions: [{ label: "Gender", required: false, fields: [{ type: "multi_value_single_select", values: [{ label: "Female" }, { label: "Male" }] }] }] }],
  };
  assert.deepEqual(parseGreenhouseQuestions(job), [
    { label: "First Name", type: "text", required: true },
    { label: "Resume/CV", type: "file", required: true },
    { label: "Will you require sponsorship?", type: "select", required: true, options: ["Yes", "No"] },
    { label: "Gender", type: "select", required: false, options: ["Female", "Male"] },
  ]);
  assert.equal(greenhouseJobId("https://job-boards.greenhouse.io/acme/jobs/4001"), "4001");
  assert.equal(greenhouseJobId("https://acme.com/careers?gh_jid=77"), "77");
});

test("runner secret: 32+ chars, distinct from the other secrets, constant-time compare", () => {
  const s = "r".repeat(40);
  assert.ok(runnerAuthorized(`Bearer ${s}`, { RUNNER_SECRET: s }));
  assert.ok(!runnerAuthorized(`Bearer ${s}x`, { RUNNER_SECRET: s }));
  assert.ok(!runnerAuthorized(`Bearer short`, { RUNNER_SECRET: "short" }));
  assert.ok(!runnerAuthorized(`Bearer ${s}`, { RUNNER_SECRET: s, JAMIE_SECRET: s }));
  assert.ok(!runnerAuthorized(undefined, { RUNNER_SECRET: s }));
});

test("server model answer: validated, one retry with the problems, then gives up", async () => {
  const calls: string[] = [];
  const replies = ["I rebuilt 97% of the pipeline — fast.", "I build AI agents for customers."];
  const io = { post: async (_u: string, init: any) => { calls.push(JSON.parse(init.body).messages[0].content); return { status: 200, json: { content: [{ type: "text", text: replies.shift() }], usage: { input_tokens: 10, output_tokens: 5 } } }; } };
  const r: any = await writeAnswer({ question: "Tell us about a project", company: "Acme", role: "FDE", jd: JD, facts: ["Built agents"] }, new Set(), io, { ANTHROPIC_API_KEY: "k" } as any);
  assert.equal(r.answer, "I build AI agents for customers.");
  assert.equal(calls.length, 2);
  assert.match(calls[1], /aren't in Jamie's brain/);
  assert.deepEqual(r.tokens, { input: 20, output: 10 });
  const bad = { post: async () => ({ status: 200, json: { content: [{ type: "text", text: "Up 97%" }] } }) };
  assert.ok("error" in (await writeAnswer({ question: "q", company: "A", role: "R", jd: "", facts: [] }, new Set(), bad, { ANTHROPIC_API_KEY: "k" } as any)));
  assert.ok("error" in (await writeAnswer({ question: "q", company: "A", role: "R", jd: "", facts: [] }, new Set(), bad, {} as any)), "no key, no call");
});

test("runner helpers: form URLs and label mapping", () => {
  assert.equal(formUrl("lever", "https://jobs.lever.co/acme/abc"), "https://jobs.lever.co/acme/abc/apply");
  assert.equal(formUrl("ashby", "https://jobs.ashbyhq.com/acme/abc?x=1"), "https://jobs.ashbyhq.com/acme/abc/application");
  assert.equal(formUrl("greenhouse", "https://job-boards.greenhouse.io/acme/jobs/1"), "https://job-boards.greenhouse.io/acme/jobs/1");
  const scan = [
    { i: 0, label: "First Name", type: "text", required: true }, { i: 1, label: "Resume/CV", type: "file", required: true },
    { i: 2, label: "I agree to the privacy policy", type: "checkbox", required: true }, { i: 3, label: "Location", type: "combobox" },
    { i: 4, label: "Mystery", type: "text", required: true },
  ];
  const filled = [{ label: "First Name", value: "Vishwa", source: "standard:first_name" }, { label: "Resume/CV", value: "upload", source: "resume" },
    { label: "I agree to the privacy policy", value: "Yes", source: "standard:privacy_ack" }, { label: "Location", value: "Seattle, WA", source: "standard:location" }];
  assert.deepEqual(valuesFor(scan, filled), { vals: { 0: "Vishwa", 2: true }, combos: [{ i: 3, value: "Seattle, WA" }], files: [1], unmatched: ["Mystery"] });
  for (const ats of ["greenhouse", "lever", "ashby"]) assert.ok(ATS_PLAYBOOK[ats].submit, `${ats} submit selector`);
});

test("application mailboxes: application inbox first, then the sending inbox, no duplicates", async () => {
  const { applyMailboxes } = await import("../src/entrepreneur.ts");
  assert.deepEqual(applyMailboxes({ GMAIL_REFRESH_TOKEN: "send", GMAIL_SENDER: "a@x", GMAIL_APPLY_REFRESH_TOKEN: "apply", JAMIE_APPLY_EMAIL: "b@x" } as any).map((m) => m.name), ["b@x", "a@x"]);
  assert.deepEqual(applyMailboxes({ GMAIL_REFRESH_TOKEN: "send", GMAIL_SENDER: "a@x" } as any).map((m) => m.refresh), ["send"]);
  assert.deepEqual(applyMailboxes({} as any), []);
});

test("runner: the real Resume field wins over Ashby's Autofill from resume input", () => {
  const scan = [
    { i: 0, label: "Autofill from resume", type: "file", required: false },
    { i: 1, label: "Name", type: "text", required: true },
    { i: 2, label: "Resume", type: "file", required: true },
  ];
  const r = valuesFor(scan, [{ label: "Name", value: "Vishwa Mehta", source: "standard" }]);
  assert.deepEqual(r.files, [2, 0]);
});

test("apply links: the real Apply URL picks the board; embedded Greenhouse maps to its own form", async () => {
  const { boardFromApplyUrl, cleanApplyUrl } = await import("../src/autoApply.ts");
  assert.deepEqual(boardFromApplyUrl("https://www.digitalocean.com/careers/position/apply?gh_jid=8351045&gh_src=312a"),
    { ats: "greenhouse", url: "https://boards.greenhouse.io/embed/job_app?token=8351045" });
  assert.deepEqual(boardFromApplyUrl("https://jobs.ashbyhq.com/novita-ai/5f6a/application?utm_source=g0ZV"),
    { ats: "ashby", url: "https://jobs.ashbyhq.com/novita-ai/5f6a/application" });
  assert.equal(boardFromApplyUrl("https://job-boards.greenhouse.io/spacex/jobs/8946160002?gh_jid=8946160002&gh_src=3c08")?.url,
    "https://job-boards.greenhouse.io/spacex/jobs/8946160002?gh_jid=8946160002");
  assert.equal(boardFromApplyUrl("https://pwc.wd3.myworkdayjobs.com/en-US/Global_Experienced_Careers/job/X")?.ats, "workday");
  assert.equal(boardFromApplyUrl("https://jobs.gusto.com/postings/trutec-gtm/applicants/new?utm_source=linkedin")?.ats, "gusto");
  assert.equal(tierFor("gusto"), 1);
  assert.equal(boardFromApplyUrl("https://hdjs.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/Careers/job/1057"), null);
  assert.equal(boardFromApplyUrl("https://www.google.com/about/careers/applications/jobs/results/1"), null);
  assert.equal(boardFromApplyUrl("http://insecure.example/x"), null);
  assert.equal(cleanApplyUrl("https://x.com/a?utm_source=l&gclid=1&id=7"), "https://x.com/a?id=7");
});

test("runner: comboboxes pick the closest option, not only an exact one", async () => {
  const { bestOption } = await import("../runner/jamie-runner.mjs");
  assert.equal(bestOption(["Canada +1", "United States +1", "United Kingdom +44"], "United States"), "United States +1");
  assert.equal(bestOption(["Seattle, Washington, United States", "Seattle Heights, WA"], "Seattle, WA"), "Seattle, Washington, United States");
  assert.equal(bestOption(["Yes", "No"], "Yes"), "Yes");
  assert.equal(bestOption(["Portland, OR"], "Seattle, WA"), null);
});

test("standard answers: country/location rules no longer swallow authorization, relocation or distance questions", async () => {
  const { resolveStandard, STANDARD } = await import("../src/adminRules.ts");
  const all = new Set(STANDARD.flatMap((s: any) => s.facts));
  const ans = (label: string, options?: string[]) => resolveStandard({ label, options }, {} as any, all) as any;
  assert.equal(ans("Are you authorized to work in the country for which you applied?", ["Yes", "No"]).source, "standard:authorized");
  assert.equal(ans("Are you authorized to work in the country for which you applied?", ["Yes", "No"]).value, "Yes");
  assert.equal(ans("Country", ["Canada", "United States"]).value, "United States");
  assert.notEqual(ans("Are you willing to relocate to one of these locations?", ["Yes", "No"])?.source, "standard:location");
  assert.notEqual(ans("Do you live within 120 miles of one of our office locations?", ["Yes", "No"])?.source, "standard:location");
  assert.equal(ans("Current location").value, "Seattle, WA");
  assert.equal(ans("Are you legally authorized to work in Mexico?", ["Yes", "No"]), null);
});
