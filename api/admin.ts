import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { runAdminCron } from "../src/adminCron.js";

export const config = { maxDuration: 60 };

// Vercel Cron: "Authorization: Bearer <CRON_SECRET>". Routing, confirmations, auto-pause, missed-run alert, digest.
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
  try {
    return res.end(JSON.stringify(await runAdminCron()));
  } catch (error) {
    console.error("admin cron failed:", error instanceof Error ? error.message : String(error));
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: "admin_cron_failed" }));
  }
}
