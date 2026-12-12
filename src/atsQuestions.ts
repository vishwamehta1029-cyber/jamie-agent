// Application questions from the ATS's public API, fetched before any browser opens. No auth, no model.
// Greenhouse's Job Board API returns them with ?questions=true. Lever's and Ashby's public posting APIs do not
// expose the application form (checked Dec 2026 against their docs; see the PR's "unverified" list), so those
// return null and the runner reads the form in the page instead.
import type { Question } from "./adminRules.js";
import { detectBoard } from "./scoutAts.js";

export type AtsQuestions = { source: "greenhouse_api"; questions: Question[] };

/** Greenhouse job id from a board URL: /jobs/123, ?gh_jid=123, or the boards-api job URL. */
export function greenhouseJobId(url: string): string | null {
  return url.match(/[?&]gh_jid=(\d+)/)?.[1] ?? url.match(/\/jobs\/(\d+)/)?.[1] ?? null;
}

const GH_TYPE: Record<string, string> = {
  input_text: "text", textarea: "textarea", input_file: "file", input_hidden: "hidden",
  multi_value_single_select: "select", multi_value_multi_select: "checkboxes",
};

/** Greenhouse questions JSON to the shape jamie_admin_fill takes. Hidden fields are dropped; a question with a
 * file and a text alternative (resume, cover letter) keeps the file field only. */
export function parseGreenhouseQuestions(job: any): Question[] {
  const groups = [...(job?.questions ?? []), ...(job?.location_questions ?? [])];
  const out: Question[] = [];
  for (const g of groups) {
    const fields: any[] = g?.fields ?? [];
    const f = fields.find((x) => x.type === "input_file") ?? fields[0];
    if (!f || f.type === "input_hidden" || !g.label) continue;
    const q: Question = { label: String(g.label).replace(/\s+/g, " ").trim(), type: GH_TYPE[f.type] ?? f.type, required: !!g.required };
    const opts = (f.values ?? []).map((v: any) => String(v.label ?? "").trim()).filter(Boolean);
    if (opts.length) q.options = opts;
    out.push(q);
  }
  for (const c of job?.compliance ?? []) for (const qn of c?.questions ?? []) {
    const f = qn?.fields?.[0];
    if (!f || !qn.label) continue;
    out.push({ label: String(qn.label).trim(), type: "select", required: !!qn.required, options: (f.values ?? []).map((v: any) => String(v.label ?? "").trim()).filter(Boolean) });
  }
  return out;
}

export async function fetchAtsQuestions(url: string, fetchJson: (u: string) => Promise<any | null>): Promise<AtsQuestions | null> {
  const board = detectBoard(url);
  if (!board || board.ats !== "greenhouse") return null;
  const id = greenhouseJobId(url);
  if (!id) return null;
  const job = await fetchJson(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(board.token)}/jobs/${id}?questions=true`);
  if (!job) return null;
  const questions = parseGreenhouseQuestions(job);
  return questions.length ? { source: "greenhouse_api", questions } : null;
}
