# Auto-apply: code first, model last

Administrator applies to LinkedIn saved jobs three times a day. Code and public APIs do every step they can; a model runs only where rules can't decide, and its answer is saved so code handles the same case next time.

## The order for every step

1. Code or SQL
2. A public API call
3. A saved answer or cached form plan
4. One server-side model call, checked and saved
5. Claude in Chrome for that one job
6. Park it for Vishwa

Each application records `finish_option` (the worst option any of its steps needed) and a `reason_code` when it fell lower. `jamie_admin_funnel` and the daily digest show both, by tier.

## Pieces

| Piece | Where |
|---|---|
| Send to Jamie bookmarklet (intake at save time) | `docs/send-to-jamie-bookmarklet.js`, `send-to-jamie.html` |
| Skip the tracker scan when the Saved count is unchanged | `jamie_intake_saved_count` |
| Route LinkedIn jobs to the employer's posting | `routeJob` in `src/adminAuto.ts` (admin cron and `prepare`) |
| Tiers, queue order, reason codes, templates, email codes, encryption, funnel | `src/autoApply.ts` (pure) |
| Questions from the ATS API (Greenhouse) | `src/atsQuestions.ts` |
| Answer pipeline and form plan cache | `answerQuestions` in `src/adminAuto.ts` |
| The one model call | `src/answerWriter.ts` |
| Runner HTTP API (tools, credentials, email codes) | `api/runner.ts`, `src/runnerApi.ts` |
| Admin cron (routing, confirmations, auto-pause, alerts, digest) | `api/admin.ts`, `src/adminCron.ts` |
| Local runner | `runner/` |

## One-time setup (Vishwa)

1. **Vercel env**: `RUNNER_SECRET` (`openssl rand -hex 32`). Redeploy.
2. **Mac**: `git pull`, then `runner/install.sh`. The first time it copies `runner/.env.example` to `runner/.env`; paste the same `RUNNER_SECRET` there and run it again. It installs Playwright, loads the launchd job (09:50, 13:50, 19:50) and runs a dry run that fills forms but never submits.
3. **Runner Chrome profile**: the first run opens its own Chrome window (separate profile). Sign in to Google there once if you want "Sign in with Google" for tier 2.
4. **Bookmarklet**: make a bookmark whose URL is the minified line at the bottom of `docs/send-to-jamie-bookmarklet.js`. Click it on any LinkedIn job. The first time it asks for `INTAKE_SECRET` (kept only on jamie-mcp.vercel.app in that browser).
5. **Optional, tier 2**: set `CREDENTIAL_KEY`, `JAMIE_PORTAL_PASSWORD`, `JAMIE_PORTAL_EMAIL` and `RUNNER_TIER2=1` in Vercel, and `RUNNER_TIER2=1` in `runner/.env`. `JAMIE_PORTAL_EMAIL` must be a mailbox the server's Gmail token can read.

## Verified here

- 111 tests pass against Postgres 16, including an end-to-end runner test: Playwright drives real Chrome on a local copy of a Greenhouse-style form. Dry run fills every field with zero model calls and never submits (`finish_option` = `api`); live mode submits, reads the confirmation and logs every answer.
- The second application on the same form is a form-plan cache hit; a model answer is reused from the bank on the next job with no second call.

## Not verified (could not reach these from the build environment)

- **ATS question APIs.** Greenhouse's Job Board API returns questions with `?questions=true` (documented). Lever's and Ashby's public posting APIs do not expose the application form, so those forms are read in the page. Field shapes on live Greenhouse boards may differ from the test fixture.
- **Bot checks.** Whether Greenhouse, Lever or Ashby show challenges to a Playwright-driven Chrome is not measured. The runner uses real Chrome, a persistent profile, a visible window and 45 to 120 seconds between jobs, and parks any job that shows a challenge.
- **Real forms.** Greenhouse's newer boards use searchable dropdowns (comboboxes). The runner picks only an option whose text matches exactly, otherwise it passes the job to Claude. Ashby's yes/no buttons are not form fields to the kit, so Ashby jobs with them go to Claude for now.
- **launchd after sleep.** `man launchd.plist`: a `StartCalendarInterval` job missed while the Mac sleeps runs once on wake. A Mac that is off does not catch up; the missed-run alert covers that.
- **Volume flags.** How often LinkedIn or an ATS flags 45 applications a day is not measured.
- **Tier 2 portals.** Sign-in, account creation and email codes are written generically and unit-tested, but not run against a live Workday, iCIMS or Taleo portal. They are off by default.
- **Two mailboxes.** Applications carry vishwamehta1029@gmail.com (brain fact 24); the server's Gmail token is the sending inbox, vishwamehta1011@gmail.com, and on Dec 11, 2026 that inbox had no mail addressed to 1029 (no forwarding). The server now reads every application mailbox it has a token for: `GMAIL_APPLY_REFRESH_TOKEN` (read-only, for 1029) first, then the sending inbox. Either add that token or forward 1029 to 1011 in Gmail. Until one is done, confirmations and portal codes for new applications are not seen; the digest says so and the confirmation auto-pause stays off.
