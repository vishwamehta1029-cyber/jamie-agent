// Standing authorization for unattended Postman sends. Run locally by Vishwa only, with DATABASE_URL set:
//   npm run grant:activate -- --days 14 --cap 100 [--per-company 20] [--variants fde,ai_engineer,gtm] [--sender you@gmail.com]
//   npm run grant:revoke [-- --id 3]
//   npm run grant:unsuspend -- --id 3
//   npm run grant:status
// No MCP tool can create, activate or resume a grant. Grants last at most 30 days (enforced here and by a CHECK constraint).
import { q, one } from "../src/db.js";
import { templateHash, templateDrift } from "../src/postman.js";
import { MAX_GRANT_DAYS, normEmail } from "../src/postmanCronRules.js";
import { RESUME_FILES } from "../src/adminRules.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const int = (name: string, dflt?: number) => {
  const v = arg(name);
  if (v === undefined) { if (dflt === undefined) throw new Error(`--${name} is required`); return dflt; }
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--${name} must be a positive integer`);
  return n;
};

export async function activate(o: { days: number; cap: number; perCompany: number; variants: string[]; sender: string }) {
  if (o.days > MAX_GRANT_DAYS) throw new Error(`--days is at most ${MAX_GRANT_DAYS}`);
  const capSetting = Number((await one("SELECT value FROM settings WHERE key = 'postman_cron_daily_cap'"))?.value ?? 400);
  if (o.cap > capSetting) throw new Error(`--cap ${o.cap} is above postman_cron_daily_cap (${capSetting})`);
  const bad = o.variants.filter((v) => !(v in RESUME_FILES));
  if (bad.length) throw new Error(`unknown resume variants: ${bad.join(", ")}`);
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(o.sender)) throw new Error("set GMAIL_SENDER or pass --sender");
  const drift = await templateDrift();
  if (drift) throw new Error(`template drift: ${drift}`);
  // One grant at a time: older grants are revoked.
  await q("UPDATE postman_standing_auth SET revoked = TRUE WHERE NOT revoked");
  return one(`INSERT INTO postman_standing_auth (template_hash, allowed_resume_variants, daily_cap, per_company_cap, starts_at, expires_at, bound_sender)
    VALUES ($1,$2,$3,$4, now(), now() + make_interval(days => $5), $6) RETURNING *`, [templateHash(), o.variants, o.cap, o.perCompany, o.days, o.sender]);
}

async function main() {
  const cmd = process.argv[2];
  if (cmd === "activate") {
    const g = await activate({
      days: int("days"), cap: int("cap"), perCompany: int("per-company", 20),
      variants: (arg("variants") ?? Object.keys(RESUME_FILES).join(",")).split(",").map((s) => s.trim()).filter(Boolean),
      sender: normEmail(arg("sender") ?? process.env.GMAIL_SENDER ?? ""),
    });
    console.log(`Activated standing auth #${g.id}: cap ${g.daily_cap}/day, ${g.per_company_cap} per company, variants ${g.allowed_resume_variants.join(",")}, until ${new Date(g.expires_at).toISOString()}, mailbox ${g.bound_sender}`);
  } else if (cmd === "revoke") {
    const id = arg("id");
    const rows = await q(`UPDATE postman_standing_auth SET revoked = TRUE WHERE NOT revoked AND ($1::int IS NULL OR id = $1) RETURNING id`, [id ? Number(id) : null]);
    console.log(rows.length ? `Revoked: ${rows.map((r: any) => `#${r.id}`).join(", ")}` : "No active grant.");
  } else if (cmd === "unsuspend") {
    const r = await one("UPDATE postman_standing_auth SET suspended_reason = NULL WHERE id = $1 AND NOT revoked RETURNING id", [int("id")]);
    console.log(r ? `Standing auth #${r.id} resumed.` : "No such active grant.");
  } else if (cmd === "status") {
    console.log(JSON.stringify(await q("SELECT id, daily_cap, per_company_cap, allowed_resume_variants, starts_at, expires_at, revoked, suspended_reason, bound_sender FROM postman_standing_auth ORDER BY id DESC LIMIT 5"), null, 2));
  } else {
    console.log("usage: grant.ts activate --days N --cap N [--per-company N] [--variants a,b] [--sender email] | revoke [--id N] | unsuspend --id N | status");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
