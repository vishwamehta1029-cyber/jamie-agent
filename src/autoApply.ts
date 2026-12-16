// Auto-apply rules (Dec 2026, "code first, model last"). Pure functions only: no database, no network.
// Every step uses the first option that works:
//   1 code / SQL, 2 public API, 3 saved answer or cached form plan, 4 one server-side model call,
//   5 Claude in Chrome for that one job, 6 park it for Vishwa.
// Each application records which option finished it and, when it fell lower, a reason code.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { normRole, detectAts } from "./adminRules.js";

// ---------- Options and reasons ----------

export const FINISH_OPTIONS = ["code", "api", "cache", "model", "claude", "parked"] as const;
export type FinishOption = (typeof FINISH_OPTIONS)[number];
export const OPTION_RANK: Record<FinishOption, number> = { code: 1, api: 2, cache: 3, model: 4, claude: 5, parked: 6 };

/** The lowest (worst) option used across the steps of one application. */
export function worstOption(opts: (FinishOption | null | undefined)[]): FinishOption {
  let worst: FinishOption = "code";
  for (const o of opts) if (o && OPTION_RANK[o] > OPTION_RANK[worst]) worst = o;
  return worst;
}

export const REASONS = [
  "sign_in_wall", "account_needed", "captcha", "upload_failed", "page_load_failed", "unanswerable_question", "unknown_form",
  "email_code_timeout", "sms_or_authenticator", "error_after_fill", "duplicate", "cap_reached", "other",
] as const;
export type Reason = (typeof REASONS)[number];

/** Map a free-text handoff or failure reason (from Claude or the runner) to a reason code. */
export function reasonCode(text: string | null | undefined): Reason | null {
  const t = String(text ?? "").toLowerCase();
  if (!t.trim()) return null;
  if ((REASONS as readonly string[]).includes(t.trim())) return t.trim() as Reason;
  if (/captcha|recaptcha|hcaptcha|turnstile|bot check|are you (a )?human|cloudflare/.test(t)) return "captcha";
  if (/\bsms\b|text message|authenticator|totp|2fa app/.test(t)) return "sms_or_authenticator";
  if (/(email|verification) code.*(timed? ?out|never arrived|not found)|no code/.test(t)) return "email_code_timeout";
  if (/create (an )?account|account (required|needed)|register|sign[ -]?up/.test(t)) return "account_needed";
  if (/sign[ -]?in|log[ -]?in|password|signed out/.test(t)) return "sign_in_wall";
  if (/upload|attach|resume (file|didn'?t)/.test(t)) return "upload_failed";
  if (/page (load|did not load|didn'?t load)|timeout|timed out|net::|404|500|navigation/.test(t)) return "page_load_failed";
  if (/unanswer|can'?t answer|cannot answer|not in (the )?brain|no answer/.test(t)) return "unanswerable_question";
  if (/after fill|validation|form error|invalid/.test(t)) return "error_after_fill";
  if (/unknown (form|field)|unsupported field|combobox/.test(t)) return "unknown_form";
  if (/already (applied|submitted)|duplicate/.test(t)) return "duplicate";
  if (/cap reached|daily cap|run cap/.test(t)) return "cap_reached";
  return "other";
}

// ---------- Tiers and queue ----------

export type Tier = 1 | 2 | 3;
// gusto: jobs.gusto.com postings are a single no-account form (Dec 2026).
const TIER: Record<string, Tier> = { greenhouse: 1, lever: 1, ashby: 1, gusto: 1, workday: 2, icims: 2, taleo: 2 };
export const tierFor = (ats: string | null | undefined): Tier => TIER[String(ats ?? "")] ?? 3;

export type QueueItem = { id: number; tier: Tier; saved: boolean; fit: number | null };
/** Tier first (no-account boards first), then Vishwa's saved picks, then fit score, then oldest id. */
export function queueOrder<T extends QueueItem>(items: T[]): T[] {
  return [...items].sort((a, b) => a.tier - b.tier || Number(b.saved) - Number(a.saved) || (b.fit ?? -1) - (a.fit ?? -1) || a.id - b.id);
}

// ---------- The real apply link (Dec 2026) ----------

const TRACKING = /^(utm_[a-z_]+|gclid|dclid|fbclid|gad_source|gh_src|ss|src|source|trk|refid|trackingid)$/i;

/** Strip tracking parameters; https only. */
export function cleanApplyUrl(raw: string | null | undefined): string | null {
  try {
    const u = new URL(String(raw ?? ""));
    if (u.protocol !== "https:") return null;
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch { return null; }
}

/**
 * The employer's board from the URL LinkedIn's "Apply on company website" button leads to (the LinkedIn scraper
 * follows it). A careers page that embeds Greenhouse (…?gh_jid=123) maps to Greenhouse's own embed form.
 * Returns null for boards the runner can't do (custom careers sites, Oracle, Google), so the name probe still runs.
 */
export function boardFromApplyUrl(raw: string | null | undefined): { ats: string; url: string } | null {
  const url = cleanApplyUrl(raw);
  if (!url) return null;
  const u = new URL(url);
  const gh = u.searchParams.get("gh_jid");
  if (gh && /^\d+$/.test(gh) && !/greenhouse\.io$/.test(u.hostname)) return { ats: "greenhouse", url: `https://boards.greenhouse.io/embed/job_app?token=${gh}` };
  const ats = detectAts(url);
  return tierFor(ats) < 3 ? { ats, url } : null;
}

// ---------- Matching a LinkedIn job to the employer's own posting ----------

const words = (s: string) => new Set(normRole(s).split(" ").filter((w) => w.length > 1));

/** Best posting on the employer's board for a LinkedIn title. Exact normalized title wins; else 80%+ word overlap. */
export function matchPosting<T extends { title: string; location?: string | null }>(role: string, postings: T[], location?: string | null): T | null {
  const want = normRole(role);
  if (!want) return null;
  const exact = postings.filter((p) => normRole(p.title) === want);
  const city = (location ?? "").toLowerCase().split(/[,(]/)[0].trim();
  if (exact.length) return (city && exact.find((p) => (p.location ?? "").toLowerCase().includes(city))) || exact[0];
  const W = words(role);
  let best: { p: T; s: number } | null = null;
  for (const p of postings) {
    const P = words(p.title);
    if (!P.size || !W.size) continue;
    let n = 0; for (const w of W) if (P.has(w)) n++;
    const s = n / Math.max(W.size, P.size);
    if (s >= 0.8 && (!best || s > best.s)) best = { p, s };
  }
  return best?.p ?? null;
}

// ---------- Form plan cache ----------

export const normalizeLabel = (s: string) => s.toLowerCase().replace(/\(required\)|\*|[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

/** Cache key: ATS plus a hash of the sorted, normalized question labels. File and hidden fields are left out. */
export function formPlanKey(ats: string, labels: string[]): string {
  const norm = [...new Set(labels.map(normalizeLabel).filter(Boolean))].sort();
  return `${ats}:${createHash("sha256").update(norm.join("\n")).digest("hex").slice(0, 32)}`;
}

// ---------- Free-text answers without a model ----------

export type TemplateKind = "why_company" | "why_role" | "cover_note";
export function templateKind(label: string): TemplateKind | null {
  const l = label.toLowerCase();
  if (/cover (letter|note)|anything else|additional information|message to (the )?hiring/.test(l)) return "cover_note";
  if (/why (do you want to |are you interested in |would you like to )?(work (at|for|with)|join|us\b)|why (this )?company|interest(ed)? in (working (at|for) )?(us|our company)|what (excites|draws|attracts) you (to|about) (us|our|the company)/.test(l)) return "why_company";
  if (/why (this|the) (role|position|job)|why are you (interested|applying)|interest(ed)? in (this|the) (role|position)|what (excites|draws|attracts) you (to|about) (this|the) (role|position)/.test(l)) return "why_role";
  return null;
}

// Skills Vishwa has (from her resumes); a template only names ones the posting also asks for.
export const SKILL_TERMS: [string, RegExp][] = [
  ["AI agents", /\bagent(s|ic)?\b/i], ["LLM applications", /\bllms?\b|large language model/i], ["RAG", /\brag\b|retrieval/i],
  ["MCP", /\bmcp\b|model context protocol/i], ["Python", /\bpython\b/i], ["TypeScript", /\btypescript\b/i], ["SQL", /\bsql\b|postgres/i],
  ["API integrations", /\bapis?\b|integration/i], ["customer deployments", /\bdeploy(ment|ing)?s?\b|implementation|onboarding/i],
  ["workflow automation", /automat/i], ["go-to-market systems", /go-to-market|\bgtm\b/i], ["CRM data", /\bcrm\b|salesforce|hubspot/i],
  ["prompt and model evaluation", /\bevals?\b|evaluation/i], ["data pipelines", /pipeline|\betl\b/i], ["working directly with customers", /customer-facing|work(ing)? (directly )?with customers|stakeholder/i],
];

export function postingKeywords(jd: string, max = 3): string[] {
  return SKILL_TERMS.map(([name, re]) => ({ name, n: (jd.match(new RegExp(re.source, "gi")) || []).length }))
    .filter((x) => x.n > 0).sort((a, b) => b.n - a.n).slice(0, max).map((x) => x.name);
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/**
 * A code-written answer for the common free-text questions. Slots come from brain facts (her title and company)
 * and the posting's keywords. Returns null when the posting gives too little to say something specific;
 * then the server model (option 4) or Claude writes it.
 */
export function templateAnswer(label: string, s: { company: string; role: string; jd: string; title: string; employer: string; portfolio: string }, maxChars?: number): string | null {
  const kind = templateKind(label);
  if (!kind) return null;
  const kw = postingKeywords(s.jd);
  if (kw.length < 2) return null;
  const role = s.role.replace(/\s*\(.*?\)\s*/g, " ").trim();
  const day = `In my work as a ${s.title} at ${s.employer} I build ${list(kw)}`;
  const out = {
    why_company: `${s.company} is hiring for exactly the work I do. ${day}, and the ${role} role puts that work in front of your customers. I want to do it at ${s.company}.`,
    why_role: `The ${role} role centers on ${list(kw)}. ${day} every day, so I can contribute from the first week.`,
    cover_note: `I'm applying for the ${role} role at ${s.company}. ${day}, which matches what the posting asks for. My portfolio with demos is at ${s.portfolio}.`,
  }[kind];
  return maxChars && out.length > maxChars ? null : out;
}

// ---------- Email codes ----------

/** Extract a one-time code or a verification link from an email body. Returns only that, never the body. */
export function extractEmailCode(text: string, html = ""): { code: string } | { link: string } | null {
  const t = text.replace(/\s+/g, " ");
  const near = t.match(/(?:code|passcode|pin|otp)[^A-Za-z0-9]{0,40}?(?:is|:)?\s*([A-Z0-9]{4,8})\b/i)
    ?? t.match(/\b([0-9]{4,8})\b[^.]{0,40}(?:is your|verification|one-time|security) code/i);
  if (near && /\d/.test(near[1])) return { code: near[1] };
  const hrefs = [...html.matchAll(/href=["']([^"']+)["']/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
  const urls = [...hrefs, ...(t.match(/https:\/\/[^\s"'<>]+/g) ?? [])];
  const link = urls.find((u) => /^https:\/\//.test(u) && /verif|confirm|activat|validat|magic|signin|sign-in|login/i.test(u) && !/unsubscribe|privacy|help/i.test(u));
  return link ? { link } : null;
}

/** Gmail search for codes sent to the plus address from the portal's domain in the last 10 minutes. */
export function emailCodeQuery(toAddress: string, fromDomain: string, minutes = 10): string {
  const d = fromDomain.replace(/[^a-z0-9.-]/gi, "");
  return `to:${toAddress} from:${d} newer_than:${Math.max(1, Math.ceil(minutes / 60))}h`;
}

/** Plus address for portal accounts: vishwa@gmail.com + "jobs" -> vishwa+jobs@gmail.com. */
export function plusAddress(email: string, tag = "jobs"): string {
  const [user, domain] = email.split("@");
  return `${user.split("+")[0]}+${tag}@${domain}`;
}

// ---------- Confirmation emails ----------

export const CONFIRM_PHRASES = ["thank you for applying", "application received", "we received your application", "thanks for applying", "thank you for your application", "your application has been submitted", "we have received your application"];

export function confirmationQuery(company: string, days = 365): string {
  const name = company.replace(/["()]/g, " ").replace(/\s+/g, " ").trim();
  return `"${name}" (${CONFIRM_PHRASES.map((p) => `"${p}"`).join(" OR ")}) newer_than:${days}d -in:sent`;
}

/** Does one email confirm an application to this company? Subject or snippet must carry a phrase and the name. */
export function isConfirmation(m: { subject?: string; snippet?: string; from?: string }, company: string): boolean {
  const t = `${m.subject ?? ""} ${m.snippet ?? ""} ${m.from ?? ""}`.toLowerCase();
  const name = company.toLowerCase().replace(/\b(inc|llc|ltd|corp|co)\b\.?/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  return !!name && t.includes(name) && CONFIRM_PHRASES.some((p) => t.includes(p));
}

// ---------- Portal credentials ----------

const hostOf = (u: string) => { try { const x = new URL(u); return x.protocol === "https:" ? x.hostname.toLowerCase() : null; } catch { return null; } };

/** The password is only released for a page on the same host as the stored portal (https only). */
export function loginDomainOk(pageUrl: string, portalUrl: string): boolean {
  const a = hostOf(pageUrl), b = hostOf(portalUrl);
  return !!a && !!b && a === b;
}

/**
 * Password by attempt: 0 = JAMIE_PORTAL_PASSWORD; 1 = the fixed variant rule (adds a symbol, digit, and both cases,
 * trimmed to 32); 2+ = random. The variant number is recorded, the password itself only stored encrypted.
 */
export function portalPassword(base: string, variant: number, rand = randomBytes): string {
  if (variant <= 0) return base;
  if (variant === 1) return `${base}`.slice(0, 26) + "#Jm7a!";
  const set = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!#%+=?";
  const b = rand(20);
  return "Aa1!" + [...b].map((x) => set[x % set.length]).join("");
}

/** CREDENTIAL_KEY: 64 hex chars or base64 of 32 bytes. Anything else is refused. */
export function credentialKey(raw = process.env.CREDENTIAL_KEY ?? ""): Buffer {
  const s = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, "hex");
  const b = Buffer.from(s, "base64");
  if (b.length === 32) return b;
  throw new Error("CREDENTIAL_KEY must be 32 bytes (64 hex characters or base64)");
}

export function encryptSecret(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${ct.toString("base64")}`;
}

export function decryptSecret(box: string, key: Buffer): string {
  const [v, iv, tag, ct] = box.split(":");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("bad secret box");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
}

// ---------- Retry ----------

/** Run once; on a retryable error run exactly one more time. */
export async function retryOnce<T>(fn: (attempt: number) => Promise<T>, retryable: (e: unknown) => boolean = () => true): Promise<T> {
  try { return await fn(0); } catch (e) { if (!retryable(e)) throw e; return fn(1); }
}

// ---------- Funnel, auto-pause, missed runs ----------

export type FunnelRow = { tier: Tier; saved: number; queued: number; attempted: number; submitted: number; confirmed: number; reasons: Record<string, number>; options: Record<string, number> };

export function buildFunnel(jobs: { tier: Tier; status: string }[], apps: { tier: Tier; status: string; confirmed: boolean; reason: string | null; option: string | null }[]): FunnelRow[] {
  const rows = new Map<Tier, FunnelRow>();
  const get = (t: Tier) => rows.get(t) ?? rows.set(t, { tier: t, saved: 0, queued: 0, attempted: 0, submitted: 0, confirmed: 0, reasons: {}, options: {} }).get(t)!;
  for (const j of jobs) { const r = get(j.tier); r.saved++; if (["saved", "shortlisted", "handed_off"].includes(j.status)) r.queued++; }
  for (const a of apps) {
    const r = get(a.tier);
    r.attempted++;
    if (a.status === "submitted") r.submitted++;
    if (a.confirmed) r.confirmed++;
    if (a.reason) r.reasons[a.reason] = (r.reasons[a.reason] ?? 0) + 1;
    if (a.option) r.options[a.option] = (r.options[a.option] ?? 0) + 1;
  }
  return [...rows.values()].sort((a, b) => a.tier - b.tier);
}

/**
 * Pause when confirmations fall behind: among submissions older than the grace window, if at least minSample exist
 * and fewer than minRate of them got a confirmation email. The failure streak pause lives in administrator.ts.
 */
export function confirmationPause(s: { aged_submitted: number; aged_confirmed: number }, minSample = 10, minRate = 0.3): string | null {
  if (s.aged_submitted < minSample) return null;
  const rate = s.aged_confirmed / s.aged_submitted;
  return rate < minRate ? `Paused: only ${s.aged_confirmed} of ${s.aged_submitted} submissions older than a day got a confirmation email (${Math.round(rate * 100)}%, floor ${Math.round(minRate * 100)}%)` : null;
}

/** Pacific deadlines for the three runs (10:14, 14:14, 20:14). A slot is missed if no run started in the 2 hours before it. */
export const RUN_DEADLINES = [11, 15, 21];
export function missedSlots(nowPacific: { ymd: string; hour: number }, runStartsPacific: { ymd: string; hour: number; minute: number }[]): number[] {
  return RUN_DEADLINES.filter((h) => nowPacific.hour >= h && !runStartsPacific.some((r) => r.ymd === nowPacific.ymd && r.hour >= h - 2 && r.hour < h));
}
