"""Listen / read conversation list and optional history (no replies)."""

from __future__ import annotations

from playwright.async_api import Page

from . import selectors as S
from .models import ConversationSummary, StepResult
from .chat_page import open_chat, open_first_conversation
from .page_guards import diagnose_page


async def listen_messages(page: Page, *, open_first: bool = True, history_limit: int = 20) -> StepResult:
    chat_nav = await open_chat(page)
    guard = await diagnose_page(page)
    guard["chat_nav"] = chat_nav
    if guard["blocked"]:
        return StepResult(step="listen", ok=False, detail={"guard": guard}, blocker="login_or_security_check")

    conv_raw = await page.evaluate(
        """
        () => {
          const items = Array.from(document.querySelectorAll('.friend-content'));
          return items.map((el, index) => {
            const badge = el.querySelector('[class*="badge"], [class*="unread"], [class*="count"], i');
            let unread = 0;
            if (badge) {
              const n = parseInt((badge.textContent || '').replace(/\\D/g, ''), 10);
              if (!Number.isNaN(n)) unread = n;
            }
            return {
              index,
              preview: (el.textContent || '').trim().slice(0, 160),
              unread,
              is_top: el.classList.contains('friend-top'),
            };
          });
        }
        """
    )
    conversations = [ConversationSummary(**c) for c in conv_raw]
    messages = []
    boss_id = None
    if open_first and conversations:
        await open_first_conversation(page)
        await page.wait_for_timeout(800)
        messages = await page.evaluate(
            """
            () => Array.from(document.querySelectorAll('.message-item')).map((el) => ({
              from_me: el.classList.contains('item-myself'),
              time: (el.querySelector('.time') || {}).textContent || '',
              text: ((el.querySelector('.text') || {}).textContent || '').trim().slice(0, 300),
              status: ((el.querySelector('.message-status') || {}).textContent || '').trim(),
            }))
            """
        )
        boss_id = await page.evaluate(
            """
            () => {
              const entries = performance.getEntriesByType('resource');
              for (let i = entries.length - 1; i >= 0; i--) {
                const url = entries[i].name || '';
                if (url.indexOf('/wapi/zpchat/geek/historyMsg') === -1) continue;
                const m = url.match(/bossId=([^&]+)/);
                if (m) return m[1];
              }
              return null;
            }
            """
        )
        # Optional API history (still in-page; no cookie export)
        if boss_id:
            api = await page.evaluate(
                """
                async ({ bossId, c }) => {
                  try {
                    const r = await fetch(`/wapi/zpchat/geek/historyMsg?bossId=${encodeURIComponent(bossId)}&maxMsgId=0&c=${c}&page=1&src=0`, { credentials: 'include' });
                    const d = await r.json();
                    return { code: d.code, count: (d.zpData && d.zpData.messages || []).length, hasMore: !!(d.zpData && d.zpData.hasMore) };
                  } catch (e) {
                    return { error: String(e) };
                  }
                }
                """,
                {"bossId": boss_id, "c": history_limit},
            )
        else:
            api = {"skipped": "bossId_not_found"}
    else:
        api = {"skipped": "no_conversation"}

    ok = len(conversations) > 0 or (isinstance(messages, list) and len(messages) > 0)
    return StepResult(
        step="listen",
        ok=ok,
        detail={
            "conversation_count": len(conversations),
            "conversations": [c.__dict__ for c in conversations[:30]],
            "dom_message_count": len(messages) if isinstance(messages, list) else 0,
            "dom_messages": messages[:history_limit] if isinstance(messages, list) else [],
            "history_api": api,
            "boss_id_present": bool(boss_id),
            "guard": guard,
            "page_url": page.url,
        },
        blocker=None if ok else "no_conversations_visible",
    )
