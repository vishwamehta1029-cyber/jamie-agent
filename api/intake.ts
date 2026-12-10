import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ingestSavedJobs } from "../src/intake.js";

export const config = { maxDuration: 60 };
const MAX_BODY = 2_000_000;

/** Constant-time Bearer check against INTAKE_SECRET (at least 32 characters, distinct from CRON_SECRET and JAMIE_SECRET). */
export function intakeAuthorized(header: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
  const want = env.INTAKE_SECRET;
  if (!want || want.length < 32 || want === env.CRON_SECRET || want === env.JAMIE_SECRET) return false;
  const a = Buffer.from(String(header ?? ""));
  const b = Buffer.from(`Bearer ${want}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The sync snippet runs on linkedin.com, so that one origin may call this endpoint from the page (the secret is still required).
const ALLOWED_ORIGIN = "https://www.linkedin.com";

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
    res.setHeader("Access-Control-Max-Age", "600");
    return res.end();
  }
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Allow", "POST");
    return res.end(JSON.stringify({ error: "method_not_allowed" }));
  }
  if (!intakeAuthorized(req.headers.authorization)) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: "unauthorized" }));
  }
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (error) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: "invalid_json", message: error instanceof Error ? error.message : "bad body" }));
  }
  try {
    const out = await ingestSavedJobs(body);
    res.statusCode = out.ok ? 200 : 400;
    return res.end(JSON.stringify(out));
  } catch (error) {
    console.error("Intake failed:", error instanceof Error ? error.message : String(error));
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "intake_failed" }));
  }
}
