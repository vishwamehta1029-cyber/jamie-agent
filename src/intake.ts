// LinkedIn intake (Dec 2026): LinkedIn has no supported unattended read of Saved Jobs, so Vishwa runs a small
// browser snippet on her signed-in Saved page (docs/linkedin-saved-sync.js) and it posts the list here.
// Rows are upserted into jobs as source 'linkedin_saved', deduped by LinkedIn job id on jobs_source_ext_idx
// (the same key jamie_scout_add_job uses). Every row feeds Administrator's queue; rows with postman !== false are also
// queued for Postman (the "jamie" note). Application status is never touched.
import { q } from "./db.js";
import { parseIntake } from "./postmanCronRules.js";
import { boardFromApplyUrl, cleanApplyUrl } from "./autoApply.js";

/** extracted keys from the real apply link: the board when the runner can do it, else just the link and its type. */
export function applyExtras(r: { apply_url: string | null; apply_type: string | null }, now = new Date()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (r.apply_type) out.apply_type = r.apply_type;
  const clean = cleanApplyUrl(r.apply_url);
  if (clean) out.apply_url = clean;
  const board = boardFromApplyUrl(r.apply_url);
  if (board) out.board = { ...board, source: "linkedin_apply", routed_at: now.toISOString() };
  return out;
}

export async function ingestSavedJobs(body: unknown) {
  const parsed = parseIntake(body);
  if ("error" in parsed) return { ok: false as const, error: parsed.error };
  let inserted = 0;
  let updated = 0;
  for (const r of parsed.rows) {
    // ON CONFLICT targets jobs_source_ext_idx. A job seen before keeps its Postman state; only a re-save is recorded.
    const row = (await q(
      `INSERT INTO jobs (source, external_id, url, company, role, location, description, status, postman_state, saved_seen_at, flags, extracted)
       VALUES ('linkedin_saved', $1, $2, $3, $4, $5, $6, 'saved', CASE WHEN $7 THEN 'queued' END, now(), '{}', $8::jsonb)
       ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL DO UPDATE SET
         saved_seen_at = now(), location = COALESCE(EXCLUDED.location, jobs.location),
         postman_state = COALESCE(jobs.postman_state, EXCLUDED.postman_state),
         description = COALESCE(jobs.description, EXCLUDED.description),
         extracted = COALESCE(jobs.extracted, '{}'::jsonb) || $8::jsonb, updated_at = now()
       RETURNING id, (xmax = 0) inserted`,
      [r.external_id, r.url, r.company, r.role, r.location, r.description, r.postman, JSON.stringify(applyExtras(r))]
    ))[0] as any;
    if (row.inserted) inserted++; else updated++;
  }
  return { ok: true as const, received: parsed.rows.length + parsed.rejected.length, inserted, already_known: updated, rejected: parsed.rejected };
}
