#!/usr/bin/env node
// Jamie local runner: applies to tier 1 jobs (Greenhouse, Lever, Ashby) with Playwright and no model.
// launchd starts it at 09:50, 13:50 and 19:50 Pacific (runner/launchd/com.jamie.runner.plist).
// It only calls Jamie's server tools (start_run, queue, prepare, fill, done, finish_run) through /api/runner and
// the browser kit from src/kit.ts. Anything unexpected stops that one job: it is parked for Vishwa (tab left open,
// link emailed) or passed to Claude's fallback list. It never guesses and never solves a CAPTCHA.
//
//   node runner/jamie-runner.mjs            # live
//   node runner/jamie-runner.mjs --dry-run  # fills every form, never clicks Submit
//
// Config: runner/.env (never committed; see runner/.env.example).
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// ---------- config ----------

export function loadEnv(path) {
  const out = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !line.trim().startsWith("#")) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const fileEnv = loadEnv(join(here, ".env"));
const env = { ...fileEnv, ...process.env };
const ARGS = new Set(process.argv.slice(2));
export const CFG = {
  url: (env.JAMIE_URL ?? "https://jamie-mcp.vercel.app").replace(/\/$/, ""),
  secret: env.RUNNER_SECRET ?? "",
  profile: env.RUNNER_PROFILE_DIR ?? join(homedir(), "Library", "Application Support", "jamie-runner", "chrome-profile"),
  channel: env.RUNNER_CHROME_CHANNEL ?? "chrome",
  headless: env.RUNNER_HEADLESS === "1",
  dry: ARGS.has("--dry-run") || env.RUNNER_DRY_RUN === "1",
  maxJobs: Number(env.RUNNER_MAX_JOBS ?? 15),
  tier2: env.RUNNER_TIER2 === "1",
  spacingMin: Number(env.RUNNER_SPACING_MIN_S ?? 45),
  spacingMax: Number(env.RUNNER_SPACING_MAX_S ?? 120),
  holdParkedMin: Number(env.RUNNER_HOLD_PARKED_MIN ?? 200),
};

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- server ----------

export function makeApi(cfg = CFG, fetchImpl = fetch) {
  async function api(body) {
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) { // retry once on network or 5xx
      try {
        const r = await fetchImpl(`${cfg.url}/api/runner`, {
          method: "POST", headers: { authorization: `Bearer ${cfg.secret}`, "content-type": "application/json" }, body: JSON.stringify(body),
        });
        const json = await r.json().catch(() => ({}));
        if (r.status >= 500) { lastErr = new Error(`server ${r.status}`); await sleep(3000); continue; }
        if (r.status === 401) throw Object.assign(new Error("RUNNER_SECRET rejected"), { fatal: true });
        return json;
      } catch (e) { if (e.fatal) throw e; lastErr = e; await sleep(3000); }
    }
    throw lastErr;
  }
  const tool = (name, args) => api({ op: "tool", name, args });
  return { api, tool };
}

// ---------- page helpers ----------

/** A visible challenge (not the invisible reCAPTCHA many forms carry). */
export async function botCheck(page) {
  const frames = page.locator('iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/enterprise/bframe"], iframe[src*="hcaptcha.com"], iframe[src*="challenges.cloudflare.com"]');
  const n = await frames.count();
  for (let i = 0; i < n; i++) {
    // Many forms (every Ashby page) preload reCAPTCHA's challenge frame with visibility:hidden. Only a challenge
    // that is actually shown, on screen, counts; a size check alone parked every Ashby job as "captcha".
    const f = frames.nth(i);
    if (!(await f.isVisible().catch(() => false))) continue;
    const box = await f.boundingBox().catch(() => null);
    if (!box || box.width <= 60 || box.height <= 60 || box.x + box.width <= 0 || box.y + box.height <= 0) continue;
    const shown = await f.evaluate((el) => { for (let p = el; p; p = p.parentElement) { const cs = getComputedStyle(p); if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) return false; } return true; }).catch(() => false);
    if (shown) return true;
  }
  const text = (await page.locator("body").innerText().catch(() => "")).slice(0, 5000);
  return /verify (that )?you are (a )?human|are you a robot|press and hold|unusual traffic/i.test(text);
}

export function formUrl(ats, url) {
  const u = url.replace(/[?#].*$/, "").replace(/\/$/, "");
  if (ats === "lever" && !/\/apply$/.test(u)) return `${u}/apply`;
  if (ats === "ashby" && !/\/application$/.test(u)) return `${u}/application`;
  return url;
}

/** Map server answers onto scanned fields by label. Single checkboxes take a boolean. */
export function valuesFor(scan, filled) {
  const byLabel = new Map(filled.map((f) => [f.label.replace(/\s+/g, " ").trim(), f]));
  const vals = {}, combos = [], files = [], unmatched = [];
  for (const f of scan) {
    const hit = byLabel.get(f.label.replace(/\s+/g, " ").trim());
    if (f.type === "file") { if (hit?.source === "resume" || /resume|\bcv\b/i.test(f.label)) files.push(f.i); continue; }
    if (!hit) { if (f.required) unmatched.push(f.label || `field ${f.i}`); continue; }
    if (f.type === "combobox") { combos.push({ i: f.i, value: hit.value }); continue; }
    if (f.type === "checkbox" && !f.options) { vals[f.i] = /^(yes|true|i agree|agree|i acknowledge|acknowledge|accept)/i.test(hit.value); continue; }
    vals[f.i] = hit.value;
  }
  // Ashby (and Dayforce) put an "Autofill from resume" / "Import resume" input before the real Resume field.
  // Attach to the real one: inputs whose label says autofill, import or parse go last.
  const lab = new Map(scan.map((f) => [f.i, f.label ?? ""]));
  const autofill = (i) => /autofill|auto-fill|import|parse/i.test(lab.get(i));
  files.sort((a, b) => Number(autofill(a)) - Number(autofill(b)));
  return { vals, combos, files, unmatched };
}

async function ensureKit(page, kit) { await page.evaluate(kit); }
async function kitJson(page, expr) { return JSON.parse(await page.evaluate(expr)); }

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

/** Best option text for a wanted value: exact, then starts with, then contains (either way). Null if none. */
export function bestOption(options, value) {
  const want = norm(value);
  const first = norm(String(value).split(",")[0]);
  const list = options.map((o) => ({ o, n: norm(o) })).filter((x) => x.n);
  return (list.find((x) => x.n === want) ?? list.find((x) => x.n.startsWith(want)) ?? list.find((x) => want.length > 3 && x.n.includes(want))
    ?? list.find((x) => first.length > 3 && (x.n === first || x.n.startsWith(first + " "))) ?? list.find((x) => first.length > 3 && x.n.includes(first)))?.o ?? null;
}

// Comboboxes show options that rarely match our value exactly ("United States +1", "Seattle, Washington, United States").
// Type the value (then just its first part, "Seattle"), read the options shown, pick the closest.
async function pickCombobox(page, i, value) {
  const h = await page.evaluateHandle((k) => window.__jamie.f[k][0], i);
  const el = h.asElement();
  if (!el) return false;
  for (const typed of [...new Set([value, String(value).split(",")[0].trim()])]) {
    await el.click();
    await el.fill("");
    await el.pressSequentially(typed, { delay: 30 });
    const opts = page.getByRole("option");
    try { await opts.first().waitFor({ state: "visible", timeout: 4000 }); } catch { continue; }
    const texts = (await opts.allInnerTexts()).map((t) => t.trim());
    const pick = bestOption(texts, value);
    if (!pick) continue;
    await opts.nth(texts.indexOf(pick)).click();
    return true;
  }
  await el.fill("");
  return false;
}

async function downloadResume(resume) {
  const r = await fetch(resume.url);
  if (!r.ok) throw new Error(`resume download ${r.status}`);
  const dir = mkdtempSync(join(tmpdir(), "jamie-resume-"));
  const path = join(dir, resume.filename);
  writeFileSync(path, Buffer.from(await r.arrayBuffer()));
  return path;
}

// ---------- tier 2: sign-in and email codes (RUNNER_TIER2=1; off by default) ----------

async function signIn(page, prep, api) {
  if (!(await page.locator('input[type="password"]').count())) return { ok: true };
  const google = page.getByRole("button", { name: /sign in with google|continue with google/i }).first();
  if (await google.count()) {
    await google.click();
    await page.waitForLoadState("domcontentloaded").catch(() => {});
    await sleep(4000);
    if (new URL(page.url()).hostname === new URL(prep.apply_url).hostname && !(await page.locator('input[type="password"]').count())) return { ok: true, how: "google" };
    return { ok: false, reason_code: "sign_in_wall" };
  }
  const portal = new URL(page.url()).origin + "/";
  let cred = await api({ op: "credential", employer: prep.company, ats: prep.ats, portal_url: portal, page_url: page.url() });
  if (cred.refused) return { ok: false, reason_code: "sign_in_wall" };
  let creating = false;
  if (cred.none) {
    const create = page.getByRole("link", { name: /create (an )?account|sign up|register/i }).or(page.getByRole("button", { name: /create (an )?account|sign up|register/i })).first();
    if (!(await create.count())) return { ok: false, reason_code: "account_needed" };
    await create.click();
    await sleep(2000);
    cred = await api({ op: "credential", employer: prep.company, ats: prep.ats, portal_url: portal, page_url: page.url(), create: true });
    if (cred.refused) return { ok: false, reason_code: "account_needed" };
    creating = true;
  }
  const since = Date.now();
  await page.locator('input[type="email"], input[autocomplete="username"], input[name*="email" i]').first().fill(cred.username);
  const pw = page.locator('input[type="password"]');
  for (let k = 0; k < (await pw.count()); k++) await pw.nth(k).fill(cred.password);
  await page.locator('button[type="submit"]').first().click();
  await sleep(5000);
  if (await botCheck(page)) return { ok: false, reason_code: "captcha" };
  const codeBox = page.locator('input[autocomplete="one-time-code"], input[name*="code" i], input[id*="code" i]').first();
  if (await codeBox.count()) {
    if (/sms|text message|authenticator/i.test(await page.locator("body").innerText())) return { ok: false, reason_code: "sms_or_authenticator" };
    const domain = new URL(page.url()).hostname.split(".").slice(-2).join(".");
    let got = null;
    for (let round = 0; round < 2 && !got; round++) { // poll up to 90s, retry once
      for (let t = 0; t < 9 && !got; t++) { await sleep(10000); const r = await api({ op: "email_code", from_domain: domain, since_ms: since }); if (r.code || r.link) got = r; }
    }
    if (!got) return { ok: false, reason_code: "email_code_timeout" };
    if (got.link) await page.goto(got.link); else { await codeBox.fill(got.code); await page.locator('button[type="submit"]').first().click(); }
    await sleep(4000);
  }
  const stillOut = await page.locator('input[type="password"]').count();
  await api({ op: "credential_result", id: cred.id, ok: !stillOut });
  return stillOut ? { ok: false, reason_code: creating ? "account_needed" : "sign_in_wall" } : { ok: true, how: creating ? "created" : "password" };
}

// ---------- one job ----------

export async function applyOne(job, ctx, s) {
  const { tool, api } = s.api;
  const prep = await tool("jamie_admin_prepare", { company: job.company, role: job.role, url: job.url, scout_job_id: job.scout_job_id, run_id: s.run_id, worker_token: s.token, client: "runner", include_kit: true });
  if (prep.stop) return { stop: prep.reason };
  if (prep.skip) return { result: "skipped", why: prep.reason };
  const app = prep.application_id;
  const done = (outcome, extra = {}) => tool("jamie_admin_done", { application_id: app, worker_token: s.token, outcome, ...extra });
  const steps = [prep.questions_source ? "api" : "code"];
  if (prep.handoff) { await done("handoff", { reason: prep.handoff, reason_code: "account_needed", pass_to_claude: prep.tier === 2 }); return { result: "passed", why: prep.handoff }; }
  if (prep.precheck && (prep.precheck.unanswerable_required.length || prep.precheck.blocked.length)) {
    await done("handoff", { reason: `can't answer: ${[...prep.precheck.unanswerable_required, ...prep.precheck.blocked.map((b) => b.label)].join("; ").slice(0, 300)}`, reason_code: "unanswerable_question", park_url: prep.apply_url });
    return { result: "parked", why: "unanswerable_question (before opening a browser)" };
  }
  const page = await ctx.newPage();
  let keepOpen = false;
  const park = async (reason_code, reason, passToClaude = false) => {
    keepOpen = !passToClaude && !s.cfg.dry;
    await done("handoff", { reason, reason_code, park_url: page.url(), pass_to_claude: passToClaude, finish_option: passToClaude ? undefined : "parked" });
    return { result: passToClaude ? "passed" : "parked", why: reason_code };
  };
  try {
    try {
      const go = () => page.goto(formUrl(prep.ats, prep.apply_url), { waitUntil: "domcontentloaded", timeout: 30000 });
      try { await go(); } catch { await sleep(5000); await go(); }
    } catch (e) {
      await done("failed", { reason: `page load: ${String(e.message ?? e).slice(0, 120)}`, reason_code: "page_load_failed" });
      return { result: "failed", why: "page_load_failed" };
    }
    await sleep(2000);
    if (await botCheck(page)) return park("captcha", "bot check on the form page");
    if (prep.tier === 2) {
      const si = await signIn(page, prep, api);
      if (!si.ok) return park(si.reason_code, `tier 2: ${si.reason_code}`);
    }
    await ensureKit(page, prep.kit);
    const scan = await kitJson(page, "__jamie.scan()");
    if (!scan.length) return park("unknown_form", "no form fields found", true);
    const questions = scan.map((f) => ({ label: f.label, type: f.type, options: f.options, required: !!f.required, max_chars: f.max }));
    const fill = await tool("jamie_admin_fill", { application_id: app, worker_token: s.token, questions });
    if (fill.stop) return { stop: fill.reason };
    steps.push(fill.option);
    const { vals, combos, files, unmatched } = valuesFor(scan, fill.filled);
    if (files.length) {
      const path = await (s.download ?? downloadResume)(prep.resume);
      const h = (await page.evaluateHandle((k) => window.__jamie.f[k][0], files[0])).asElement();
      try { await h.setInputFiles(path); } catch { return park("upload_failed", "resume attach failed", true); }
    }
    const r = await kitJson(page, `__jamie.fill(${JSON.stringify(vals)})`);
    for (const c of combos) if (!(await pickCombobox(page, c.i, c.value))) return park("unknown_form", `combobox has no option "${c.value}"`, true);
    if (fill.needs_writing?.length || fill.blocked?.length || unmatched.length) {
      const what = [...(fill.unanswerable_required ?? []), ...(fill.blocked ?? []).map((b) => b.label), ...unmatched].join("; ").slice(0, 300);
      if (fill.unanswerable_required?.length || fill.blocked?.length) return park("unanswerable_question", `can't answer: ${what}`);
      if (unmatched.length) return park("unknown_form", `required fields the server didn't answer: ${what}`, true);
    }
    const check = await kitJson(page, "__jamie.run({}, null)");
    if (r.failed?.length || check.missing_required?.length || check.errors?.length) {
      return park("error_after_fill", `after fill: ${JSON.stringify({ failed: r.failed, missing: check.missing_required, errors: check.errors }).slice(0, 300)}`, true);
    }
    const option = steps.reduce((w, o) => (rank[o] > rank[w] ? o : w), "code");
    const answers = fill.filled.map((f) => ({ question: f.label, answer: f.value, source: f.source.startsWith("standard") ? f.source : f.source, ...(f.answer_id ? { answer_id: f.answer_id } : {}) }));
    if (s.cfg.dry) {
      await done("dry_run", { finish_option: option, reason: `dry run: ${Object.keys(vals).length + files.length + combos.length} fields filled, model calls ${fill.model_calls ?? 0}` });
      return { result: "dry_run", option, model_calls: fill.model_calls ?? 0, fields: Object.keys(vals).length + files.length + combos.length };
    }
    const submit = page.locator(prep.submit ?? 'button[type="submit"]').first();
    if (!(await submit.count())) return park("unknown_form", "no submit button matched the ATS notes", true);
    await tool("jamie_admin_checkpoint", { run_id: s.run_id, worker_token: s.token });
    await submit.click();
    for (let t = 0; t < 20; t++) {
      await sleep(1000);
      try { await ensureKit(page, prep.kit); } catch { continue; }
      const c = await kitJson(page, "__jamie.confirmed()").catch(() => null);
      if (c?.confirmed) {
        await done("submitted", { answers, confirmation: c.text || page.url(), finish_option: option });
        return { result: "submitted", option };
      }
    }
    if (await botCheck(page)) return park("captcha", "bot check after Submit; check whether it went through");
    const errs = await kitJson(page, "JSON.stringify(__jamie.errors())").catch(() => []);
    return park(errs.length ? "error_after_fill" : "other", errs.length ? `errors after Submit: ${errs.join("; ").slice(0, 200)}` : "no confirmation after Submit; check before resubmitting");
  } catch (e) {
    await done("failed", { reason: String(e.message ?? e).slice(0, 200), reason_code: "other" }).catch(() => {});
    return { result: "failed", why: String(e.message ?? e).slice(0, 120) };
  } finally {
    if (!keepOpen) await page.close().catch(() => {});
    else s.parked.push(page);
  }
}
const rank = { code: 1, api: 2, cache: 3, model: 4, claude: 5, parked: 6 };

// ---------- run ----------

export async function main(cfg = CFG, deps = {}) {
  if (!cfg.secret || cfg.secret.length < 32) throw new Error("RUNNER_SECRET missing in runner/.env");
  const api = deps.api ?? makeApi(cfg);
  // launchd can fire the moment the Mac wakes, before Wi-Fi is back ("fetch failed"). Wait up to ~3 minutes for the server.
  if (!deps.api) {
    for (let t = 0; ; t++) {
      try { await api.api({ op: "whoami" }); break; }
      catch (e) { if (e.fatal || t >= 11) throw e; log("server not reachable yet, retrying in 15s"); await sleep(15000); }
    }
  }
  const start = await api.tool("jamie_admin_start_run", { platform: "runner", trigger: cfg.dry ? "runner dry-run" : "runner launchd", dry_run: cfg.dry });
  if (start.stop) { log("stop:", start.reason); return { stopped: start.reason }; }
  const s = { api, cfg, run_id: start.run_id, token: start.worker_token, parked: [], download: deps.download };
  const queue = await api.tool("jamie_admin_queue", { limit: Math.max(cfg.maxJobs * 2, 10), for: "runner", max_tier: cfg.tier2 ? 2 : 1 });
  // One try per company + role per run (duplicate job rows made the runner open the same Brex posting three times).
  const seen = new Set();
  const jobs = (queue.queue ?? []).filter((j) => j.tier === 1 || (cfg.tier2 && j.tier === 2)).filter((j) => {
    const k = `${String(j.company).toLowerCase().trim()}|${String(j.role).toLowerCase().replace(/\s+/g, " ").trim()}`;
    if (seen.has(k)) return false; seen.add(k); return true;
  });
  log(`run ${s.run_id}: ${jobs.length} tier ${cfg.tier2 ? "1-2" : "1"} jobs queued${cfg.dry ? " (dry run)" : ""}`);
  const chromium = deps.chromium ?? (await import("playwright")).chromium;
  const ctx = deps.context ?? await chromium.launchPersistentContext(cfg.profile, { channel: cfg.channel || undefined, headless: cfg.headless, viewport: { width: 1280, height: 900 }, acceptDownloads: false });
  const results = [];
  let submitted = 0;
  try {
    for (const job of jobs) {
      if (submitted >= cfg.maxJobs) break;
      const r = await applyOne(job, ctx, s);
      results.push({ company: job.company, role: job.role, ...r });
      log(job.company, "|", job.role, "|", r.result ?? "stop", r.why ?? r.option ?? r.stop ?? "");
      if (r.stop) break;
      if (r.result === "submitted" || r.result === "dry_run") submitted++;
      if (!deps.noSpacing) await sleep(1000 * (cfg.spacingMin + Math.random() * Math.max(0, cfg.spacingMax - cfg.spacingMin)));
    }
  } finally {
    const fin = await api.tool("jamie_admin_finish_run", { run_id: s.run_id, worker_token: s.token }).catch((e) => ({ text: `finish failed: ${e.message}` }));
    log("\n" + (fin.text ?? JSON.stringify(fin)));
    if (s.parked.length && !deps.noHold) {
      log(`${s.parked.length} parked tab(s) left open for ${cfg.holdParkedMin} minutes`);
      const until = Date.now() + cfg.holdParkedMin * 60000;
      while (Date.now() < until && s.parked.some((p) => !p.isClosed())) await sleep(30000);
    }
    if (!deps.context) await ctx.close().catch(() => {});
  }
  return { run_id: s.run_id, results };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(() => process.exit(0)).catch((e) => { log("runner error:", e.message); process.exit(1); });
}
