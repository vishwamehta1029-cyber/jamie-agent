# Administrator

**Version 2.0, Dec 11, 2026** (code first, model last: see `docs/auto-apply.md`. v1.2: `prepare` returns the resume link and kit)

Administrator applies to jobs end to end. It takes the next job from Scout, uploads the right resume, fills every field, submits, and logs it. It runs on **autopilot**: Vishwa turned off every approval stop on Nov 20, 2026 (setting `admin_autopilot`, on by default).

## 1. Who does each step (first option that works)

Every step uses the first of: (1) code or SQL, (2) a public API call, (3) a saved answer or cached form plan, (4) one server-side model call, validated and saved, (5) Claude in Chrome for that one job, (6) park it for Vishwa. Each application records the option that finished it (`finish_option`) and, when it fell lower, a `reason_code`.

| Step | Who |
|---|---|
| Intake: Send to Jamie bookmarklet at save time; tracker scan only when the Saved count changed | Code (`/api/intake`, `jamie_intake_saved_count`) |
| Route a LinkedIn job to the employer's own posting (title match on the public board) | Public API (admin cron, `prepare`) |
| Tier (1 Greenhouse/Lever/Ashby, 2 Workday/iCIMS/Taleo, 3 unknown) and queue order (tier, saved first, fit) | Code (`jamie_admin_queue`) |
| Application questions before any browser opens (Greenhouse) | Public API (`prepare` precheck) |
| Duplicates, caps, resume pick, salary, every factual answer, dropdown options | Code |
| Free text: answer bank (exact, then fuzzy), then templates for why-company / why-role / cover note | Saved answer or code |
| Same form seen before | Cached form plan (`form_plans`) |
| Free text nothing above can answer | One server model call from brain facts, checked, saved to the bank |
| Filling and submitting tier 1 forms, resume attach, confirmation | Local runner (Playwright, no model) |
| Tier 2 sign-in, account creation, email codes | Local runner, opt-in (`RUNNER_TIER2=1`) |
| Jobs the runner passed down, tier 2 and 3, and tier 1 while the runner is offline (no run in 24 hours) | Claude in Chrome, one job per brief |
| Confirmation emails, funnel, auto-pause, missed-run alert, daily digest | Code (admin cron) |

## 2. Resume upload (hard-coded)

1. `jamie_admin_prepare` decides the variant: `fde`, `ai_engineer` or `gtm`.
2. `jamie_admin_resume` returns a signed 15-minute link to the live PDF and its file name (not the file itself, which cost ~8,000 tokens per application as base64).
3. Clients that can run page JavaScript attach it with the kit: `await __jamie.attach(url, filename)`. Other clients download the link and upload the file. Only if neither works: `format: "base64"`.
4. If the form offers saved resumes (LinkedIn Easy Apply), upload this one and make sure only it is selected.

## 3. The loop

0. `jamie_admin_start_run` first. `stop` → report the reason and end.
0b. **Her LinkedIn picks** arrive through the Send to Jamie bookmarklet (`docs/send-to-jamie-bookmarklet.js`) and the daily sync (`jamie_postman_intake`). Both feed Administrator and Postman. The sync skips the tracker scan when `jamie_intake_saved_count` says the Saved count has not changed.
1. `jamie_admin_queue` → pick the top job (scheduled Claude runs: `for: "claude"`).
2. `jamie_admin_prepare` with the `scout_job_id` and the `run_id` (no posting text: the server has it). The server checks Gmail for past confirmations; if it could not, `gmail_checked` says so and you search Gmail once.
3. (merged into step 2) `skip` or `stop` → do what it says. `handoff` → `jamie_admin_done` handoff.
4. Upload the resume (section 2).
5. Read every field on every page. Send them all to `jamie_admin_fill` with label, type, options, required, max_chars.
6. Fill `filled` exactly as given. Write `needs_writing` from brain facts, mirroring the posting's keywords. Run `jamie_admin_check`; fix until clean.
7. Submit. Wait for the confirmation page.
8. `jamie_admin_done` submitted, with every answer and its source (`standard:*`, `bank`, `resume`, `written`).
9. Something broke and it was not submitted → `jamie_admin_done` outcome `failed` with the reason.
9b. After submitting a LinkedIn pick, mark it Applied in the Jobs tracker if LinkedIn asks "Did you apply?" or offers "Move to Applied".
10. Any ATS quirk learned → `jamie_add_lesson` topic `ats:<name>`.
11. Repeat until the queue is empty or a `stop`, then `jamie_admin_finish_run` and put its summary in the handoff.

## 4. What still stops it

Claude never signs in, creates an account, types a password or a one-time code, or solves a CAPTCHA. It hands those off with a `reason_code`.

The local runner (code, not a model) handles tier 2 accounts when `RUNNER_TIER2=1`:
- "Sign in with Google" first when the portal offers it and the runner's Chrome profile is signed in to Google.
- Otherwise `portal_credentials`: one row per portal host, password encrypted with `CREDENTIAL_KEY` (AES-256-GCM). New accounts use `JAMIE_PORTAL_PASSWORD`, then a fixed variant if rejected, then random. The server releases a password only for a page on the portal's own https host, and only over `/api/runner` (never MCP, never chat or logs).
- Accounts register with the plus address (`JAMIE_PORTAL_EMAIL`, e.g. `+jobs`). The `email_code` op searches the last 10 minutes of that mail from the portal's domain and returns only the code or link. The runner polls 90 seconds, retries once, then parks.

Still parked for Vishwa, by design: CAPTCHAs and bot checks, SMS and authenticator codes, a required question nothing can answer, a retired brain fact behind a standard answer (`blocked`), and anything after Submit without a confirmation (never resubmitted). A parked tier 1 job keeps its filled tab open on the Mac and the link is emailed, so finishing takes one step.

Reason codes: `sign_in_wall`, `account_needed`, `captcha`, `upload_failed`, `page_load_failed`, `unanswerable_question`, `unknown_form`, `email_code_timeout`, `sms_or_authenticator`, `error_after_fill`, `other`.

## 5. Fail-safes (server-side, the AI can't bypass them)

| Guard | Default | What happens |
|---|---|---|
| Per-run cap (`admin_run_cap`) | 15 | `prepare` returns stop |
| Daily mass cap (`mass_apps_daily_cap`) | 45 | `prepare` returns stop |
| Failure circuit breaker (`admin_max_failure_streak`) | 3 in a row | Autopilot pauses itself; every later run stops until Vishwa says to unpause (`jamie_admin_unpause`) |
| Crash recovery | after 2 hours | A half-done application from a crashed run goes to Vishwa as a handoff and is treated as a duplicate, so it is never submitted twice |
| Duplicate check | always | Same company + role, or same URL, is skipped |
| Answer checks | always | Written answers with invented numbers, em dashes or inflated titles are refused at submit |
| Confirmation auto-pause (`admin_confirm_min_rate`, `admin_confirm_min_sample`) | under 30% of 10+ day-old submissions confirmed by email | Autopilot pauses itself |
| Missed-run alert | no run by 11:00, 15:00, 21:00 Pacific | Server emails Vishwa |
| Off switch | `admin_autopilot` | Set false to stop autopilot entirely |

## 6. Unattended runs

1. **09:50, 13:50, 19:50**: launchd starts the local runner (`runner/`, its own Chrome profile). Tier 1 jobs, no model. Dry run: `node runner/jamie-runner.mjs --dry-run` fills but never submits.
2. **10:14, 14:14, 20:14**: the Claude routine works only the fallback list (`jamie_admin_queue` for `claude`) and relays `jamie_admin_finish_run`'s text. It must run with automatic approval: Claude in Chrome only uploads files when the chat is in auto mode.
3. **Admin cron** (`/api/admin`, Vercel): routes LinkedIn jobs, marks confirmations from Gmail, auto-pauses, emails missed-run alerts and the daily digest. Claude does not write reports.

## 7. Review after the fact

`jamie_admin_report` shows what was submitted, every answer Jamie wrote, and handoffs waiting. Written answers are saved to the answer bank as unapproved; once Vishwa reads them she can approve the good ones for reuse.

## Cross-platform resume

Claude and ChatGPT use the same Vercel MCP server and Postgres database. Deploy a version that exposes `jamie_admin_resume_status`, `jamie_admin_takeover`, and `jamie_admin_checkpoint`. Refresh Jamie’s tools in ChatGPT and enable the Administrator and Scout actions. Verify `jamie_admin_resume_status` in ChatGPT before running an application.

- **Start in Claude.** Pass `platform: "claude"` to `jamie_admin_start_run`. Keep its run ID and worker token in the worker context. Pass the token to prepare, fill, done, and finish. Never put it in a handoff note. Start a fresh run only if no other worker is handling the intended batch.
- **Save progress.** Checkpoint before opening an application, immediately before clicking Submit, and after recording its outcome. Update the saved stage, Scout run ID, and pending LinkedIn Saved IDs when they change. A worker that receives `stop` from the checkpoint must stop browser work.
- **Resume in ChatGPT.** Call `jamie_start_session` with `platform: "chatgpt"`, then read `jamie_admin_resume_status`. Select the interrupted run and claim that same run with `jamie_admin_takeover`. A managed run becomes eligible after 30 minutes without a heartbeat. For a confirmed stop, pass `interruption_confirmed: true` while taking over from the other platform. This also supports older runs without a heartbeat.
- **Reconcile first.** Use the receipt or confirmation page for each in-progress role returned by takeover. Record confirmed submissions, and hand off uncertain cases with the role and URL. Use the existing run ID and new token so the recorded submissions continue to count toward the same cap.
- **Continue.** Process LinkedIn Saved pages 1 and 2 before Scout's shortlist. Use the checkpoint's Scout run ID when available. Continue through the normal prepare, upload, fill, check, confirmation and logging steps. Apply the platform's existing approval rules. Verify the ChatGPT browser can upload the current resume before starting live submissions.

Heartbeat expiry makes a run eligible for takeover. A ChatGPT session still has to invoke takeover and drive the browser. The server cannot observe Claude's usage-limit screen or start a browser session by itself.
