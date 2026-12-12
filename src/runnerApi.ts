// HTTP API for the local Playwright runner (runner/jamie-runner.mjs). Auth: "Authorization: Bearer <RUNNER_SECRET>",
// a secret of its own (32+ characters, different from every other secret). Three kinds of op:
//   tool          one of the Administrator MCP tools, called in-process (same code and checks as any client)
//   credential    portal login for tier 2: returned only for a page on the portal's own https host; never over MCP
//   email_code    one Gmail search for a code or verification link; the runner polls it (90s, retry once, then park)
import { timingSafeEqual } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { buildServer } from "./server.js";
import { portalCredential, credentialResult, findEmailCode, type GmailIO } from "./adminAuto.js";
import { plusAddress } from "./autoApply.js";
import { gmailToken, gmail, applyMailboxes } from "./entrepreneur.js";

export const RUNNER_TOOLS = new Set([
  "jamie_admin_start_run", "jamie_admin_queue", "jamie_admin_prepare", "jamie_admin_fill", "jamie_admin_check",
  "jamie_admin_done", "jamie_admin_finish_run", "jamie_admin_checkpoint", "jamie_add_lesson",
]);

export function runnerAuthorized(header: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
  const want = env.RUNNER_SECRET;
  if (!want || want.length < 32) return false;
  if ([env.CRON_SECRET, env.JAMIE_SECRET, env.INTAKE_SECRET].includes(want)) return false;
  const a = Buffer.from(String(header ?? ""));
  const b = Buffer.from(`Bearer ${want}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

const body = z.discriminatedUnion("op", [
  z.object({ op: z.literal("tool"), name: z.string(), args: z.record(z.any()).default({}) }),
  z.object({ op: z.literal("credential"), employer: z.string(), ats: z.string(), portal_url: z.string().url(), page_url: z.string().url(), create: z.boolean().optional() }),
  z.object({ op: z.literal("credential_result"), id: z.number().int(), ok: z.boolean() }),
  z.object({ op: z.literal("email_code"), from_domain: z.string().min(3), since_ms: z.number().int() }),
  z.object({ op: z.literal("whoami") }),
]);

/** One GmailIO per application mailbox (application inbox first). */
export function gmailIOs(env = process.env): GmailIO[] {
  return applyMailboxes(env).map((m) => ({ token: () => gmailToken(m.refresh), get: (t: string, p: string) => gmail(t, p) }));
}
/** The first application mailbox: where portal codes arrive. */
export const gmailIO: GmailIO = { token: () => gmailToken(applyMailboxes()[0]?.refresh), get: (t, p) => gmail(t, p) };

let client: Client | null = null;
export async function toolClient(): Promise<Client> {
  if (client) return client;
  const server = buildServer("all");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "jamie-runner-api", version: "1.0.0" });
  await c.connect(b);
  client = c;
  return c;
}

export async function callTool(name: string, args: Record<string, unknown>) {
  if (!RUNNER_TOOLS.has(name)) return { status: 403, json: { error: `tool ${name} is not open to the runner` } };
  const r: any = await (await toolClient()).callTool({ name, arguments: args });
  const text = (r.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  let json: unknown; try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: r.isError ? 400 : 200, json };
}

export async function runnerOp(raw: unknown, env = process.env, io: GmailIO = gmailIO): Promise<{ status: number; json: unknown }> {
  const p = body.safeParse(raw);
  if (!p.success) return { status: 400, json: { error: p.error.issues.map((i) => i.message).slice(0, 3).join("; ") } };
  const b = p.data;
  if (b.op === "whoami") return { status: 200, json: { ok: true, tier2: env.RUNNER_TIER2 === "1" } };
  if (b.op === "tool") return callTool(b.name, b.args);
  if (b.op === "credential") return { status: 200, json: await portalCredential({ ...b, username: env.JAMIE_PORTAL_EMAIL }, env) };
  if (b.op === "credential_result") return { status: 200, json: await credentialResult(b.id, b.ok) };
  if (!applyMailboxes(env).length) return { status: 200, json: { error: "no Gmail token on the server" } };
  const to = env.JAMIE_PORTAL_EMAIL ?? plusAddress(env.JAMIE_APPLY_EMAIL ?? "vishwamehta1029@gmail.com");
  return { status: 200, json: await findEmailCode({ to, from_domain: b.from_domain, since_ms: b.since_ms }, io) };
}
