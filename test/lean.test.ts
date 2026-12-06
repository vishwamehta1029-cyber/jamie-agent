// Tests for the token-saving pieces: brain slicing, signed resume links, tool profiles, playbooks and the browser kit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { brainSlice } from "../src/brainSlice.ts";
import { resumeLink, checkResumeLink } from "../src/links.ts";
import { PROFILES } from "../src/profiles.ts";
import { playbook, AGENTS } from "../src/playbook.ts";
import { KIT } from "../src/kit.ts";

const MD = "# Jamie's Brain\n\n## About Vishwa\n- likes design\n- based in Seattle\n\n## Lessons Learned\n- ats:ashby resume upload did not autofill\n- ats:greenhouse race select has subgroups\n";

test("brain overview lists sections, not content", () => {
  const r: any = brainSlice(MD, {});
  assert.deepEqual(r.sections.map((s: any) => s.title), ["About Vishwa", "Lessons Learned"]);
  assert.ok(!JSON.stringify(r).includes("Seattle"));
});

test("brain section and search", () => {
  const s: any = brainSlice(MD, { section: "lessons" });
  assert.equal(s.section, "Lessons Learned");
  assert.match(s.text, /ashby/);
  const q: any = brainSlice(MD, { search: "ashby resume" });
  assert.equal(q.hits.length, 1);
  assert.match(q.hits[0], /^\[Lessons Learned\]/);
});

test("brain section pages long text", () => {
  const big = "## Contacts\n" + "x".repeat(40000);
  const p1: any = brainSlice(big, { section: "Contacts" });
  assert.equal(p1.text.length, 15000);
  assert.equal(p1.next_offset, 15000);
});

test("signed resume links expire and cannot be forged", () => {
  process.env.JAMIE_SECRET = "s".repeat(32);
  process.env.JAMIE_PUBLIC_URL = "https://jamie.example";
  const now = Date.now();
  const url = resumeLink("fde", now);
  const [variant, exp, sig] = url.split("/").slice(4);
  assert.ok(url.startsWith("https://jamie.example/r/fde/"));
  assert.equal(checkResumeLink(variant, exp, sig, now), true);
  assert.equal(checkResumeLink("gtm", exp, sig, now), false);
  assert.equal(checkResumeLink(variant, String(Number(exp) + 1), sig, now), false);
  assert.equal(checkResumeLink(variant, exp, sig, now + 16 * 60 * 1000), false);
});

test("profiles keep core tools and drop the rest", () => {
  assert.equal(PROFILES.apply("jamie_admin_fill"), true);
  assert.equal(PROFILES.apply("jamie_start_session"), true);
  assert.equal(PROFILES.apply("jamie_pl_set_tasks"), false);
  assert.equal(PROFILES.outreach("jamie_postman_next"), true);
  assert.equal(PROFILES.outreach("jamie_admin_fill"), false);
  assert.equal(PROFILES.all("anything"), true);
});

test("playbooks are short and carry the hard rules", () => {
  for (const a of AGENTS) {
    const p: any = playbook(a, "js");
    assert.match(p.instructions, /Never re-apply/);
    assert.ok(!p.instructions.includes("—"), `${a} has an em dash`);
    assert.ok(p.instructions.length < 6000, `${a} playbook too long: ${p.instructions.length}`);
  }
  assert.ok(playbook("administrator", "js", true).kit);
  assert.equal((playbook("administrator", "upload", true) as any).kit, undefined);
  assert.match((playbook("administrator", "upload") as any).instructions, /download the jamie_admin_resume link/);
});

test("kit is plain JavaScript with no template literals", () => {
  assert.ok(!KIT.includes("`"));
  new Function(KIT); // parses
  for (const fn of ["J.run=", "J.confirmed=", "J.errors=", "J.scan=", "J.fill=", "J.attach="]) assert.ok(KIT.includes(fn), `kit is missing ${fn}`);
});

test("administrator playbook uses one-call fill and text confirmation", () => {
  const p: any = playbook("administrator", "js");
  assert.match(p.instructions, /__jamie\.run/);
  assert.match(p.instructions, /__jamie\.confirmed/);
  assert.match(p.instructions, /no jamie_admin_resume call/);
});
