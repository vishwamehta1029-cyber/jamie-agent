// Administrator cron (Vercel): no model. Each tick, inside a time budget:
//   1 route queued LinkedIn jobs to the employer's own posting (public board APIs)
//   2 mark applications confirmed when their confirmation email arrives
//   3 auto-pause when confirmations fall behind
//   4 email the missed-run alert (no run by 11:00, 15:00, 21:00 Pacific)
//   5 email the daily digest (the tick at or after 21:00 Pacific)
import { q, one } from "./db.js";
import { routeJob, scanConfirmations, maybeAutoPause, missedRunCheck, adminDigest } from "./adminAuto.js";
import { postmanMailbox } from "./postman.js";
import { notifyOwner } from "./postmanCron.js";
import { pacificParts } from "./postmanCronRules.js";
import { gmailIOs } from "./runnerApi.js";
import { applyMailboxes } from "./entrepreneur.js";

export async function runAdminCron(opts: { now?: Date; budgetMs?: number; ios?: ReturnType<typeof gmailIOs> } = {}) {
  const now = opts.now ?? new Date();
  const deadline = Date.now() + (opts.budgetMs ?? 45000);
  const ios = opts.ios ?? gmailIOs();
  const report: Record<string, unknown> = { at: now.toISOString() };
  const step = async (name: string, fn: () => Promise<unknown>) => {
    try { report[name] = await fn(); } catch (e) { report[name] = { error: e instanceof Error ? e.message.slice(0, 200) : String(e) }; }
  };
  const hasGmail = !!process.env.GMAIL_REFRESH_TOKEN; // notifications go out from the sending inbox

  await step("route", async () => {
    const jobs = (await q(`SELECT id, company, role, url, location, extracted FROM jobs
      WHERE (status IN ('shortlisted','handed_off') OR (source = 'linkedin_saved' AND status = 'saved'))
        AND url ~* 'linkedin\\.com' AND (extracted->'board' IS NULL OR (extracted->'board'->>'routed_at')::timestamptz < now() - interval '7 days')
      ORDER BY (source = 'linkedin_saved') DESC, id DESC LIMIT 40`)) as any[];
    const out = { tried: 0, board: 0, none: 0 };
    for (const j of jobs) {
      if (Date.now() > deadline - 20000) break;
      out.tried++;
      const r = await routeJob(j);
      if (r.routed === "board") out.board++; else out.none++;
    }
    return out;
  });
  if (ios.length) await step("confirmations", async () => {
    const out: unknown[] = [];
    for (const io of ios) out.push(await scanConfirmations(io));
    return { mailboxes: applyMailboxes().map((m) => m.name), results: out };
  });
  await step("auto_pause", () => maybeAutoPause());
  const p = pacificParts(now);
  if (hasGmail) {
    await step("missed_runs", async () => {
      const missed = await missedRunCheck(now);
      if (!missed.length) return { missed: [] };
      const autopilot = await one("SELECT value FROM settings WHERE key = 'admin_autopilot'");
      if (autopilot?.value === false) return { missed, alert: "autopilot off" };
      const mb = await postmanMailbox();
      const sent: unknown[] = [];
      for (const h of missed) {
        sent.push(await notifyOwner(mb, "admin_alert", `admin_missed:${p.ymd}:${h}`, `Jamie: no auto-apply run by ${h}:00 Pacific`,
          `No Administrator run started in the two hours before ${h}:00 Pacific today (${p.ymd}).\n\nCheck that the Mac is awake and the runner's launchd job is loaded:\n  launchctl list | grep jamie\nLogs: ~/Library/Logs/jamie-runner.log`, "Jamie"));
      }
      return { missed, sent };
    });
    if (p.hour >= 21) await step("digest", async () => notifyOwner(await postmanMailbox(), "admin_digest", `admin_digest:${p.ymd}`, `Jamie auto-apply digest ${p.ymd}`, await adminDigest(), "Jamie"));
  }
  return report;
}
