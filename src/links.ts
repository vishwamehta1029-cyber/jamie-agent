// Short-lived, single-purpose download links. The model passes a ~120 character URL instead of
// ~4,000 tokens of base64 (and then writing those 4,000 tokens back out as a file). The link only
// unlocks one resume PDF for 15 minutes, never the MCP endpoint or the brain.
import { createHmac, timingSafeEqual } from "node:crypto";

const VARIANTS = ["fde", "ai_engineer", "gtm"];
const TTL_SEC = 15 * 60;

function sign(variant: string, exp: number): string {
  const key = process.env.JAMIE_SECRET ?? "";
  return createHmac("sha256", key).update(`resume:${variant}:${exp}`).digest("base64url").slice(0, 32);
}

export function publicBase(): string {
  const explicit = process.env.JAMIE_PUBLIC_URL?.replace(/\/+$/, "");
  if (explicit) return explicit;
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL;
  return host ? `https://${host}` : "http://localhost:3000";
}

export function resumeLink(variant: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + TTL_SEC;
  return `${publicBase()}/r/${variant}/${exp}/${sign(variant, exp)}`;
}

export function checkResumeLink(variant: string, exp: string, sig: string, now = Date.now()): boolean {
  if (!VARIANTS.includes(variant) || !/^\d+$/.test(exp)) return false;
  if ((process.env.JAMIE_SECRET ?? "").length < 24) return false;
  if (Number(exp) < Math.floor(now / 1000)) return false;
  const want = Buffer.from(sign(variant, Number(exp)));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
