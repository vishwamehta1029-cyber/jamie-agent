#!/usr/bin/env bash
# One-time setup for scripts/scrape_linkedin_saved.py on macOS or Linux. Safe to re-run.
#   bash scripts/setup_linkedin_scraper.sh
# 1. Creates .venv and installs Playwright + Chromium.
# 2. Adds INTAKE_URL / INTAKE_SECRET to .env (the secret is typed by you, hidden, never printed).
# 3. Opens a browser so you can sign in to LinkedIn once.
# 4. Runs once for real, so your 'jamie' saved jobs reach Jamie right away.
# 5. Schedules it every 2 hours: a launchd agent on macOS (it can open the browser window; cron cannot),
#    crontab on Linux. Re-running replaces the old schedule.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
PY="$REPO/.venv/bin/python"
ENV_FILE="$REPO/.env"
CRON_LINE="17 */2 * * * cd \"$REPO\" && \"$PY\" scripts/scrape_linkedin_saved.py >> \"$REPO/logs/cron.out\" 2>&1"

step() { printf '\n\033[1m==> %s\033[0m\n' "$1"; }

step "1/5 Python environment"
command -v python3 >/dev/null || { echo "python3 not found. Install it (https://www.python.org/downloads/) and re-run."; exit 1; }
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' || { echo "Python 3.9+ needed (found $(python3 --version))."; exit 1; }
[ -x "$PY" ] || python3 -m venv .venv
"$PY" -m pip install -q --upgrade pip
"$PY" -m pip install -q -r scripts/requirements.txt
"$PY" -m playwright install chromium
mkdir -p logs
echo "OK"

step "2/5 .env"
touch "$ENV_FILE"
grep -q '^INTAKE_URL=' "$ENV_FILE" || echo 'INTAKE_URL=https://jamie-mcp.vercel.app/api/intake' >> "$ENV_FILE"
if grep -Eq '^INTAKE_SECRET=.{32,}' "$ENV_FILE"; then
  echo "INTAKE_SECRET already set."
else
  echo "Paste INTAKE_SECRET (the same value as in Vercel). Input is hidden; press Enter when done."
  read -rs SECRET; echo
  if [ "${#SECRET}" -lt 32 ]; then echo "That is shorter than 32 characters; the endpoint would refuse it. Re-run when you have it."; exit 1; fi
  grep -v '^INTAKE_SECRET=' "$ENV_FILE" > "$ENV_FILE.tmp" || true
  printf 'INTAKE_SECRET=%s\n' "$SECRET" >> "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"
  unset SECRET
  echo "Saved to .env (gitignored)."
fi
chmod 600 "$ENV_FILE"

step "3/5 LinkedIn sign-in (a browser window opens; it closes by itself once you're in)"
"$PY" scripts/scrape_linkedin_saved.py --login

step "4/5 First real run: sending your 'jamie' saved jobs to Jamie now"
echo "A browser window opens while it runs: LinkedIn signs out hidden (headless) browsers."
"$PY" scripts/scrape_linkedin_saved.py || echo "First run failed; see logs/scrape_linkedin_saved.log (the schedule below is still set up)."

step "5/5 Schedule every 2 hours"
# Drop any older crontab entry for this script (macOS cron cannot open the browser window).
if crontab -l 2>/dev/null | grep -Fq "scripts/scrape_linkedin_saved.py"; then
  ( crontab -l 2>/dev/null | grep -vF "scripts/scrape_linkedin_saved.py" || true ) | crontab -
  echo "Removed the old crontab entry."
fi
if [ "$(uname)" = "Darwin" ]; then
  LABEL="com.jamie.linkedin-saved"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PY</string>
    <string>$REPO/scripts/scrape_linkedin_saved.py</string>
  </array>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>StartInterval</key><integer>7200</integer>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$REPO/logs/launchd.out</string>
  <key>StandardErrorPath</key><string>$REPO/logs/launchd.out</string>
</dict>
</plist>
PLISTEOF
  launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "Scheduled with launchd ($PLIST): every 2 hours while you're logged in; a run missed during sleep happens on wake."
  echo "Remove later with: launchctl bootout gui/\$(id -u) $PLIST && rm $PLIST"
else
  ( crontab -l 2>/dev/null || true; echo "$CRON_LINE" ) | crontab -
  echo "Added: $CRON_LINE"
  echo "Remove later with: crontab -l | grep -v scrape_linkedin_saved | crontab -"
fi

printf '\nDone. Logs: %s/logs/scrape_linkedin_saved.log\n' "$REPO"
