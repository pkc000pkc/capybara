"""Job search via in-page fetch (session cookies stay in the browser)."""

from __future__ import annotations

from typing import TYPE_CHECKING
from urllib.parse import quote

from . import selectors as S
from .jobs_map import map_job
from .models import StepResult
from .page_guards import diagnose_page

if TYPE_CHECKING:
    from playwright.async_api import Page


async def search_jobs(
    page: "Page",
    *,
    query: str = "Java",
    city: str = "101010100",
    page_no: int = 1,
    page_size: int = 15,
) -> StepResult:
    target = f"{S.JOBS_URL}?query={quote(query)}&city={city}"
    # The keyword search API works from any zhipin.com page, including the homepage.
    # A direct navigation to the jobs page is sometimes interrupted and bounced home,
    # so stay put when this tab is already on BOSS.
    if "zhipin.com" not in (page.url or ""):
        try:
            await page.goto(target, wait_until="domcontentloaded")
        except Exception:
            if "zhipin.com" not in (page.url or ""):
                raise
    elif "/web/geek/jobs" not in (page.url or ""):
        try:
            await page.goto(target, wait_until="domcontentloaded", timeout=15000)
        except Exception:
            pass
    await page.wait_for_timeout(1200)
    guard = await diagnose_page(page)
    if guard["blocked"]:
        return StepResult(step="search", ok=False, detail={"guard": guard}, blocker="login_or_security_check")
    # Soft _security_check alone does not abort; continue to scrape if cards exist.

    script = """
    async ({ city, pageNo, pageSize, query }) => {
      const params = new URLSearchParams({
        page: String(pageNo),
        pageSize: String(pageSize),
        city: String(city),
        query: query || '',
        encryptExpectId: '',
        mixExpectType: '',
        expectInfo: '',
        jobType: '',
        salary: '',
        experience: '',
        degree: '',
        industry: '',
        scale: ''
      });
      const urls = [
        '/wapi/zpgeek/search/joblist.json?' + params.toString(),
        '/wapi/zpgeek/pc/recommend/job/list.json?' + params.toString(),
      ];
      const attempts = [];
      for (const url of urls) {
        try {
          const r = await fetch(url, { credentials: 'include' });
          const d = await r.json();
          attempts.push({ url: url.split('?')[0], code: d.code, msg: d.message || d.msg || null, hasList: !!(d.zpData && (d.zpData.jobList || d.zpData.list)) });
          const list = (d.zpData && (d.zpData.jobList || d.zpData.list)) || [];
          if (d.code === 0 && list.length) {
            return { ok: true, source: url.split('?')[0], jobs: list, attempts };
          }
        } catch (e) {
          attempts.push({ url: url.split('?')[0], error: String(e) });
        }
      }
      const cards = Array.from(document.querySelectorAll('li.job-card-box'));
      const domJobs = cards.map((card) => {
        const q = (sel) => { const el = card.querySelector(sel); return el ? el.textContent.trim() : ''; };
        const href = (sel) => { const el = card.querySelector(sel); return el ? el.href : ''; };
        return {
          jobName: q('.job-name'),
          salaryDesc: q('.job-salary'),
          brandName: q('.boss-name') || q('.company-name'),
          cityName: q('.company-location'),
          bossName: '',
          bossTitle: '',
          encryptJobId: (href('.job-name').match(/job_detail\\/([^./]+)/) || [])[1] || null,
          _dom: true,
        };
      });
      return { ok: domJobs.length > 0, source: 'dom', jobs: domJobs, attempts };
    }
    """
    payload = await page.evaluate(script, {"city": city, "pageNo": page_no, "pageSize": page_size, "query": query})
    jobs = [map_job(j) for j in (payload.get("jobs") or [])]
    ok = bool(jobs)
    return StepResult(
        step="search",
        ok=ok,
        detail={
            "query": query,
            "city": city,
            "source": payload.get("source"),
            "attempts": payload.get("attempts"),
            "count": len(jobs),
            "jobs": [j.to_public_dict() for j in jobs],
            "guard": guard,
            "page_url": page.url,
        },
        blocker=None if ok else "no_jobs_returned",
    )
