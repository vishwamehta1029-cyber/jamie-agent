import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runPostmanCron } from "../src/postman.js";

export const config = { maxDuration: 60 };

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

  const mode = process.env.POSTMAN_CRON_MODE;
  if (mode !== "dry-run" && mode !== "send") {
    return res.end(JSON.stringify({ status: "disabled" }));
  }
  try {
    return res.end(JSON.stringify(await runPostmanCron(mode === "send")));
  } catch (error) {
    console.error("Postman cron failed", error instanceof Error ? error.name : "unknown");
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "postman_cron_failed" }));
  }
}
