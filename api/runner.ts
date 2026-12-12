import type { IncomingMessage, ServerResponse } from "node:http";
import { runnerAuthorized, runnerOp } from "../src/runnerApi.js";

export const config = { maxDuration: 60 };
const MAX_BODY = 1_000_000;

async function readBody(req: IncomingMessage & { body?: unknown }): Promise<unknown> {
  if (req.body !== undefined) return typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) { size += (c as Buffer).length; if (size > MAX_BODY) throw new Error("body too large"); chunks.push(c as Buffer); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// The local runner on Vishwa's Mac calls this. Bearer RUNNER_SECRET. No CORS: no browser page may call it.
export default async function handler(req: IncomingMessage & { body?: unknown }, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (req.method !== "POST") { res.statusCode = 405; res.setHeader("Allow", "POST"); return res.end(JSON.stringify({ error: "method_not_allowed" })); }
  if (!runnerAuthorized(req.headers.authorization)) { res.statusCode = 401; return res.end(JSON.stringify({ error: "unauthorized" })); }
  let body: unknown;
  try { body = await readBody(req); } catch { res.statusCode = 400; return res.end(JSON.stringify({ error: "invalid_json" })); }
  try {
    const out = await runnerOp(body);
    res.statusCode = out.status;
    return res.end(JSON.stringify(out.json));
  } catch (error) {
    // Never echo request bodies or credential values into logs.
    console.error("runner op failed:", error instanceof Error ? error.message.slice(0, 200) : "error");
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "runner_op_failed" }));
  }
}
