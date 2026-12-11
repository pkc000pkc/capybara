"""Prepare a chat message but NEVER send (dry_run default)."""

from __future__ import annotations

from playwright.async_api import Page

from . import selectors as S
from .llm_hooks import DraftMessage, MessageDrafter, PlaceholderDrafter
from .models import JobCard, PreparedMessage, StepResult
from .chat_page import open_chat, open_first_conversation
from .page_guards import diagnose_page


async def _find_first(page: Page, selectors: list[str]):
    for sel in selectors:
        loc = page.locator(sel).first
        try:
            if await loc.count() > 0 and await loc.is_visible():
                return sel, loc
        except Exception:  # noqa: BLE001
            continue
    return None, None


async def prepare_message(
    page: Page,
    job: JobCard | dict | None = None,
    *,
    drafter: MessageDrafter | None = None,
    dry_run: bool = True,
) -> StepResult:
    if not dry_run:
        return StepResult(
            step="prepare_message",
            ok=False,
            detail={},
            blocker="refusing_non_dry_run_send_disabled_in_this_build",
        )

    drafter = drafter or PlaceholderDrafter()
    job_dict = job.to_public_dict() if isinstance(job, JobCard) else (job or {})
    draft: DraftMessage = drafter.draft(job_dict)

    # Prefer existing chat page; else open chat hub.
    chat_nav = await open_chat(page)
    guard = await diagnose_page(page)
    if guard["blocked"]:
        return StepResult(step="prepare_message", ok=False, detail={"guard": guard, "draft_source": draft.source, "chat_nav": chat_nav}, blocker="login_or_security_check")

    notes: list[str] = list(chat_nav.get("notes") or [])
    opened = await open_first_conversation(page)
    friend_count = int(opened.get("friend_count") or 0)
    notes.extend(opened.get("notes") or [])

    sel_composer, composer = await _find_first(page, S.COMPOSER_CANDIDATES)
    sel_send, send_btn = await _find_first(page, S.SEND_BUTTON_CANDIDATES)
    notes.append(f"composer_selector={sel_composer}")
    notes.append(f"send_selector={sel_send}")

    filled = False
    if composer is not None:
        try:
            # Fill without clicking and without pressing Enter. A wrapper node or a
            # bounce back to the homepage can make click() time out.
            filled = bool(await composer.evaluate(
                """(el, text) => {
                  const target = el.id === 'chat-input' ? el : (el.querySelector('#chat-input') || el);
                  target.focus();
                  if (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
                    target.value = text;
                  } else {
                    target.textContent = text;
                  }
                  target.dispatchEvent(new InputEvent('input', {bubbles: true}));
                  const now = (target.value || target.textContent || '').trim();
                  return now.length > 0;
                }""",
                draft.text,
            ))
            notes.append("filled_via_dom" if filled else "fill_dom_empty")
        except Exception as exc:  # noqa: BLE001
            notes.append(f"fill_error:{type(exc).__name__}")

    prepared = PreparedMessage(
        draft_text=draft.text,
        composer_found=composer is not None,
        send_control_found=send_btn is not None,
        filled=filled,
        dry_run=True,
        sent=False,
        notes=notes,
    )
    ok = prepared.composer_found and prepared.send_control_found and prepared.filled
    blocker = None
    if not prepared.composer_found:
        blocker = "composer_not_found"
    elif not prepared.send_control_found:
        blocker = "send_control_not_found"
    elif not prepared.filled:
        blocker = "fill_failed"

    # HARD STOP — never click send / never press Enter
    notes.append("stopped_before_send")

    return StepResult(
        step="prepare_message",
        ok=ok,
        detail={
            "prepared": {
                "draft_source": draft.source,
                "draft_len": len(draft.text),
                "composer_found": prepared.composer_found,
                "send_control_found": prepared.send_control_found,
                "filled": prepared.filled,
                "dry_run": True,
                "sent": False,
                "notes": prepared.notes,
                # do not echo full draft into shared logs by default; keep length only
            },
            "guard": guard,
            "page_url": page.url,
            "friend_count": friend_count,
        },
        blocker=blocker,
    )
