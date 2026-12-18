// Postman cron rules as plain functions (no database, no network), so they can be unit tested:
// the Pacific send window, the one headroom function, cron mode, spacing, standing-authorization checks,
// the personalization line validator, LinkedIn intake parsing and Apollo candidate ranking.
// src/postmanCron.ts, src/postmanDiscovery.ts and src/intake.ts do the I/O around these.
import { z } from "zod";
import { classify, isUS, type PersonIn } from "./postman.js";

// ---------- Time: one definition of "today" and of the send window ----------

export const TZ = "America/Los_Angeles";

/** Local wall-clock parts in America/Los_Angeles. DST is handled by the platform's tz database. */
export function pacificParts(d: Date): { ymd: string; hour: number; minute: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d).map((p) => [p.type, p.value])
  );
  return { ymd: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** Sending is allowed from startHour:00 (inclusive) to endHour:00 (exclusive), Pacific local time. */
export function sendWindow(d: Date, startHour = 10, endHour = 20) {
  const p = pacificParts(d);
  const local = `${p.ymd} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} ${TZ}`;
  if (p.hour < startHour) return { open: false, after_end: false, local, reason: `before ${startHour}:00 Pacific` };
  if (p.hour >= endHour) return { open: false, after_end: true, local, reason: `after ${endHour}:00 Pacific` };
  return { open: true, after_end: false, local, reason: "inside the send window" };
}

/**
 * Every daily limit counts sends over the same window: the rolling 24 hours before now (SQL: sent_at > now() - interval '24 hours').
 * Gmail's own sending limit is rolling, and the rolling count is never smaller than the Pacific-calendar-day count that
 * guardrailStatus uses for daily_send_limit, so this is always at least as strict as every other check.
 */
export const HEADROOM_WINDOW = "rolling 24 hours (sent_at > now() - interval '24 hours'), dispatching rows count as used";

export type LimitName = "daily_send_limit" | "postman_gmail_daily_ceiling" | "postman_cron_daily_cap" | "standing_auth_daily_cap";
export type LimitInput = { name: LimitName; limit: number; used: number; counts: string };

/** The one headroom function: the smallest remaining room across every limit that applies. */
export function computeHeadroom(limits: LimitInput[]) {
  const rows = limits.map((l) => ({ ...l, left: Math.max(0, Math.floor(l.limit) - Math.floor(l.used)) }));
  const binding = rows.reduce((a, b) => (b.left < a.left ? b : a), rows[0]);
  return { headroom: binding ? binding.left : 0, binding: binding?.name ?? null, limits: rows, window: HEADROOM_WINDOW };
}

/** Order in which the cron decides whether anything may be sent. The first rule that says no wins. */
export const LIMIT_PRECEDENCE = [
  "1. POSTMAN_CRON_MODE (env): disabled sends nothing and does nothing; dry-run reads only; send is required to send.",
  "2. postman_cron_enabled (setting, read every tick): false means the tick does nothing (dry-run still reports).",
  "3. Lease lock postman_cron_lock: one tick at a time.",
  "4. Reconcile: any unresolved 'dispatching' row blocks every Postman send until it is resolved.",
  "5. bounceStreakStop (last 3 sends anywhere bounced): stops all sending and suspends the standing authorization.",
  "6. templateDrift (bank template no longer matches code): no cron sends.",
  "7. Pacific send window (postman_cron_window_start_hour to postman_cron_window_end_hour).",
  "8. Headroom = min(daily_send_limit - all sends, postman_gmail_daily_ceiling - all sends, postman_cron_daily_cap - Postman sends, standing grant daily_cap - that grant's sends), all over the rolling 24 hours. Zero means defer.",
  "9. Standing authorization validity (for standing campaigns only): not revoked, suspended or expired; template hash and GMAIL_SENDER unchanged.",
  "10. postman_cron_companies_per_day: distinct companies receiving cron sends per Pacific day.",
  "11. postman_cron_people_per_campaign and the grant's per_company_cap: sends per campaign.",
  "12. Per-person guardrails (guardrailStatus): daily_limit, paused and company_bounce_cap defer; no_email, no_mx, dead_end, no_contact and already-contacted skip.",
  "13. Canary wave, per-campaign postman_min_gap_seconds, then global spacing POSTMAN_SEND_DELAY_MS + jitter.",
];

// ---------- Config ----------

export type CronMode = "disabled" | "dry-run" | "send";
export function cronMode(v: string | undefined): CronMode {
  const m = String(v ?? "").trim().toLowerCase();
  return m === "send" || m === "dry-run" ? m : "disabled";
}

function envIntOf(env: Record<string, string | undefined>, name: string, dflt: number, min: number, max: number) {
  const raw = String(env[name] ?? "").trim();
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : dflt;
}

/** Hard ceiling on one send (token refresh 15s + Gmail send 20s + resume render + logging, rounded up). */
export const MAX_SEND_MS = 60_000;
/** Vercel maxDuration for api/postman.ts. 300s is the Hobby maximum (and the Pro default). */
export const MAX_DURATION_S = 300;
/** Lease TTL: longer than the longest possible invocation, so an expired lease always means a dead tick. */
export const LEASE_TTL_S = MAX_DURATION_S + 60;

export function cronConfig(env: Record<string, string | undefined> = process.env) {
  return {
    mode: cronMode(env.POSTMAN_CRON_MODE),
    // The budget plus one worst-case send plus wrap-up stays under maxDuration.
    // A send only starts when MAX_SEND_MS is left in the budget, so the last one ends inside it; 60s of
    // maxDuration stay free for wrap-up (run log, digest, lease release).
    budgetMs: envIntOf(env, "POSTMAN_TIME_BUDGET_MS", 210_000, MAX_SEND_MS + 30_000, (MAX_DURATION_S - 60) * 1000),
    delayMs: envIntOf(env, "POSTMAN_SEND_DELAY_MS", 8_000, 0, 120_000),
    jitterMs: envIntOf(env, "POSTMAN_SEND_JITTER_MS", 4_000, 0, 60_000),
    sender: String(env.GMAIL_SENDER ?? "").trim().toLowerCase().replace(/^mailto:/, ""),
    openaiKey: !!env.OPENAI_API_KEY,
    openaiModel: String(env.OPENAI_MODEL ?? "").trim() || "gpt-4o-mini",
  };
}

/** Pause before the next send: the base delay plus uniform jitter. rand is injectable for tests. */
export function spacingMs(delayMs: number, jitterMs: number, rand: () => number = Math.random) {
  return Math.max(0, Math.round(delayMs + jitterMs * rand()));
}

// ---------- Standing authorization ----------

export const MAX_GRANT_DAYS = 30;

export type Grant = {
  id: number; template_hash: string; allowed_resume_variants: string[]; daily_cap: number; per_company_cap: number;
  starts_at: Date | string; expires_at: Date | string; revoked: boolean; bound_sender: string; suspended_reason: string | null;
};

/** Why a grant may not be used right now, or null when it is valid. */
export function grantProblem(g: Grant | null, now: Date, current: { templateHash: string; sender: string }): string | null {
  if (!g) return "no standing authorization";
  if (g.revoked) return `standing auth #${g.id} is revoked`;
  if (g.suspended_reason) return `standing auth #${g.id} is suspended: ${g.suspended_reason}`;
  const start = new Date(g.starts_at).getTime();
  const end = new Date(g.expires_at).getTime();
  if (end - start > MAX_GRANT_DAYS * 86_400_000) return `standing auth #${g.id} is longer than ${MAX_GRANT_DAYS} days`;
  if (now.getTime() < start) return `standing auth #${g.id} has not started`;
  if (now.getTime() >= end) return `standing auth #${g.id} expired ${new Date(end).toISOString()}`;
  if (g.template_hash !== current.templateHash) return `standing auth #${g.id} was granted for a different email template`;
  if (normEmail(g.bound_sender) !== normEmail(current.sender) || !current.sender) return `standing auth #${g.id} is bound to a different mailbox than GMAIL_SENDER`;
  return null;
}

export const normEmail = (s: string) => String(s ?? "").trim().toLowerCase().replace(/^mailto:/, "");

/** Machine-checkable campaign eligibility for unattended approval. Bound to the LinkedIn intake jobs row. */
export function campaignGrantProblem(
  g: Grant,
  c: { job_id: number | null; job_source: string | null; resume_variant: string; status: string },
  people: { email_source: string | null }[],
  allowPublic: boolean,
): string | null {
  if (!c.job_id || c.job_source !== "linkedin_saved") return "campaign is not bound to a LinkedIn saved job";
  if (!["review"].includes(c.status)) return `campaign is ${c.status}`;
  if (!g.allowed_resume_variants.includes(c.resume_variant)) return `resume variant ${c.resume_variant} is not covered by the grant`;
  if (!people.length) return "no people to approve";
  if (people.length > g.per_company_cap) return `${people.length} people is over the grant's per_company_cap ${g.per_company_cap}`;
  const bad = people.filter((p) => !allowedSource(p.email_source, allowPublic));
  if (bad.length) return `${bad.length} address(es) are not Apollo-verified`;
  return null;
}

/** Verified-only: the cron may send to 'apollo' addresses; 'public' only when postman_allow_public is true; never 'guessed'. */
export function allowedSource(source: string | null | undefined, allowPublic: boolean): boolean {
  return source === "apollo" || (allowPublic && source === "public");
}

// ---------- Personalization: one short line grounded in the posting ----------

/** Code owns the sentence; the model (or the deterministic extractor) only fills the topic phrase. */
export const personalSentence = (phrase: string) => `The focus on ${phrase} in this role stood out to me.`;
export const PHRASE_MAX = 70;

/** Topics recognized in posting text without a model. Each phrase is only used when its pattern is in the posting. */
const TOPICS: [RegExp, string][] = [
  [/\bforward[- ]deployed\b/i, "forward deployed engineering"],
  [/\bai agents?\b|\bagentic\b/i, "AI agents"],
  [/\bretrieval[- ]augmented\b|\brag\b/i, "retrieval-augmented generation"],
  [/\bllm (?:applications?|apps?|products?)\b/i, "LLM applications"],
  [/\bgo[- ]to[- ]market engineering\b|\bgtm engineer/i, "go-to-market engineering"],
  [/\bworkflow automation\b/i, "workflow automation"],
  [/\bcustomer[- ]facing\b/i, "customer-facing AI work"],
  [/\bsolutions? engineering\b/i, "solutions engineering"],
  [/\bapplied ai\b/i, "applied AI"],
  [/\bevals?\b|\bevaluation (?:frameworks?|pipelines?)\b/i, "model evaluation"],
];

/** Deterministic extraction: the first known topic present in the posting, or null. */
export function deterministicPhrase(posting: string | null | undefined): string | null {
  const t = String(posting ?? "");
  if (t.trim().length < 40) return null;
  for (const [re, phrase] of TOPICS) if (re.test(t)) return phrase;
  return null;
}

export const APPLIED_CLAIM = /\b(i|i've|i have|i just|i recently)\s+(?:just\s+|recently\s+)?applied\b|\bmy application\b|\bapplied for\b|\bsubmitted my\b/i;
const FIRST_PERSON = /\b(i|i'm|i've|me|my|mine|myself|we|our|us)\b/i;
const OWNER_CLAIM = /\b(vishwa|years? of experience|experience with|expert|built|i build|my work)\b/i;
const STOP = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "your", "their", "role", "team", "work", "using"]);

/** Validator modeled on checkWhyLine: cleans the phrase, then rejects anything not grounded in the posting. */
export function checkPersonalPhrase(raw: string, posting: string): { phrase: string; ok: boolean; problems: string[] } {
  let phrase = String(raw ?? "").trim().replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "").trim();
  phrase = phrase.replace(/^the focus on\s+/i, "").replace(/\s+in this role.*$/i, "").replace(/[.!]+$/, "").trim();
  const problems: string[] = [];
  if (!phrase) problems.push("empty");
  if (/[\r\n]/.test(String(raw ?? "").trim())) problems.push("more than one line");
  if (phrase.length > PHRASE_MAX) problems.push(`longer than ${PHRASE_MAX} characters`);
  if (/[—–]/.test(phrase)) problems.push("em or en dash");
  if (/[\[\]{}<>]/.test(phrase)) problems.push("brackets or markup");
  if (/[.!?;:]/.test(phrase)) problems.push("more than one clause");
  if (FIRST_PERSON.test(phrase)) problems.push("speaks for the owner");
  if (OWNER_CLAIM.test(phrase) || APPLIED_CLAIM.test(phrase)) problems.push("makes a claim about the owner");
  const src = posting.toLowerCase();
  const srcNums = new Set(posting.match(/\d+(?:[.,]\d+)?/g) ?? []);
  const badNums = (phrase.match(/\d+(?:[.,]\d+)?/g) ?? []).filter((n) => !srcNums.has(n));
  if (badNums.length) problems.push(`numbers not in the posting: ${badNums.join(", ")}`);
  const words = (phrase.toLowerCase().match(/[a-z][a-z0-9+-]{2,}/g) ?? []).filter((w) => !STOP.has(w));
  const grounded = words.filter((w) => src.includes(w.replace(/s$/, "")));
  if (!words.length || grounded.length / words.length < 0.75) problems.push("not grounded in the posting text");
  return { phrase, ok: problems.length === 0, problems };
}

/** No email may say the owner applied unless a submitted application exists for this company and role. */
export function appliedClaimProblem(text: string, hasSubmittedApplication: boolean): string | null {
  return APPLIED_CLAIM.test(text) && !hasSubmittedApplication ? "email claims an application that does not exist" : null;
}

// ---------- LinkedIn intake ----------

export const intakeJob = z.object({
  job_id: z.union([z.string(), z.number()]).optional(),
  url: z.string().max(2000).optional(),
  title: z.string().min(1).max(300),
  company: z.string().min(1).max(300),
  location: z.string().max(300).optional().nullable(),
  company_url: z.string().max(2000).optional().nullable(),
  description: z.string().max(40_000).optional().nullable(),
  tab: z.string().max(40).optional().nullable(),
  // false = Administrator only (a saved job without Vishwa's "jamie" note). Default true: Administrator and Postman.
  postman: z.boolean().optional(),
  // Where LinkedIn's Apply button leads (the scraper follows "Apply on company website"), Dec 2026.
  apply_url: z.string().max(2000).optional().nullable(),
  apply_type: z.enum(["external", "easy_apply", "closed", "unknown"]).optional().nullable(),
});
export const intakeBody = z.object({ source: z.literal("linkedin_saved").optional(), jobs: z.array(intakeJob).min(1).max(500) });

/** The numeric LinkedIn job id from an id or any jobs URL shape (/jobs/view/123, /jobs/view/slug-123, currentJobId=123). */
export function linkedinJobId(id?: string | number | null, url?: string | null): string | null {
  const s = String(id ?? "").trim();
  if (/^\d{6,}$/.test(s)) return s;
  const u = String(url ?? "");
  return u.match(/linkedin\.com\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/)?.[1] ?? u.match(/[?&]currentJobId=(\d{6,})/)?.[1] ?? null;
}

export type IntakeRow = { external_id: string; url: string; company: string; role: string; location: string | null; company_url: string | null; description: string | null; postman: boolean; apply_url: string | null; apply_type: string | null };

/** Validate and normalize a sync payload. Rows from any tab other than Saved are refused. */
export function parseIntake(body: unknown): { rows: IntakeRow[]; rejected: { index: number; reason: string }[] } | { error: string } {
  const parsed = intakeBody.safeParse(body);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).slice(0, 5).join("; ") };
  const rows: IntakeRow[] = [];
  const rejected: { index: number; reason: string }[] = [];
  const seen = new Set<string>();
  parsed.data.jobs.forEach((j, index) => {
    if (j.tab && !/^saved$/i.test(j.tab.trim())) return rejected.push({ index, reason: `tab ${j.tab} is not Saved` });
    const id = linkedinJobId(j.job_id, j.url);
    if (!id) return rejected.push({ index, reason: "no LinkedIn job id" });
    if (seen.has(id)) return rejected.push({ index, reason: "duplicate in this payload" });
    seen.add(id);
    const clean = (s: string) => s.replace(/\s+/g, " ").trim();
    rows.push({
      external_id: id, url: `https://www.linkedin.com/jobs/view/${id}/`, company: clean(j.company), role: clean(j.title),
      location: j.location ? clean(j.location) : null, company_url: j.company_url ?? null, description: j.description?.trim() || null, postman: j.postman !== false,
      apply_url: j.apply_url && /^https:\/\//i.test(j.apply_url) ? j.apply_url : null, apply_type: j.apply_type ?? null,
    });
  });
  return { rows, rejected };
}

// ---------- Apollo ----------

export const companyKey = (s: string) => s.toLowerCase().replace(/[,.]/g, " ").replace(/\b(inc|llc|ltd|corp|corporation|co|company|technologies|labs?)\b/g, " ").replace(/\s+/g, " ").trim();

/** Best organization for a company name from Apollo organization search results: exact normalized name, else none. */
export function pickOrg(orgs: any[], company: string): { id: string; name: string; domain: string | null; employees: number | null } | null {
  const want = companyKey(company);
  // Apollo's company search returns two buckets. 'organizations' rows carry the organization id in id and the domain in
  // primary_domain. 'accounts' rows (companies already saved in Apollo) carry an ACCOUNT id in id: the organization id is
  // organization_id and the domain is domain. People search by an account id matches nobody (Hex, Handshake, Dec 17).
  const orgIdOf = (o: any) => (o?.organization_id ? String(o.organization_id) : o && !("organization_id" in o) && o.id ? String(o.id) : null);
  const domainOf = (o: any) => String(o.primary_domain ?? o.domain ?? o.website_url ?? "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
  // Several Apollo orgs can share a name (Intelligems .io vs .eu, many "Handshake"s). Take the strongest exact match:
  // one with a domain, then the most employees, then a non-country TLD, instead of whichever Apollo listed first.
  const rank = (o: any) => {
    const d = domainOf(o);
    const n = Number(o.estimated_num_employees);
    return [d ? 1 : 0, Number.isFinite(n) && n > 0 ? n : 0, /\.(com|io|ai|co|org|net|us|dev|app|tech)$/.test(d) ? 1 : 0];
  };
  const exact = (orgs ?? []).filter((o) => orgIdOf(o) && companyKey(String(o.name ?? "")) === want);
  const hit = exact
    .map((o, i) => ({ o, i, r: rank(o) }))
    .sort((a, b) => b.r[0] - a.r[0] || b.r[1] - a.r[1] || b.r[2] - a.r[2] || a.i - b.i)[0]?.o;
  if (!hit) return null;
  const domain = domainOf(hit) || null;
  const n = Number(hit.estimated_num_employees);
  return { id: orgIdOf(hit)!, name: String(hit.name), domain, employees: Number.isFinite(n) && n > 0 ? Math.floor(n) : null };
}

/** True when an email's domain is the campaign's domain or a subdomain of it. */
export function emailAtDomain(email: string, domain: string | null): boolean {
  const d = String(domain ?? "").toLowerCase().replace(/^www\./, "");
  const e = String(email ?? "").toLowerCase().split("@")[1] ?? "";
  return !!d && !!e && (e === d || e.endsWith(`.${d}`));
}

/** Apollo person (search or match response) to our shape. Field names are defensive: see the PR's unverified list. */
export function apolloPersonShape(p: any): { id: string; name: string; title: string; location: string } | null {
  // Saved contacts in people search carry a contact id in id and the Apollo person id in person_id; people/match needs the latter.
  const id = p?.person_id ?? p?.id;
  if (!id) return null;
  const name = String(p.name ?? [p.first_name, p.last_name ?? p.last_name_obfuscated].filter(Boolean).join(" ")).trim();
  const location = [p.city, p.state, p.country].filter(Boolean).join(", ") || String(p.present_raw_address ?? p.location ?? "");
  return { id: String(id), name, title: String(p.title ?? p.headline ?? "").trim(), location };
}

export type Candidate = { apollo_person_id: string; title: string; location: string; bucket: string; score: number; cta: "chat" | "refer"; why: string };

/** Rank search results with classify(): about 40% recruiters, then hiring and team people; 'other' and non-US are dropped. */
export function rankCandidates(people: { id: string; title: string; location: string; hasCountry: boolean }[], role: string, jobLocation: string | null, target: number, recruiterShare = 0.4): Candidate[] {
  const scored = people
    .filter((p) => p.title && (!p.hasCountry || isUS(p.location)))
    .map((p) => {
      const k = classify({ name: "x y", title: p.title, location: p.location } as PersonIn, role, jobLocation);
      return { apollo_person_id: p.id, title: p.title, location: p.location, bucket: k.bucket, score: k.score, cta: k.cta, why: k.why };
    })
    .filter((c) => c.bucket !== "other")
    .sort((a, b) => b.score - a.score);
  const wantRec = Math.round(target * recruiterShare);
  const rec = scored.filter((c) => c.bucket === "recruiter");
  const rel = scored.filter((c) => c.bucket !== "recruiter");
  const out: Candidate[] = [...rec.slice(0, wantRec), ...rel.slice(0, target - wantRec)];
  for (const c of [...rel, ...rec]) if (!out.includes(c)) out.push(c);
  return out.sort((a, b) => b.score - a.score);
}

// ---------- Relevance screen (Haiku, before any Apollo credit) ----------

export type ScreenVerdict = { score: number; why: string };

/** Parse the model's {"r":[[index, score, "reason"], ...]} answer. Refuses answers that skip too many candidates. */
export function parseScreen(text: string, count: number, minCoverage = 0.9): Map<number, ScreenVerdict> | { error: string } {
  const m = String(text ?? "").match(/\{[\s\S]*\}/);
  if (!m) return { error: "no JSON object in answer" };
  let j: any;
  try { j = JSON.parse(m[0]); } catch { return { error: "answer is not valid JSON" }; }
  if (!Array.isArray(j?.r)) return { error: "answer has no r array" };
  const out = new Map<number, ScreenVerdict>();
  for (const row of j.r) {
    if (!Array.isArray(row)) continue;
    const [i, score, why] = row;
    if (!Number.isInteger(i) || i < 0 || i >= count || out.has(i)) continue;
    const n = Number(score);
    if (!Number.isFinite(n)) continue;
    out.set(i, { score: Math.max(0, Math.min(100, Math.round(n))), why: String(why ?? "").replace(/\s+/g, " ").trim().slice(0, 120) });
  }
  if (count > 0 && out.size < Math.ceil(count * minCoverage)) return { error: `answer scored ${out.size} of ${count} candidates` };
  return out;
}

/** Split ranked candidates by the screen: kept ones re-ordered by model score (rule score breaks ties), the rest dropped.
 *  A candidate the model did not score is dropped too, so no credit is spent on it. */
export function applyScreen(ranked: Candidate[], verdicts: Map<number, ScreenVerdict>, minScore: number) {
  const kept: Candidate[] = [];
  const dropped: (Candidate & { screen_why: string })[] = [];
  ranked.forEach((c, i) => {
    const v = verdicts.get(i);
    if (v && v.score >= minScore) kept.push({ ...c, score: v.score, why: `${c.why}; Haiku ${v.score}: ${v.why}` });
    else dropped.push({ ...c, screen_why: v ? `Haiku ${v.score}: ${v.why}` : "Haiku did not score this person" });
  });
  const rule = new Map(ranked.map((c) => [c.apollo_person_id, c.score]));
  kept.sort((a, b) => b.score - a.score || (rule.get(b.apollo_person_id) ?? 0) - (rule.get(a.apollo_person_id) ?? 0));
  return { kept, dropped };
}

/** Titles common at startups that a role-specific list misses. */
export const STARTUP_TITLES = ["Software Engineer", "Machine Learning Engineer", "AI Engineer", "Member of Technical Staff", "Founding Engineer", "Head of Talent", "People Operations"];

/** Titles to send to Apollo people search: the role's families plus recruiters, leaders and common startup titles, de-duplicated, capped. */
export function apolloTitles(titles: { team: string[]; recruiters: string[]; leaders: string[] }, max = 32): string[] {
  return [...new Set([...titles.team, ...titles.recruiters, ...titles.leaders, ...STARTUP_TITLES])].slice(0, max);
}

/**
 * Small companies (Apollo headcount under the threshold) are searched without a title filter, so ranking sees every
 * US employee, and get a smaller cap so one startup is not flooded. Unknown headcount is treated as large.
 */
export function companySearchPlan(employees: number | null, s: { postman_small_company_employees: number; postman_small_company_people: number; postman_cron_people_per_campaign: number }) {
  const small = employees !== null && employees < s.postman_small_company_employees;
  return { small, filterTitles: !small, target: small ? Math.min(s.postman_small_company_people, s.postman_cron_people_per_campaign) : s.postman_cron_people_per_campaign };
}

