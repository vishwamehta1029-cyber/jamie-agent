import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runPostmanCron } from "../src/postmanCron.js";
import { MAX_DURATION_S } from "../src/postmanCronRules.js";

// 300s is the Hobby maximum. POSTMAN_TIME_BUDGET_MS (default 210s, max 240s) plus one worst-case send stays inside it.
export const config = { maxDuration: 300 };
if (config.maxDuration !== MAX_DURATION_S) throw new Error("api/postman.ts maxDuration must equal MAX_DURATION_S");

// Vercel Cron calls this with "Authorization: Bearer <CRON_SECRET>". POSTMAN_CRON_MODE (disabled | dry-run | send,
// default disabled) and the postman_cron_enabled setting are both checked inside runPostmanCron on every tick.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  const secret = process.env.CRON_SECRET;
  const actual = Buffer.from(req.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (!secret || secret.length < 16 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: "unauthorized" }));
  }
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    return res.end(JSON.stringify({ error: "method_not_allowed" }));
  }
  try {
    return res.end(JSON.stringify(await runPostmanCron()));
  } catch (error) {
    // Gmail and step failures are reported inside the 200 body; this is only for the database or a bug.
    const message = error instanceof Error ? error.message : String(error);
    console.error("Postman cron failed:", message);
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "postman_cron_failed", message: message.slice(0, 300) }));
  }
}
