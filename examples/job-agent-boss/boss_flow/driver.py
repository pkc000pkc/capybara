"""Browser attach / launch helpers (Playwright CDP). Never logs secrets."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Literal
from urllib.request import urlopen

from playwright.async_api import Browser, BrowserContext, Page, Playwright, async_playwright

Mode = Literal["connect", "launch"]


@dataclass
class Session:
    playwright: Playwright
    browser: Browser
    context: BrowserContext
    page: Page
    mode: Mode
    endpoint: str | None = None

    async def close(self) -> None:
        # In connect mode, do not close the user's browser — only disconnect.
        if self.mode == "connect":
            await self.playwright.stop()
            return
        await self.context.close()
        await self.browser.close()
        await self.playwright.stop()


def probe_cdp(endpoint: str = "http://127.0.0.1:9222", timeout_s: float = 2.0) -> dict[str, Any]:
    """Return whether a CDP HTTP endpoint answers /json/version (no secrets)."""
    url = endpoint.rstrip("/") + "/json/version"
    try:
        with urlopen(url, timeout=timeout_s) as resp:
            raw = resp.read(4096)
        data = json.loads(raw.decode("utf-8", errors="replace"))
        return {
            "ok": True,
            "endpoint": endpoint,
            "browser": data.get("Browser"),
            "webSocketDebuggerUrl_present": bool(data.get("webSocketDebuggerUrl")),
            # intentionally omit webSocketDebuggerUrl value
        }
    except Exception as exc:  # noqa: BLE001 — probe must never raise
        return {"ok": False, "endpoint": endpoint, "error_type": type(exc).__name__, "error": str(exc)[:200]}


async def connect_cdp(endpoint: str = "http://127.0.0.1:9222") -> Session:
    pw = await async_playwright().start()
    browser = await pw.chromium.connect_over_cdp(endpoint)
    if browser.contexts:
        context = browser.contexts[0]
    else:
        context = await browser.new_context()
    page = context.pages[0] if context.pages else await context.new_page()
    return Session(playwright=pw, browser=browser, context=context, page=page, mode="connect", endpoint=endpoint)


async def launch_edge(user_data_dir: str | None = None, channel: str = "msedge", headless: bool = False) -> Session:
    pw = await async_playwright().start()
    if user_data_dir:
        context = await pw.chromium.launch_persistent_context(
            user_data_dir,
            channel=channel,
            headless=headless,
            args=["--disable-blink-features=AutomationControlled"],
        )
        page = context.pages[0] if context.pages else await context.new_page()
        browser = context.browser
        if browser is None:
            # Persistent context may expose browser=None; wrap via a tiny shim using context only.
            class _BrowserShim:
                contexts = [context]
            browser = _BrowserShim()  # type: ignore[assignment]
        return Session(playwright=pw, browser=browser, context=context, page=page, mode="launch")
    browser = await pw.chromium.launch(channel=channel, headless=headless)
    context = await browser.new_context()
    page = await context.new_page()
    return Session(playwright=pw, browser=browser, context=context, page=page, mode="launch")
