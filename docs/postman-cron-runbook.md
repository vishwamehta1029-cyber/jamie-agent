# Postman cron: rollout runbook

Postman's cron sends individualized outreach for LinkedIn saved jobs, every day from 10:00 America/Los_Angeles, with your laptop closed, from the one mailbox in `GMAIL_SENDER`. It ships OFF. Nothing is sent until you set `POSTMAN_CRON_MODE=send` in Vercel and flip the database setting `postman_cron_enabled` to `true`. Unattended approval also needs a standing authorization that only you can create, from your own machine.

## Stop everything (fastest first)

1. Database: `UPDATE settings SET value = 'false' WHERE key = 'postman_cron_enabled';` (or ask Jamie: `jamie_update_settings postman_cron_enabled=false`). Read on every tick, so it takes effect on the next tick without a deploy.
2. Vercel: set `POSTMAN_CRON_MODE=disabled` (or delete it) and redeploy.
3. Vercel dashboard: Project > Settings > Cron Jobs > **Disable Cron Jobs**. This also stops Entrepreneur.
4. Revoke unattended approval: `npm run grant:revoke` (with `DATABASE_URL` set). Manually approved, opted-in campaigns can still send until step 1 or 2.

## How a tick works

Vercel calls `GET /api/postman` 45 times a day (3 entries per UTC hour, 16:00 to 06:59 UTC, so up to 10:59 PM Pacific in winter; `postman_cron_window_end_hour` decides when sending actually stops). Hobby fires each entry somewhere inside its hour. Every tick:

1. Checks `POSTMAN_CRON_MODE` and `postman_cron_enabled`. If either says no, it stops.
2. Takes the lease `postman_cron_lock` (TTL 360 s, longer than the 300 s max run). An expired lease is taken over automatically. Only the holder releases it.
3. Verifies the mailbox: the OAuth token's Gmail profile must equal `GMAIL_SENDER`.
4. Reconciles every `dispatching` row by a unique Sent-mail match on its Message-ID (`postman.<id>.<sha>@jamie-mcp.vercel.app`). It logs a match and never resends. Anything unresolved blocks all Postman sending and appears in the digest.
5. Sweeps bounces for every Postman send due at 1 h or 24 h, whatever its campaign's status. It works oldest first, in batches of 150, and each check is committed as it completes.
6. Applies `bounceStreakStop`. If the last 3 sends anywhere bounced, it suspends the standing grant (suspended, not revoked), emails you, and sends nothing.
7. Runs discovery: queued saved jobs, then Apollo, then verified contacts, then rendered emails, ending in a `review` campaign. A valid standing grant approves eligible campaigns in code.
8. Inside the window (10:00 to 20:00 Pacific), drains approved campaigns round-robin until the time budget ends.
9. On the first tick after 20:00 Pacific, sends the daily digest to `GMAIL_SENDER`.

## Limits and their precedence

All daily limits count the same window: the rolling 24 hours before now, with an in-flight `dispatching` row counted as used. This is never smaller than the Pacific-calendar-day count that `guardrailStatus` uses, so it is the stricter of the two. The first rule that says no wins:

1. `POSTMAN_CRON_MODE` (env): `disabled` does nothing, `dry-run` only reads, `send` is required to send.
2. `postman_cron_enabled` (setting, read every tick).
3. Lease `postman_cron_lock`: one tick at a time.
4. An unresolved `dispatching` row blocks every Postman send.
5. `bounceStreakStop`: stops everything and suspends the grant.
6. `templateDrift`: no cron sends.
7. Pacific send window: `postman_cron_window_start_hour` (10) to `postman_cron_window_end_hour` (20).
8. **Headroom** = min(`daily_send_limit` − all sends, `postman_gmail_daily_ceiling` − all sends, `postman_cron_daily_cap` − Postman sends, grant `daily_cap` − that grant's sends). At zero, everything is deferred. The claim statement re-checks the same limits atomically, so a send that lands between the check and the claim is counted.
9. Standing grant validity (standing campaigns only): not revoked, suspended or expired, and the template hash and `GMAIL_SENDER` are unchanged.
10. `postman_cron_companies_per_day` (20): distinct companies receiving cron sends per Pacific day. Discovery also starts at most this many companies per day.
11. `postman_cron_people_per_campaign` (20) and the grant's `per_company_cap` (20).
12. Per-person guardrails. `daily_limit`, `paused` and `company_bounce_cap` **defer**: the person stays `approved`. `no_email`, `no_mx`, `dead_end`, `no_contact` and already-contacted **skip**.
13. Canary wave, per-campaign `postman_min_gap_seconds` (20), then global spacing of `POSTMAN_SEND_DELAY_MS` (8 s) + up to `POSTMAN_SEND_JITTER_MS` (4 s).

Dry-run output shows the headroom per limit and the binding one. The digest does too.

The cron sends only `contacts.email_source = 'apollo'`, plus `'public'` when `postman_allow_public` is true. It never sends `'guessed'`.

## Rollout

Do these in order. Each step says what proves it worked.

1. **Fix Gmail first.** A prior check reported `invalid_grant`. Re-create the refresh token (scopes `gmail.send` and `gmail.readonly`), update `GMAIL_REFRESH_TOKEN` in Vercel, redeploy, and run `jamie_postman_gmail_check`. Expect `connected: true, sender: vishwamehta1011@gmail.com`. If the Google OAuth consent screen is in **Testing** status, refresh tokens expire after 7 days. Publish the app to Production, or plan to re-create the token weekly.
2. **Deploy in dry-run.** Set `POSTMAN_CRON_MODE=dry-run` and `INTAKE_SECRET`, then deploy. Leave `postman_cron_enabled` false. Call it once by hand:
   `curl -sS -H "Authorization: Bearer $CRON_SECRET" https://jamie-mcp.vercel.app/api/postman | jq '{status, mailbox, sent, would_send, headroom: .headroom.binding, blocked_by}'`
   Expect `status: "dry_run"`, `mailbox.ok: true` with the right sender, and `sent: 0`.
3. **Verify zero sends.** `SELECT count(*) FROM sends s JOIN postman_people p ON p.send_id = s.id WHERE s.sent_at > now() - interval '1 day';` should not change across dry-run ticks.
4. **One saved job through intake.** On https://www.linkedin.com/my-items/saved-jobs/ run `docs/linkedin-saved-sync.js` in the DevTools console, or send a single job:
   `curl -sS -X POST https://jamie-mcp.vercel.app/api/intake -H "Authorization: Bearer $INTAKE_SECRET" -H "content-type: application/json" -d '{"jobs":[{"job_id":"<id>","title":"<title>","company":"<company>","location":"<city, ST>"}]}'`
   Expect `inserted: 1`, and the row in `jobs` with `source = 'linkedin_saved'` and `postman_state = 'queued'`.
5. **Apollo and rendering for that job, nothing sent.** Set `postman_cron_companies_per_day = 1`, `POSTMAN_CRON_MODE=send` and `postman_cron_enabled = true`. Create **no** grant yet. The next tick builds the campaign to `review` and sends nothing, because nothing is approved. Check it with `jamie_postman_status <id>` (people, sample email, personal line) and `SELECT sum(credits) FROM apollo_usage WHERE reason LIKE 'postman%' AND created_at > now() - interval '1 day';`.
6. **One test to your own inbox.** In chat: `jamie_postman_start` (company "Postman Test", role "Test", domain gmail.com), then `jamie_postman_add_people` with yourself (location "Seattle, WA", `public_email` = your address), `jamie_postman_build`, `jamie_postman_approve`, and `jamie_postman_next` with `send_via_gmail: true`. Check the email in your inbox: thumbnail inline, resume attached, text exact.
7. **Prove deduplication.** Re-run step 4 for the same job (expect `inserted: 0, already_known: 1`, and no second campaign). Call `jamie_postman_next` again for the test campaign (expect "already contacted" or `done`, and no second email).
8. **Pilot one company.** `npm run grant:activate -- --days 3 --cap 20` locally with `DATABASE_URL`. Keep `postman_cron_companies_per_day = 1`. Watch the next ticks and that evening's digest.
9. **Cutover.** Pause the existing ChatGPT scheduled outreach task, so two senders do not share the mailbox's limits unaware of each other.
10. **Raise volume in stages,** a few days apart, while bounces stay near zero: companies per day 1 → 5 → 10 → 20, and grant `--cap` 20 → 100 → 200 → 400. Real volume also needs `daily_send_limit` (250 today, shared with Entrepreneur's ~100 a day) raised by you, and Apollo credits (see below).

## Capacity facts to plan around

- Apollo: about 1 credit per company (organization search) plus about 1 per enriched person. People search is free. With `postman_apollo_daily_credits = 150`, that covers about 6 to 7 companies of 20 people a day, not 20. Raise the setting deliberately.
- `daily_send_limit = 250` is shared with Entrepreneur. With Entrepreneur at ~100 a day, Postman gets at most ~150 until you raise it.
- Throughput per tick: about 210 s of budget with 8 to 12 s spacing, roughly 15 to 20 sends. That makes about 33 in-window ticks a day.

## Standing authorization

- `npm run grant:activate -- --days N --cap N [--per-company 20] [--variants fde,ai_engineer,gtm] [--sender you@gmail.com]`: at most 30 days, `--cap` at most `postman_cron_daily_cap`. Activating revokes any older grant.
- `npm run grant:revoke [-- --id N]`, `npm run grant:unsuspend -- --id N`, `npm run grant:status`.
- No MCP tool can create, activate or resume a grant.
- Auto-approval writes `approved_quote = "standing auth #N"` and `approval_mode = 'standing'`. A chat approval stays `'manual'`.
- A campaign qualifies only if all of these hold: it is bound to a `jobs` row with `source = 'linkedin_saved'`, every address is Apollo-verified (or public when allowed), the resume variant is allowed, and the people count is at most `per_company_cap`.
- After a bounce-streak suspension: look at the bounces. `bounceStreakStop` stays true until a later send succeeds, so the cron stays stopped until then even if you unsuspend.

## Manual approvals and the cron

Chat approval works unchanged. To let the cron drain a batch you approved in chat, pass `cron_eligible: true` to `jamie_postman_approve`. The cron then sends only its verified addresses, at most `postman_cron_people_per_campaign` of them. With `postman_require_claimed_send = true`, the legacy payload of `jamie_postman_next` and the `jamie_postman_sent` logger are refused, so every send goes through the atomic claim.
