// Postman limits that need the database: settings with their shipped defaults and the one headroom function.
// The arithmetic and the precedence live in postmanCronRules.ts; this file only counts.
import { one, getSetting } from "./db.js";
import { computeHeadroom, type LimitInput } from "./postmanCronRules.js";

export const SETTING_DEFAULTS = {
  postman_cron_enabled: false,
  postman_cron_daily_cap: 400,
  postman_allow_public: false,
  postman_require_claimed_send: false,
  postman_apollo_daily_credits: 150,
  postman_cron_companies_per_day: 20,
  postman_cron_people_per_campaign: 20,
  postman_cron_window_start_hour: 10,
  postman_cron_window_end_hour: 20,
  postman_cron_defer_flag_ticks: 6,
  postman_small_company_employees: 200,
  postman_small_company_people: 10,
  // Haiku screens Apollo's free search results before any credit is spent (needs ANTHROPIC_API_KEY).
  postman_relevance_screen: true,
  postman_relevance_min_score: 60,
  // Existing settings the cron reads (defaults as seeded in schema.ts).
  daily_send_limit: 250,
  postman_gmail_daily_ceiling: 450,
  postman_min_gap_seconds: 20,
  postman_recruiter_share: 0.4,
  company_bounce_cap: 3,
} as const;
export type PostmanSettings = { -readonly [K in keyof typeof SETTING_DEFAULTS]: (typeof SETTING_DEFAULTS)[K] extends boolean ? boolean : number };

export async function postmanSettings(): Promise<PostmanSettings> {
  const out: any = {};
  for (const [k, d] of Object.entries(SETTING_DEFAULTS)) {
    const v = await getSetting<any>(k);
    out[k] = typeof d === "boolean" ? (v === undefined || v === null ? d : v === true) : (Number.isFinite(Number(v)) && v !== null && v !== undefined ? Number(v) : d);
  }
  return out;
}

const WINDOW = "now() - interval '24 hours'";
/** Sends Postman made: every sends row that a postman_people row points at. */
const POSTMAN_SENDS = `SELECT s.id FROM sends s JOIN postman_people pp ON pp.send_id = s.id WHERE s.sent_at > ${WINDOW}`;

/** Counts behind every limit, over one window (see HEADROOM_WINDOW). A 'dispatching' row counts as used. */
export async function sendCounts(grantId?: number | null) {
  const r = await one(`SELECT
      (SELECT count(*)::int FROM sends WHERE sent_at > ${WINDOW}) all_sends,
      (SELECT count(*)::int FROM (${POSTMAN_SENDS}) x) postman_sends,
      (SELECT count(*)::int FROM postman_people WHERE status = 'dispatching') in_flight,
      (SELECT count(*)::int FROM sends s JOIN postman_people pp ON pp.send_id = s.id JOIN postman_campaigns c ON c.id = pp.campaign_id
        WHERE s.sent_at > ${WINDOW} AND $1::int IS NOT NULL AND c.standing_auth_id = $1) grant_sends`, [grantId ?? null]);
  return { all: r.all_sends as number, postman: r.postman_sends as number, inFlight: r.in_flight as number, grant: r.grant_sends as number };
}

/** The one headroom function: min over every daily limit, shared with Entrepreneur through the sends table. */
export async function postmanHeadroom(opts: { grant?: { id: number; daily_cap: number } | null; settings?: PostmanSettings } = {}) {
  const s = opts.settings ?? (await postmanSettings());
  const n = await sendCounts(opts.grant?.id ?? null);
  const limits: LimitInput[] = [
    { name: "daily_send_limit", limit: s.daily_send_limit, used: n.all + n.inFlight, counts: "all sends (Entrepreneur + Postman + manual)" },
    { name: "postman_gmail_daily_ceiling", limit: s.postman_gmail_daily_ceiling, used: n.all + n.inFlight, counts: "all sends from the mailbox" },
    { name: "postman_cron_daily_cap", limit: s.postman_cron_daily_cap, used: n.postman + n.inFlight, counts: "Postman sends (cron and chat)" },
  ];
  if (opts.grant) limits.push({ name: "standing_auth_daily_cap", limit: opts.grant.daily_cap, used: n.grant + n.inFlight, counts: `sends under standing auth #${opts.grant.id}` });
  return { ...computeHeadroom(limits), counts: n };
}

/** Limits a claim must still satisfy at the instant it is taken (re-checked inside the claim statement). */
export function claimLimits(s: PostmanSettings, grant?: { id: number; daily_cap: number } | null) {
  return { allMax: Math.min(s.daily_send_limit, s.postman_gmail_daily_ceiling), postmanMax: s.postman_cron_daily_cap, grantId: grant?.id ?? null, grantMax: grant?.daily_cap ?? null };
}
