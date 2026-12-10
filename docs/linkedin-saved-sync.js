// Sync Saved Jobs: run on your signed-in LinkedIn Saved jobs page, in the browser's DevTools console.
//   1. Open https://www.linkedin.com/my-items/saved-jobs/ (the "Saved" tab, not Applied/In progress/Archived).
//   2. Open DevTools (Cmd+Option+J on Mac, Ctrl+Shift+J on Windows) > Console, paste this whole file, press Enter.
//   3. Paste INTAKE_SECRET when asked. It is kept only in this tab's memory and sent only to ENDPOINT.
// It reads job cards on the Saved tab only (title, company, location, LinkedIn job id), walks the Next pages,
// and POSTs them to Jamie. Nothing is clicked except LinkedIn's own pagination. Nothing is sent anywhere else.
// If LinkedIn's page security policy blocks the request, the JSON is copied to your clipboard instead; send it with:
//   pbpaste | curl -sS -X POST https://jamie-mcp.vercel.app/api/intake -H "Authorization: Bearer $INTAKE_SECRET" -H "content-type: application/json" --data-binary @-
(async () => {
  const ENDPOINT = "https://jamie-mcp.vercel.app/api/intake";
  const MAX_PAGES = 20;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const url = new URL(location.href);
  if (!/\/my-items\/saved-jobs\/?/.test(url.pathname)) return alert("Open https://www.linkedin.com/my-items/saved-jobs/ (Saved tab) first.");
  const tab = (url.searchParams.get("cardType") || "SAVED").toUpperCase();
  if (tab !== "SAVED") return alert(`This is the ${tab} tab. Switch to Saved and run again.`);

  const jobs = new Map();
  const readPage = () => {
    for (const a of document.querySelectorAll('a[href*="/jobs/view/"]')) {
      const id = a.href.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/)?.[1];
      if (!id || jobs.has(id)) continue;
      const card = a.closest("li") || a.closest("[data-chameleon-result-urn]") || a.parentElement;
      const lines = (card?.innerText || a.innerText).split("\n").map((s) => s.trim()).filter(Boolean)
        .filter((s) => !/^(Promoted|Easy Apply|Actively recruiting|Applied|Viewed|Save|Saved|Posted .*|\d+ (?:day|week|month|hour)s? ago|Reposted .*)$/i.test(s));
      const title = (a.innerText || lines[0] || "").split("\n")[0].replace(/, Verified$/i, "").trim();
      const rest = lines.filter((s) => s !== title);
      if (!title || !rest[0]) continue;
      jobs.set(id, { job_id: id, url: `https://www.linkedin.com/jobs/view/${id}/`, title, company: rest[0], location: rest[1] || null, tab: "Saved" });
    }
  };

  for (let page = 1; page <= MAX_PAGES; page++) {
    readPage();
    const next = [...document.querySelectorAll("button")].find((b) => /^next$/i.test(b.getAttribute("aria-label") || b.innerText.trim()) && !b.disabled);
    if (!next) break;
    next.click();
    await sleep(2500);
  }
  const payload = { source: "linkedin_saved", jobs: [...jobs.values()] };
  console.log(`Found ${payload.jobs.length} saved jobs`, payload.jobs);
  if (!payload.jobs.length) return alert("No saved job cards found. LinkedIn may have changed its page; send the console output to Jamie.");

  const secret = prompt(`Found ${payload.jobs.length} saved jobs. Paste INTAKE_SECRET to send them to Jamie:`);
  if (!secret) return;
  try {
    const r = await fetch(ENDPOINT, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(payload) });
    const out = await r.json();
    console.log("Jamie intake:", r.status, out);
    alert(r.ok ? `Sent. New: ${out.inserted}, already known: ${out.already_known}, rejected: ${out.rejected.length}` : `Intake refused (HTTP ${r.status}): ${out.error}`);
  } catch (e) {
    try { copy(JSON.stringify(payload)); } catch { /* copy() exists only in DevTools */ }
    alert("The browser blocked the request (LinkedIn's security policy). The JSON is on your clipboard: send it with the curl command at the top of this file.");
  }
})();
