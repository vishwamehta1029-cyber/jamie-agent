// Option 4: one server-side model call for a free-text answer nothing else could fill.
// Facts come only from the brain; the answer must pass checkAnswer (one retry with the problems listed),
// and the caller saves it to the answer bank so the next match is code.
import { checkAnswer } from "./adminRules.js";

export type WriterIO = { post: (url: string, init: RequestInit) => Promise<{ status: number; json: any }> };
export const writerIO: WriterIO = {
  post: async (url, init) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    try { const r = await fetch(url, { ...init, signal: ctrl.signal }); return { status: r.status, json: await r.json().catch(() => null) }; }
    finally { clearTimeout(t); }
  },
};

const SYSTEM = [
  "You write one answer to a job application question for Vishwa Mehta, in her voice (first person, plain, specific).",
  "Use ONLY the facts given. Never invent numbers, employers, titles, dates or tools. If a fact isn't given, leave it out.",
  "Mirror the posting's own keywords where a fact supports them. No em dashes. Never frame learning or ramping up as a challenge.",
  "Stay under the character limit. Output only the answer text.",
].join(" ");

export type WriteInput = { question: string; max_chars?: number; company: string; role: string; jd: string; facts: string[] };

export async function writeAnswer(w: WriteInput, brainNumbers: Set<string>, io: WriterIO = writerIO, env = process.env):
  Promise<{ answer: string; tokens: { input: number; output: number } } | { error: string }> {
  if (!env.ANTHROPIC_API_KEY) return { error: "no ANTHROPIC_API_KEY" };
  const limit = w.max_chars ?? 1200;
  let note = "";
  const tokens = { input: 0, output: 0 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const user = `Company: ${w.company}\nRole: ${w.role}\nCharacter limit: ${limit}\n\nPosting (excerpt):\n${w.jd.slice(0, 3000)}\n\nFacts:\n- ${w.facts.join("\n- ")}\n\nQuestion: ${w.question}${note}`;
    const r = await io.post("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: env.ADMIN_ANSWER_MODEL || env.ANTHROPIC_MODEL || "claude-haiku-4-5", max_tokens: Math.min(800, Math.ceil(limit / 2) + 50), temperature: 0.2, system: SYSTEM, messages: [{ role: "user", content: user }] }),
    });
    if (r.status !== 200) return { error: `Anthropic HTTP ${r.status}` };
    tokens.input += r.json?.usage?.input_tokens ?? 0;
    tokens.output += r.json?.usage?.output_tokens ?? 0;
    const answer = ((r.json?.content ?? []) as any[]).filter((c) => c.type === "text").map((c) => c.text).join("").trim().replace(/\s*—\s*/g, ", ");
    const problems = checkAnswer(answer, { brainNumbers, max_chars: limit });
    if (answer && !problems.length) return { answer, tokens };
    note = `\n\nYour last answer broke these rules: ${problems.join("; ") || "empty"}. Rewrite it.`;
  }
  return { error: "model answer failed the checks twice" };
}
