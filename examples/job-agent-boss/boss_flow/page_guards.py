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

    hard: list[str] = []
    soft: list[str] = []

    # Hard: actual login / passport / captcha walls
    if any(h in url for h in ("/web/user/", "/web/passport/", "/security.html", "/security?")):
        hard.append(f"url_hint:{url[:180]}")
    if any(h in title for h in S.LOGIN_TITLE_HINTS) or "注册登录" in title:
        hard.append(f"login_title:{title}")
    if "验证码登录" in body_snip or "APP扫码登录" in body_snip:
        hard.append("login_wall")
    if any(h in body_snip for h in S.CAPTCHA_TEXT_HINTS):
        hard.append("captcha_or_security_text")

    # Soft: BOSS often appends _security_check= on geek pages even when content renders
    if "_security_check" in url and not hard:
        soft.append("url_security_check_param")

    job_cards = 0
    try:
        job_cards = await page.locator(S.JOB_CARD).count()
    except Exception:  # noqa: BLE001
        job_cards = 0

    logged_in_hint = False
    try:
        # geek chat entry or avatar usually present when logged in
        if await page.locator("a[href*='/web/geek/chat']").count() > 0:
            logged_in_hint = True
        if "登录/注册" in body_snip[:200] and not logged_in_hint:
            soft.append("header_shows_login_register")
    except Exception:  # noqa: BLE001
        pass

    blocked = bool(hard)
    return {
        "url": url,
        "title": title,
        "blocked": blocked,
        "reasons": hard,
        "soft_reasons": soft,
        "job_cards": job_cards,
        "logged_in_hint": logged_in_hint,
        "body_snip": body_snip[:240],
    }
