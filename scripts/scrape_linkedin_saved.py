#!/usr/bin/env python3
"""
Sync ALL LinkedIn Saved Jobs to Jamie's /api/intake (auto-apply); jobs tagged "jamie" also go to Postman outreach. No LLM at runtime.

Replaces the Claude-in-Chrome scheduled task and the manual DevTools snippet
(docs/linkedin-saved-sync.js). It sends the same payload that snippet sends, which is
what api/intake.ts -> src/intake.ts -> parseIntake() (src/postmanCronRules.ts) accepts:

    POST $INTAKE_URL
    Authorization: Bearer $INTAKE_SECRET      (>= 32 chars, != CRON_SECRET, != JAMIE_SECRET)
    Content-Type: application/json
    {"source": "linkedin_saved",
     "jobs": [{"job_id": "4012345678",                 # string of >= 6 digits
               "url": "https://www.linkedin.com/jobs/view/4012345678/",
               "title": "...",                         # 1..300 chars, required
               "company": "...",                       # 1..300 chars, required
               "location": "..." | null,               # <= 300 chars
               "tab": "Saved"}]}                       # anything but "Saved" is rejected
    1..500 jobs per request. Response 200: {"ok":true,"received","inserted","already_known","rejected":[...]}

The card note/tag text is used only for the "jamie" filter. It is NOT sent: the schema has no
note field (zod would strip it), and putting it in "description" would end up in the job
description Postman reads.

SETUP (run from the repo root)
    python3 -m venv .venv
    .venv/bin/pip install -r scripts/requirements.txt          # Windows: .venv\\Scripts\\pip ...
    .venv/bin/python -m playwright install chromium
    # .env in the repo root (gitignored):
    #   INTAKE_URL=https://jamie-mcp.vercel.app/api/intake
    #   INTAKE_SECRET=<same value as INTAKE_SECRET in Vercel>
    .venv/bin/python scripts/scrape_linkedin_saved.py --login  # headed; sign in once, it closes itself
    .venv/bin/python scripts/scrape_linkedin_saved.py --dry-run  # scrape + print payload, no POST
    .venv/bin/python scripts/scrape_linkedin_saved.py          # real run (visible window; LinkedIn signs out headless browsers)

SCHEDULE EVERY 2 HOURS
  Easiest: bash scripts/setup_linkedin_scraper.sh (does setup, sign-in and scheduling).
  macOS: a launchd agent (~/Library/LaunchAgents/com.jamie.linkedin-saved.plist, StartInterval 7200).
  Not cron: the scraper opens a visible browser window, because LinkedIn signs out headless browsers,
  and macOS cron jobs cannot open windows. A run missed while the Mac sleeps happens on wake.
  Linux (crontab -e):
    17 */2 * * * cd /path/to/jamie-agent && .venv/bin/python scripts/scrape_linkedin_saved.py >> logs/cron.out 2>&1
  Windows (Command Prompt, one line; runs only while you're logged in, which a visible window needs anyway):
    schtasks /Create /TN "Jamie LinkedIn Saved Sync" /SC HOURLY /MO 2 /IT /TR "\\"C:\\path\\to\\jamie-agent\\.venv\\Scripts\\python.exe\\" \\"C:\\path\\to\\jamie-agent\\scripts\\scrape_linkedin_saved.py\\""

EXIT CODES
    0 ok (including "nothing matched")   1 config error   2 LinkedIn session expired (run --login)
    3 scrape failed / profile in use     4 intake POST failed
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import random
import re
import sys
import time
from logging.handlers import RotatingFileHandler
from pathlib import Path

import requests
from dotenv import load_dotenv
from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import Page
from playwright.sync_api import TimeoutError as PlaywrightTimeout
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
# LinkedIn moved Saved Jobs to the Job tracker in Dec 2026; the old /my-items/saved-jobs/ address redirects here.
SAVED_URL = "https://www.linkedin.com/jobs-tracker/?stage=saved"
LOGIN_URL = "https://www.linkedin.com/login"
DEFAULT_PROFILE = REPO_ROOT / ".chrome-linkedin-profile"
DEFAULT_LOG = REPO_ROOT / "logs" / "scrape_linkedin_saved.log"
DEFAULT_INTAKE_URL = "https://jamie-mcp.vercel.app/api/intake"
MAX_JOBS_PER_POST = 500  # intakeBody: jobs.max(500)
MAX_PAGES = 40

EXIT_OK, EXIT_CONFIG, EXIT_SESSION, EXIT_SCRAPE, EXIT_INTAKE = 0, 1, 2, 3, 4

log = logging.getLogger("linkedin_saved")


class SessionExpired(Exception):
    pass


# ---------------------------------------------------------------- parsing (pure, testable)

JOB_ID_RE = re.compile(r"/jobs/view/(?:[^/?#]*-)?(\d{6,})")
# Status/badge lines on a card that are never title/company/location/note.
NOISE_LINE_RE = re.compile(
    r"^(Promoted|Easy Apply|Actively recruiting|Applied|Viewed|Save|Saved|Unsave|Apply|"
    r"Posted .*|Reposted .*|\d+ (?:minute|hour|day|week|month|year)s? ago|"
    r"\d+ applicants?|Over \d+ applicants|Be an early applicant|.*school alum(?:ni)? works? here|"
    r"Your profile matches.*|Verified|with verification|Status is .*|•)$",
    re.I,
)


def clean(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip()


def parse_tracker_card(job_id: str, leaves: list[str]) -> dict | None:
    """Job tracker card (Dec 2026). Leaf texts in order:
    title, "Company · Location", "Posted 3h ago", "Connections", "Notes", <note text or "Add note">, "Apply"."""
    leaves = [clean(x) for x in leaves if clean(x)]
    if not leaves:
        return None
    title = re.sub(r"\s*\((?:Verified job|with verification)\)\s*$", "", leaves[0], flags=re.I).strip()
    company = location = None
    for x in leaves[1:]:
        if " · " in x:
            company, _, location = x.partition(" · ")
            break
    if not title or not company:
        return None
    note = ""
    if "Notes" in leaves:
        after = leaves[leaves.index("Notes") + 1 :]
        stop = next((i for i, x in enumerate(after) if re.fullmatch(r"(?:Easy )?Apply|Applied.*", x, re.I)), len(after))
        note = " | ".join(x for x in after[:stop] if x.lower() != "add note")
    return {
        "job_id": job_id,
        "title": title[:300],
        "company": company.strip()[:300],
        "location": (location or "").strip()[:300] or None,
        "note": note,
        "card_text": " | ".join(leaves),
    }


def parse_card(job_id: str, anchor_text: str, card_text: str) -> dict | None:
    """Old Saved-jobs layout (one line per field). Kept as a fallback in case LinkedIn serves it."""
    title = clean((anchor_text or "").split("\n")[0])
    title = re.sub(r",?\s*(Verified|with verification)$", "", title, flags=re.I).strip()
    lines = [clean(l) for l in (card_text or "").split("\n")]
    lines = [l for l in lines if l and not NOISE_LINE_RE.match(l)]
    if not title and lines:
        title = lines[0]
    rest = [l for l in lines if l != title and not l.startswith(title + ",")]
    if not title or not rest:
        return None
    return {
        "job_id": job_id,
        "title": title[:300],
        "company": rest[0][:300],
        "location": rest[1][:300] if len(rest) > 1 else None,
        "note": " | ".join(rest[2:]),
        "card_text": clean(card_text),
    }


def parse_raw(raw: dict) -> dict | None:
    if raw.get("leaves"):
        c = parse_tracker_card(raw["id"], raw["leaves"])
        if c:
            return c
    return parse_card(raw["id"], raw.get("anchorText", ""), raw.get("cardText", ""))


def matches_keyword(card: dict, keyword: str) -> bool:
    """Whole-word, case-insensitive match against everything on the card (note/tag text included)."""
    pat = re.compile(rf"\b{re.escape(keyword)}\b", re.I)
    if "| Notes |" in f"| {card.get('card_text', '')} |":  # Job tracker layout: the note is its own field
        return bool(pat.search(card.get("note", "")))
    return bool(pat.search(card.get("note", "")) or pat.search(card.get("card_text", "")))


def to_intake_job(card: dict, postman: bool = True, link: dict | None = None) -> dict:
    jid = card["job_id"]
    extra = {}
    if link:
        extra["apply_type"] = link.get("type")
        if link.get("url"):
            extra["apply_url"] = link["url"]
    return {
        **extra,
        "job_id": jid,
        "url": f"https://www.linkedin.com/jobs/view/{jid}/",
        "title": card["title"],
        "company": card["company"],
        "location": card["location"],
        "tab": "Saved",
        # Every saved job goes to auto-apply. Only "jamie"-tagged ones (quality applications) also go to Postman outreach.
        "postman": postman,
    }


def build_payloads(cards: list[dict], tagged_ids: set | None = None, links: dict | None = None) -> list[dict]:
    links = links or {}
    jobs = [to_intake_job(c, tagged_ids is None or c["job_id"] in tagged_ids, links.get(c["job_id"])) for c in cards]
    return [
        {"source": "linkedin_saved", "jobs": jobs[i : i + MAX_JOBS_PER_POST]}
        for i in range(0, len(jobs), MAX_JOBS_PER_POST)
    ]


# ---------------------------------------------------------------- browser

# Runs in the page: raw text per job card. Parsing happens in Python (parse_card).
READ_CARDS_JS = r"""
() => {
  const idOf = (h) => (h.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/) || [])[1];
  // The card is the largest ancestor of the job link that still contains only this one job.
  const cardOf = (a) => {
    let c = a;
    while (c.parentElement && c.parentElement !== document.body) {
      const ids = new Set([...c.parentElement.querySelectorAll('a[href*="/jobs/view/"]')].map((x) => idOf(x.href)));
      if (ids.size > 1) break;
      c = c.parentElement;
    }
    return c;
  };
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/jobs/view/"]')) {
    const id = idOf(a.href);
    if (!id || seen.has(id) || !(a.innerText || "").trim()) continue;
    seen.add(id);
    const card = cardOf(a);
    const leaves = [...card.querySelectorAll("*")]
      .filter((e) => e.children.length === 0 && (e.textContent || "").trim())
      .map((e) => e.textContent.trim());
    out.push({ id, anchorText: a.innerText || "", cardText: card.innerText || "", leaves });
  }
  return out;
}
"""

NEXT_BUTTON_JS = r"""
() => {
  const b = [...document.querySelectorAll("button")].find(
    (b) => /^next$/i.test((b.getAttribute("aria-label") || b.innerText || "").trim()) && !b.disabled);
  if (!b) return false;
  b.scrollIntoView({ block: "center" });
  b.click();
  return true;
}
"""


def human_pause(lo: float, hi: float) -> None:
    time.sleep(random.uniform(lo, hi))


def is_logged_out(page: Page) -> bool:
    url = page.url
    if re.search(r"linkedin\.com/(login|checkpoint|authwall|uas/|signup)", url):
        return True
    try:
        return page.locator("form.login__form, input#username, input[name='session_key']").count() > 0
    except PlaywrightError:
        return False


def launch(pw, profile: Path, headless: bool, channel: str):
    profile.mkdir(parents=True, exist_ok=True)
    kwargs = dict(
        user_data_dir=str(profile),
        headless=headless,
        viewport={"width": 1366, "height": 900},
        locale="en-US",
    )
    if channel and channel != "chromium":
        kwargs["channel"] = channel
    try:
        return pw.chromium.launch_persistent_context(**kwargs)
    except PlaywrightError as e:
        msg = str(e)
        if "ProcessSingleton" in msg or "SingletonLock" in msg or "already in use" in msg:
            raise RuntimeError(
                f"Browser profile {profile} is in use (another run, or a --login window still open)."
            ) from e
        raise


def do_login(profile: Path, channel: str, timeout_min: int) -> int:
    with sync_playwright() as pw:
        ctx = launch(pw, profile, headless=False, channel=channel)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(LOGIN_URL, wait_until="domcontentloaded")
        log.info("Sign in to LinkedIn in the opened window (2FA is fine). Waiting up to %d min...", timeout_min)
        deadline = time.time() + timeout_min * 60
        while time.time() < deadline:
            cookies = {c["name"] for c in ctx.cookies("https://www.linkedin.com")}
            if "li_at" in cookies and not is_logged_out(page):
                break
            time.sleep(2)
        else:
            log.error("Timed out waiting for sign-in.")
            ctx.close()
            return EXIT_SESSION
        page.goto(SAVED_URL, wait_until="domcontentloaded")
        human_pause(2, 3)
        ok = not is_logged_out(page)
        ctx.close()
    if ok:
        log.info("Signed in. Session saved to %s.", profile)
        return EXIT_OK
    log.error("Sign-in did not stick (LinkedIn sent the saved-jobs page back to login).")
    return EXIT_SESSION


def scroll_page(page: Page, collected: dict[str, dict]) -> None:
    """Scroll down in human-ish steps, reading cards after each step (LinkedIn renders lazily)."""
    last_height, stalls = 0, 0
    for _ in range(30):
        for raw in page.evaluate(READ_CARDS_JS):
            if raw["id"] not in collected:
                collected[raw["id"]] = raw
        page.mouse.wheel(0, random.randint(450, 900))
        human_pause(0.8, 2.2)
        height = page.evaluate("() => document.scrollingElement.scrollHeight")
        at_bottom = page.evaluate(
            "() => window.innerHeight + window.scrollY >= document.scrollingElement.scrollHeight - 20"
        )
        if at_bottom and height == last_height:
            stalls += 1
            if stalls >= 2:
                break
        else:
            stalls = 0
        last_height = height
    for raw in page.evaluate(READ_CARDS_JS):
        collected.setdefault(raw["id"], raw)


def scrape(profile: Path, headless: bool, channel: str, max_pages: int, dump: Path | None) -> list[dict]:
    collected: dict[str, dict] = {}
    with sync_playwright() as pw:
        ctx = launch(pw, profile, headless=headless, channel=channel)
        try:
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.set_default_timeout(30_000)
            page.goto(SAVED_URL, wait_until="domcontentloaded")
            human_pause(2.5, 4.5)
            if is_logged_out(page):
                raise SessionExpired(page.url)
            if not re.search(r"/(jobs-tracker|my-items/saved-jobs)", page.url):
                raise RuntimeError(f"Unexpected page after navigation: {page.url}")
            tab = re.search(r"[?&](?:stage|cardType)=([A-Za-z_]+)", page.url)
            if tab and tab.group(1).upper() != "SAVED":
                raise RuntimeError(f"Landed on the {tab.group(1)} list, not Saved.")
            try:
                page.wait_for_selector('a[href*="/jobs/view/"]', timeout=20_000)
            except PlaywrightTimeout:
                if is_logged_out(page):
                    raise SessionExpired(page.url)
                log.warning("No job cards appeared (empty Saved list, or LinkedIn changed its page).")

            for page_no in range(1, max_pages + 1):
                before = len(collected)
                scroll_page(page, collected)
                log.info("Page %d: %d new cards (total %d)", page_no, len(collected) - before, len(collected))
                first_href = page.evaluate(
                    "() => (document.querySelector('a[href*=\"/jobs/view/\"]') || {}).href || ''"
                )
                if not page.evaluate(NEXT_BUTTON_JS):
                    break
                try:  # wait until the list actually changes
                    page.wait_for_function(
                        "(h) => ((document.querySelector('a[href*=\"/jobs/view/\"]') || {}).href || '') !== h",
                        arg=first_href,
                        timeout=15_000,
                    )
                except PlaywrightTimeout:
                    log.warning("Next page did not load; stopping pagination.")
                    break
                human_pause(2.0, 4.5)
                if is_logged_out(page):
                    raise SessionExpired(page.url)

            if dump:
                dump.parent.mkdir(parents=True, exist_ok=True)
                dump.write_text(json.dumps(list(collected.values()), indent=2), encoding="utf-8")
                page.screenshot(path=str(dump.with_suffix(".png")), full_page=True)
                log.info("Raw cards dumped to %s", dump)
        finally:
            ctx.close()
    return list(collected.values())


# ---------------------------------------------------------------- intake

def post_intake(url: str, secret: str, payload: dict, retries: int = 3) -> tuple[int, dict | str]:
    headers = {"Authorization": f"Bearer {secret}", "Content-Type": "application/json"}
    for attempt in range(1, retries + 1):
        try:
            r = requests.post(url, headers=headers, data=json.dumps(payload), timeout=60)
        except requests.RequestException as e:
            log.warning("Intake request failed (attempt %d/%d): %s", attempt, retries, e)
        else:
            try:
                body: dict | str = r.json()
            except ValueError:
                body = r.text[:500]
            if r.status_code < 500:
                return r.status_code, body
            log.warning("Intake HTTP %d (attempt %d/%d): %s", r.status_code, attempt, retries, body)
        if attempt < retries:
            time.sleep(5 * attempt)
    return 0, "no successful response after retries"


# ---------------------------------------------------------------- main

def setup_logging(log_file: Path, verbose: bool) -> None:
    log.setLevel(logging.DEBUG if verbose else logging.INFO)
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
    out = logging.StreamHandler(sys.stdout)
    out.setFormatter(fmt)
    log.addHandler(out)
    log_file.parent.mkdir(parents=True, exist_ok=True)
    fh = RotatingFileHandler(log_file, maxBytes=1_000_000, backupCount=3, encoding="utf-8")
    fh.setFormatter(fmt)
    log.addHandler(fh)


# ---------------------------------------------------------------- real apply links (Dec 2026)

LINKS_FILE = REPO_ROOT / "logs" / "linkedin_apply_links.json"
MAX_RESOLVE_PER_RUN = 40

APPLY_BUTTON_JS = r"""
() => {
  const els = [...document.querySelectorAll('button, a')];
  const label = (e) => (e.getAttribute('aria-label') || e.innerText || '').trim();
  const main = document.querySelector('.jobs-apply-button--top-card, .jobs-s-apply, .job-details-jobs-unified-top-card__container--two-pane') || document;
  const inMain = [...main.querySelectorAll('button, a')];
  const pick = (list) => list.find((e) => /^(easy apply|apply on company website|apply)\b/i.test(label(e)));
  const b = pick(inMain) || pick(els);
  if (!b) {
    const t = document.body.innerText || '';
    return /no longer accepting applications/i.test(t) ? 'closed' : 'none';
  }
  if (/easy apply/i.test(label(b))) return 'easy_apply';
  // Never click: clicking "Apply on company website" makes LinkedIn move the job from Saved to In Progress.
  // The link carries its destination: https://www.linkedin.com/safety/go/?url=<destination>
  const href = b.href || '';
  let dest = '';
  try { const u = new URL(href); dest = u.searchParams.get('url') || (u.hostname.endsWith('linkedin.com') ? '' : href); } catch (e) {}
  return 'external ' + dest;
}
"""


def load_links(path: Path = LINKS_FILE) -> dict:
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def resolve_apply_links(profile: Path, headless: bool, channel: str, ids: list[str]) -> dict[str, dict]:
    """Open each job and read where its Apply button goes: Easy Apply, or the employer's own page.
    The button is never clicked (LinkedIn would move the job to In Progress): its link's destination is opened
    directly in a separate tab to follow redirects (ad trackers, careers pages). Nothing is filled or submitted."""
    found: dict[str, dict] = {}
    if not ids:
        return found
    with sync_playwright() as pw:
        ctx = launch(pw, profile, headless=headless, channel=channel)
        try:
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            page.set_default_timeout(20_000)
            for jid in ids[:MAX_RESOLVE_PER_RUN]:
                try:
                    page.goto(f"https://www.linkedin.com/jobs/view/{jid}/", wait_until="domcontentloaded")
                    human_pause(2.0, 3.5)
                    if is_logged_out(page):
                        raise SessionExpired(page.url)
                    kind = page.evaluate(APPLY_BUTTON_JS)
                    if kind.startswith("external"):
                        dest = kind[len("external"):].strip()
                        url = ""
                        if dest.startswith("http"):
                            probe = ctx.new_page()
                            try:
                                probe.goto(dest, wait_until="domcontentloaded", timeout=20_000)
                                try:
                                    probe.wait_for_load_state("networkidle", timeout=6_000)
                                except PlaywrightTimeout:
                                    pass
                                url = probe.url
                            except (PlaywrightError, PlaywrightTimeout):
                                url = dest
                            finally:
                                probe.close()
                        ok = url.startswith("https://") and "linkedin.com" not in url
                        found[jid] = {"type": "external" if ok else "unknown", "url": url if ok else None}
                    else:
                        found[jid] = {"type": kind if kind in ("easy_apply", "closed") else "unknown", "url": None}
                    log.info("  apply link %s: %s %s", jid, found[jid]["type"], (found[jid]["url"] or "")[:90])
                except SessionExpired:
                    raise
                except (PlaywrightError, PlaywrightTimeout) as e:
                    log.warning("  apply link %s: failed (%s)", jid, str(e).splitlines()[0][:120])
                human_pause(1.5, 3.0)
        finally:
            ctx.close()
    return found


BACKLOG_FILE = REPO_ROOT / "logs" / "linkedin_backlog_ids.json"
BASELINE_FILE = REPO_ROOT / "logs" / "linkedin_baseline_today"


def apply_backlog(cards: list[dict], backlog_file: Path = BACKLOG_FILE, baseline_file: Path = BASELINE_FILE) -> list[dict]:
    """Vishwa (Dec 15 2026): apply only to jobs saved from today onward. Jobs saved before then are a backlog that
    is never sent. One-time baseline: baseline_file holds N, the number of jobs she saved today; the Saved list is
    newest-saved first, so every card after the first N is backlog. The ids are kept in backlog_file and the
    baseline file is removed. Without either file nothing is filtered."""
    backlog: set[str] = set()
    if backlog_file.exists():
        backlog = set(json.loads(backlog_file.read_text()))
    elif baseline_file.exists():
        n = int(baseline_file.read_text().strip())
        today, older = cards[:n], cards[n:]
        backlog = {c["job_id"] for c in older}
        backlog_file.write_text(json.dumps(sorted(backlog)))
        baseline_file.unlink()
        log.info("Baseline: %d saved today, %d older saves marked backlog (never applied).", len(today), len(backlog))
        if today:
            log.info("  last of today: %s | %s @ %s", today[-1]["job_id"], today[-1]["title"], today[-1]["company"])
        if older:
            log.info("  first backlog: %s | %s @ %s", older[0]["job_id"], older[0]["title"], older[0]["company"])
    return [c for c in cards if c["job_id"] not in backlog]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Sync 'jamie'-tagged LinkedIn Saved Jobs to /api/intake.")
    ap.add_argument("--login", action="store_true", help="open a headed browser and wait for you to sign in")
    ap.add_argument("--headless", action="store_true",
                    help="hide the browser window (LinkedIn signs headless browsers out, so the default is a visible window)")
    ap.add_argument("--headed", action="store_true", help=argparse.SUPPRESS)  # old flag; visible is now the default
    ap.add_argument("--dry-run", action="store_true", help="scrape and print the payload; do not POST")
    ap.add_argument("--keyword", default="jamie", help='filter word (default "jamie")')
    ap.add_argument("--profile", type=Path, default=DEFAULT_PROFILE, help="persistent browser profile dir")
    ap.add_argument("--channel", default="chromium", help='"chromium" (bundled, default) or "chrome" (installed Chrome)')
    ap.add_argument("--max-pages", type=int, default=MAX_PAGES)
    ap.add_argument("--env-file", type=Path, default=REPO_ROOT / ".env")
    ap.add_argument("--log-file", type=Path, default=DEFAULT_LOG)
    ap.add_argument("--dump", type=Path, help="write raw card text (+ screenshot) here, for debugging selectors")
    ap.add_argument("--login-timeout", type=int, default=10, help="minutes to wait in --login (default 10)")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)

    setup_logging(args.log_file, args.verbose)
    load_dotenv(args.env_file)

    try:
        if args.login:
            return do_login(args.profile, args.channel, args.login_timeout)

        intake_url = os.getenv("INTAKE_URL") or DEFAULT_INTAKE_URL
        secret = os.getenv("INTAKE_SECRET", "")
        if not args.dry_run:
            if len(secret) < 32:
                log.error("INTAKE_SECRET missing or shorter than 32 chars in %s (the endpoint would return 401).", args.env_file)
                return EXIT_CONFIG
            if not intake_url.startswith("https://"):
                log.error("INTAKE_URL must be https:// (got %r).", intake_url)
                return EXIT_CONFIG

        started = time.time()
        try:
            raw_cards = scrape(args.profile, args.headless, args.channel, args.max_pages, args.dump)
        except SessionExpired as e:
            log.error("LinkedIn session expired or signed out (landed on %s). Run: scripts/scrape_linkedin_saved.py --login", e)
            return EXIT_SESSION
        except (RuntimeError, PlaywrightError) as e:
            log.error("Scrape failed: %s", e)
            return EXIT_SCRAPE

        cards, unparsed = [], 0
        for raw in raw_cards:
            c = parse_raw(raw)
            if c:
                cards.append(c)
            else:
                unparsed += 1
                log.debug("Could not parse card %s: %r", raw["id"], raw.get("cardText", "")[:200])
        cards = apply_backlog(cards)
        matched = [c for c in cards if matches_keyword(c, args.keyword)]

        log.info(
            "Scanned %d cards (%d unparseable); %d matched %r in %.0fs",
            len(raw_cards), unparsed, len(matched), args.keyword, time.time() - started,
        )
        for c in matched:
            log.info("  match %s | %s @ %s | note: %s", c["job_id"], c["title"], c["company"], c["note"] or "-")

        if not cards:
            log.info("Nothing to send (the endpoint requires at least 1 job).")
            return EXIT_OK

        # Where each job's Apply button really goes. Cached by job id, so each job is opened once, ever.
        links = load_links()
        todo = [c["job_id"] for c in cards if c["job_id"] not in links or links[c["job_id"]].get("type") == "unknown"]
        if todo:
            log.info("Reading the Apply button on %d job(s)", min(len(todo), MAX_RESOLVE_PER_RUN))
            try:
                links.update(resolve_apply_links(args.profile, args.headless, args.channel, todo))
            except SessionExpired as e:
                log.error("LinkedIn signed out while reading Apply buttons (%s); sending without them.", e)
            if not args.dry_run:
                LINKS_FILE.parent.mkdir(parents=True, exist_ok=True)
                LINKS_FILE.write_text(json.dumps(links, indent=1))

        # All saved jobs feed auto-apply; the keyword match only decides Postman outreach.
        payloads = build_payloads(cards, {c["job_id"] for c in matched}, links)
        log.info("Sending %d saved jobs (%d tagged %r for Postman)", len(cards), len(matched), args.keyword)
        if args.dry_run:
            print(json.dumps(payloads, indent=2))
            return EXIT_OK

        failed = False
        for i, payload in enumerate(payloads, 1):
            status, body = post_intake(intake_url, secret, payload)
            log.info("Intake response %d/%d: HTTP %s %s", i, len(payloads), status or "-", json.dumps(body) if isinstance(body, dict) else body)
            if status == 401:
                log.error("401: INTAKE_SECRET in .env does not match the one deployed (or the deployed one is < 32 chars / reused).")
            if status != 200:
                failed = True
        return EXIT_INTAKE if failed else EXIT_OK
    except Exception:  # last-resort: never die silently under cron
        log.exception("Unexpected error")
        return EXIT_SCRAPE


if __name__ == "__main__":
    sys.exit(main())
