# Jamie token audit (Dec 1, 2026)

Why Administrator stopped after about 5 applications, and what changed. Tokens are approximate (about 3.6 characters per token for text and JSON, 2.6 for base64). **M** = measured from the live connector or code. **E** = estimated from typical browser tool output.

## Before: per session

| Step | Tokens | |
|---|---:|---|
| `skill/SKILL.md` | 4,300 | M |
| `agents/administrator.md` (the skill says to read it) | 2,300 | M |
| All 84 Jamie tool definitions (ChatGPT loads all, every message) | 14,800 | M |
| `jamie_start_session` (30 stale bounce checks, 15 full lessons, 20 pending apps) | 4,800 | M |
| `jamie_get_brain`, "call after any write" | **415,000** | M (1.49M characters; fits in no chat) |
| LinkedIn Saved sweep: read each saved job, then paste it back into `scout_add_job` | ~10,000 per saved job | E |

## Before: per application

| Step | Tokens | |
|---|---:|---|
| `jamie_admin_queue` (10 jobs, pretty JSON) | 1,000 | E |
| Gmail search for past confirmations | 2,500 | E |
| Read the posting, then paste it into `jamie_admin_prepare` | 10,000 (half are output tokens) | E |
| `prepare` reply: 15 lessons at ~570 characters each | 2,700 | M |
| Resume as base64, then written back out as a file | 8,000 (half output) | M (10,400 base64 chars) |
| Reading the form: screenshots and accessibility tree, several pages | 15,000 to 25,000 | E |
| `jamie_admin_fill` call and reply | 3,000 | E |
| Filling ~20 fields one by one, plus check screenshots | 8,000 | E |
| `admin_check`, `admin_done`, confirmation screenshot, lesson | 3,800 | E |
| **New tokens per application** | **~55,000 to 65,000** | |

The real killer is that a chat re-reads everything before it on every tool call. About 40 calls per application at a growing context means application 1 costs ~2.4M tokens of processing, application 5 about 12M. Five applications is ~35M, which is where the limit hits.

## After: per session

| Step | Tokens | Change |
|---|---:|---|
| Bootstrap `skill/SKILL.md` | 500 | rules moved to the connector |
| `jamie_playbook` administrator + browser rules | 1,100 | same text on every client |
| Tool definitions, `/mcp/apply` profile | 5,100 | 29 tools instead of 84 |
| `jamie_start_session` brief | ~500 | counts instead of lists (`detail: full` still works) |
| `jamie_get_brain` | 0 by default | overview, one section, or search; full brain stays at the `/brain` link |
| LinkedIn Saved sweep | ~300 per new job | tracker ids only; server fetches the posting |

## After: per application

| Step | Tokens |
|---|---:|
| Queue (3 jobs, compact JSON) | 300 |
| Gmail check | 0 (server does it inside `prepare`) |
| Posting text | 0 (server already has it) |
| `prepare` (5 lessons, 450 characters max) | 800 |
| Resume link + attach | 150 |
| Kit (once per page load) + scan | 1,400 + 500 |
| `admin_fill` call and reply | 1,600 |
| One `fill` call + hand-filled leftovers | 2,000 |
| Check, done, confirmation screenshot, lesson | 3,000 |
| **New tokens per application** | **~10,000** |

With three applications per chat, peak context stays near 40,000 tokens and a batch of three costs ~1M tokens of processing instead of ~14M.

## What changed in code

| Change | File |
|---|---|
| Compact JSON in every tool reply (no pretty printing, ~25% fewer tokens) | all `src/*.ts` |
| `jamie_get_brain`: overview, `section` (paged), or `search` | `src/http.ts`, `src/brainSlice.ts` |
| `jamie_start_session` brief by default | `src/server.ts` |
| `jamie_playbook`: one source of rules for every client | `src/playbook.ts` |
| Browser kit: scan, fill, attach, tracker | `src/kit.ts` |
| Signed 15-minute resume link (`/r/...`), CORS open, one PDF only | `src/links.ts`, `src/http.ts` |
| `jamie_admin_resume` returns the link; base64 only on request; `have_sha256` skip | `src/administrator.ts` |
| `prepare` reads the stored posting, 5 short lessons, Gmail check on the server | `src/administrator.ts` |
| Scout stores posting text; `scout_add_job` fetches LinkedIn postings itself | `src/scout.ts`, `src/schema.ts` |
| Tool profiles: `/<secret>/mcp/apply`, `scout`, `outreach`, `lab`, `review`, `core` | `src/profiles.ts`, `vercel.json` |
| Any client name accepted as `platform` | `src/server.ts`, `src/administrator.ts` |
| ChatGPT bootstrap | `clients/chatgpt.md` |

## Dec 5, 2026: fewer round trips per application

Every tool call re-reads the whole context, so cutting calls matters more than cutting reply size.

| Change | Calls saved per application | File |
|---|---:|---|
| `jamie_admin_prepare` returns `resume.url` (no `jamie_admin_resume` call) | 1 | `src/administrator.ts` |
| `prepare` with `include_kit: true` returns the kit (no second `jamie_playbook` call) | 1 per session | `src/administrator.ts` |
| `__jamie.run(values, url, filename)`: attach + fill + required-field and error check in one call, returns only problems | 2 to 4 | `src/kit.ts` |
| `__jamie.confirmed()`: confirmation read from page text, so no confirmation screenshot (~1,500 tokens that stay in context) | 1 | `src/kit.ts` |

Scheduled runs also batch 3 to 4 applications per subagent, run subagents on Sonnet, and refill from `jamie_scout_sweep` before LinkedIn search.
