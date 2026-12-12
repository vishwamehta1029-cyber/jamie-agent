// "Send to Jamie" bookmarklet: on any LinkedIn job page, one click queues the job for Administrator and Postman
// at save time, so the tracker scan becomes a fallback. Make a bookmark whose URL is the single line below
// (starting with javascript:). It reads the open job (id, title, company, location, description) and opens
// https://jamie-mcp.vercel.app/send-to-jamie.html with the job in the URL fragment; that page posts it to /api/intake.
// LinkedIn's page never sees INTAKE_SECRET, and LinkedIn's security policy can't block the request.
//
// Readable source:
(() => {
  const id = (location.href.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/) || location.href.match(/currentJobId=(\d{6,})/) || [])[1];
  if (!id) return alert("Open a LinkedIn job first.");
  const t = (sel) => (document.querySelector(sel)?.innerText || "").trim();
  const title = t(".job-details-jobs-unified-top-card__job-title h1, .t-24.job-details-jobs-unified-top-card__job-title, h1");
  const company = t(".job-details-jobs-unified-top-card__company-name a, .job-details-jobs-unified-top-card__company-name, a[href*='/company/']");
  const location_ = (t(".job-details-jobs-unified-top-card__primary-description-container, .job-details-jobs-unified-top-card__tertiary-description-container").split("·")[0] || "").trim();
  const description = t("#job-details, .jobs-description__content, .jobs-box__html-content").slice(0, 20000);
  if (!title || !company) return alert("Couldn't read the title or company on this page.");
  const job = { job_id: id, url: `https://www.linkedin.com/jobs/view/${id}/`, title, company, location: location_ || undefined, description: description || undefined };
  window.open("https://jamie-mcp.vercel.app/send-to-jamie.html#" + encodeURIComponent(JSON.stringify(job)), "jamie", "width=460,height=260");
})();
// Bookmark URL (minified, same code):
// javascript:(()=>{const id=(location.href.match(/\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/)||location.href.match(/currentJobId=(\d{6,})/)||[])[1];if(!id)return alert("Open a LinkedIn job first.");const t=s=>(document.querySelector(s)?.innerText||"").trim();const title=t(".job-details-jobs-unified-top-card__job-title h1, .t-24.job-details-jobs-unified-top-card__job-title, h1");const company=t(".job-details-jobs-unified-top-card__company-name a, .job-details-jobs-unified-top-card__company-name, a[href*='/company/']");const loc=(t(".job-details-jobs-unified-top-card__primary-description-container, .job-details-jobs-unified-top-card__tertiary-description-container").split("·")[0]||"").trim();const description=t("#job-details, .jobs-description__content, .jobs-box__html-content").slice(0,20000);if(!title||!company)return alert("Couldn't read the title or company on this page.");const job={job_id:id,url:`https://www.linkedin.com/jobs/view/${id}/`,title,company,location:loc||undefined,description:description||undefined};window.open("https://jamie-mcp.vercel.app/send-to-jamie.html#"+encodeURIComponent(JSON.stringify(job)),"jamie","width=460,height=260")})();
