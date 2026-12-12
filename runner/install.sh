#!/bin/zsh
# One-time setup on the Mac: installs Playwright, writes the launchd job, loads it, and runs a dry run.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO/runner"
[ -f .env ] || { cp .env.example .env; echo "Fill RUNNER_SECRET in $REPO/runner/.env, then run this again."; exit 1; }
grep -q '^RUNNER_SECRET=.\{32,\}' .env || { echo "RUNNER_SECRET in runner/.env must be 32+ characters."; exit 1; }
npm install --silent
PLIST="$HOME/Library/LaunchAgents/com.jamie.runner.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
sed -e "s#__REPO__#$REPO#g" -e "s#__HOME__#$HOME#g" launchd/com.jamie.runner.plist > "$PLIST"
launchctl bootout "gui/$(id -u)/com.jamie.runner" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Loaded com.jamie.runner (09:50, 13:50, 19:50). Running a dry run now (fills, never submits)..."
node jamie-runner.mjs --dry-run
