"""Detect login walls / security checks. No bypass attempts."""

from __future__ import annotations

from playwright.async_api import Page

from . import selectors as S


async def diagnose_page(page: Page) -> dict:
    url = page.url or ""
    title = ""
    try:
        title = await page.title()
    except Exception:  # noqa: BLE001
        title = ""
    body_snip = ""
    try:
        body_snip = (await page.inner_text("body"))[:500]
    except Exception:  # noqa: BLE001
        body_snip = ""

    reasons: list[str] = []
    if any(h in url for h in S.SECURITY_URL_HINTS):
        reasons.append(f"url_hint:{url[:180]}")
    if any(h in title for h in S.LOGIN_TITLE_HINTS):
        reasons.append(f"login_title:{title}")
    if any(h in body_snip for h in S.CAPTCHA_TEXT_HINTS):
        reasons.append("captcha_or_security_text")
    if "注册登录" in title or "验证码登录" in body_snip:
        reasons.append("login_wall")

    return {
        "url": url,
        "title": title,
        "blocked": bool(reasons),
        "reasons": reasons,
        "body_snip": body_snip[:240],
    }
