"""Open the BOSS chat page and a conversation without sending anything."""

from __future__ import annotations

from playwright.async_api import Page

from . import selectors as S


async def open_chat(page: Page, *, attempts: int = 3) -> dict:
    """Navigate to chat. BOSS sometimes bounces geek pages back to the city homepage."""
    notes: list[str] = []
    for i in range(attempts):
        if "/web/geek/chat" not in (page.url or ""):
            try:
                await page.goto(S.CHAT_URL, wait_until="domcontentloaded", timeout=15000)
            except Exception as exc:  # noqa: BLE001
                notes.append(f"chat_goto_{i}:{type(exc).__name__}")
        for _ in range(12):
            if "/web/geek/chat" in (page.url or ""):
                try:
                    if await page.locator(S.FRIEND_CONTENT).count() > 0:
                        notes.append(f"chat_ready_attempt={i}")
                        return {"ok": True, "notes": notes, "url": page.url}
                except Exception:  # noqa: BLE001
                    pass
            await page.wait_for_timeout(250)
        notes.append(f"chat_not_ready_attempt={i}:{(page.url or '')[:120]}")
    ready = "/web/geek/chat" in (page.url or "")
    return {"ok": ready, "notes": notes, "url": page.url}


async def open_first_conversation(page: Page) -> dict:
    """Open the first conversation with a DOM click so a detached list item does not stall."""
    notes: list[str] = []
    count = 0
    try:
        count = await page.locator(S.FRIEND_CONTENT).count()
    except Exception as exc:  # noqa: BLE001
        notes.append(f"friend_count_error:{type(exc).__name__}")
    notes.append(f"friend_content_count={count}")
    if count <= 0:
        notes.append("no_conversation_list_yet")
        return {"opened": False, "friend_count": count, "notes": notes}
    try:
        await page.evaluate(
            """() => {
              const el = document.querySelector('.friend-content');
              if (!el) return false;
              el.dispatchEvent(new MouseEvent('mousedown', {bubbles: true}));
              el.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));
              el.dispatchEvent(new MouseEvent('click', {bubbles: true}));
              return true;
            }"""
        )
        notes.append("opened_first_conversation_via_dom_click")
    except Exception as exc:  # noqa: BLE001
        notes.append(f"dom_click_error:{type(exc).__name__}")
        try:
            await page.locator(S.FRIEND_CONTENT).nth(0).click(timeout=4000, force=True)
            notes.append("opened_first_conversation_via_force_click")
        except Exception as exc2:  # noqa: BLE001
            notes.append(f"force_click_error:{type(exc2).__name__}")
            return {"opened": False, "friend_count": count, "notes": notes}
    for _ in range(10):
        try:
            if await page.locator("#chat-input").count() > 0:
                notes.append("composer_present")
                return {"opened": True, "friend_count": count, "notes": notes}
        except Exception:  # noqa: BLE001
            pass
        await page.wait_for_timeout(200)
    notes.append("composer_not_present_after_open")
    return {"opened": False, "friend_count": count, "notes": notes}
