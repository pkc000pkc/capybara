"""Orchestrate search → prepare_message → listen. Deterministic; LLM only via hooks."""

from __future__ import annotations

import json
from dataclasses import asdict
from datetime import datetime
from pathlib import Path
from typing import Any

from playwright.async_api import async_playwright

from .driver import (
    Session,
    connect_cdp,
    connect_profile_cdp,
    edge_process_snapshot,
    launch_edge,
    probe_cdp,
    start_edge_copied_profile_debugging,
    start_edge_profile_debugging,
)
from .edge_cookie_bridge import open_context_with_edge_zhipin_cookies
from .llm_hooks import AlwaysAcceptMatcher, JobMatcher, MessageDrafter, PlaceholderDrafter
from .listen import listen_messages
from .message import prepare_message
from .models import JobCard, StepResult
from .search import search_jobs


def _now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


async def run_flow(
    *,
    cdp: str | None = "http://127.0.0.1:9222",
    launch: bool = False,
    query: str = "Java",
    city: str = "101280100",
    dry_run: bool = True,
    out_dir: str | Path | None = None,
    matcher: JobMatcher | None = None,
    drafter: MessageDrafter | None = None,
    allow_cookie_bridge: bool = True,
    allow_profile_cdp: bool = True,
) -> dict[str, Any]:
    matcher = matcher or AlwaysAcceptMatcher()
    drafter = drafter or PlaceholderDrafter()
    report: dict[str, Any] = {
        "started_at": _now_iso(),
        "query": query,
        "city": city,
        "dry_run": dry_run,
        "cdp_probe": probe_cdp(cdp) if cdp else None,
        "edge_snapshot": edge_process_snapshot(),
        "steps": {},
        "blockers": [],
        "notes": [],
    }

    session: Session | None = None
    pw_cm = None
    cookie_browser = None
    try:
        if launch and not cdp:
            session = await launch_edge(headless=False)
            report["attach_mode"] = "launch"
            page = session.page
        elif cdp and report.get("cdp_probe") and report["cdp_probe"].get("ok"):
            session = await connect_cdp(cdp)
            report["attach_mode"] = "connect"
            report["cdp_endpoint"] = cdp
            page = session.page
        else:
            started = False
            if allow_profile_cdp and not (report.get("edge_snapshot") or {}).get("running"):
                # Edge refuses CDP on the real default User Data dir. Copy profile to a
                # non-default dir and attach. Also try direct profile start (usually fails).
                port = 9222
                if cdp and "://" in cdp:
                    try:
                        port = int(cdp.rsplit(":", 1)[-1].split("/")[0])
                    except Exception:
                        port = 9222
                try:
                    proc, endpoint, meta = start_edge_copied_profile_debugging(port=port)
                    report["notes"].append("started_edge_copied_profile_cdp")
                    report["profile_cdp_meta"] = meta
                    session = await connect_profile_cdp(endpoint, proc, meta)
                    report["attach_mode"] = "copied_profile_cdp"
                    report["cdp_endpoint"] = endpoint
                    page = session.page
                    # Session evidence: cookie names only
                    try:
                        cookies = await session.context.cookies()
                        znames = sorted({c.get("name") for c in cookies if "zhipin" in (c.get("domain") or "")})
                        report["session_cookie_names"] = znames
                        report["session_has_wt2"] = "wt2" in znames
                        report["session_has_bst"] = "bst" in znames
                        if "wt2" not in znames:
                            report["notes"].append(
                                "copied_profile_missing_wt2_session_cookie; geek login likely inactive"
                            )
                    except Exception as exc:  # noqa: BLE001
                        report["notes"].append(f"cookie_name_probe_failed:{type(exc).__name__}")
                    started = True
                except Exception as exc:  # noqa: BLE001
                    report["notes"].append(f"copied_profile_cdp_failed:{type(exc).__name__}:{str(exc)[:200]}")
                    try:
                        proc, endpoint, meta = start_edge_profile_debugging(port=port)
                        report["notes"].append("fallback_direct_profile_cdp_attempt")
                        report["profile_cdp_meta"] = meta
                        session = await connect_profile_cdp(endpoint, proc, meta)
                        report["attach_mode"] = "profile_cdp"
                        report["cdp_endpoint"] = endpoint
                        page = session.page
                        started = True
                    except Exception as exc2:  # noqa: BLE001
                        report["notes"].append(
                            f"profile_cdp_start_failed:{type(exc2).__name__}:{str(exc2)[:200]}"
                        )

            if not started:
                if not allow_cookie_bridge:
                    report["blockers"].append(
                        "edge_cdp_unavailable_no_restart: Edge has no --remote-debugging-port; "
                        "refusing cookie bridge because --require-cdp was set"
                    )
                    report["finished_at"] = _now_iso()
                    return report
                report["attach_mode"] = "edge_cookie_bridge"
                report["notes"].append(
                    "cdp_attach_blocked; trying in-memory Edge cookie bridge"
                )
                pw_cm = await async_playwright().start()
                cookie_browser, page, meta = await open_context_with_edge_zhipin_cookies(pw_cm, headless=False)
                report["cookie_bridge_meta"] = meta
                if page is None:
                    report["blockers"].append(
                        "edge_cdp_unavailable_and_cookie_bridge_failed:" + str(meta.get("error") or meta)
                    )
                    report["finished_at"] = _now_iso()
                    await pw_cm.stop()
                    return report
        search_res = await search_jobs(page, query=query, city=city)
        report["steps"]["search"] = asdict(search_res)
        if not search_res.ok:
            report["blockers"].append(search_res.blocker or "search_failed")

        job_dict = None
        if search_res.ok and search_res.detail.get("jobs"):
            job_dict = search_res.detail["jobs"][0]
            decision = matcher.decide(job_dict)
            report["match_decision"] = asdict(decision)
            if not decision.accept:
                report["blockers"].append("matcher_rejected")
                report["finished_at"] = _now_iso()
                return report

        prep = await prepare_message(page, job_dict, drafter=drafter, dry_run=dry_run)
        report["steps"]["prepare_message"] = asdict(prep)
        if not prep.ok:
            report["blockers"].append(prep.blocker or "prepare_message_failed")

        listen_res = await listen_messages(page)
        report["steps"]["listen"] = asdict(listen_res)
        if not listen_res.ok:
            report["blockers"].append(listen_res.blocker or "listen_failed")

    except Exception as exc:  # noqa: BLE001
        report["blockers"].append(f"exception:{type(exc).__name__}:{str(exc)[:300]}")
    finally:
        if cookie_browser is not None:
            try:
                await cookie_browser.close()
            except Exception:
                pass
        if pw_cm is not None:
            try:
                await pw_cm.stop()
            except Exception:
                pass
        if session is not None:
            await session.close()
        report["finished_at"] = _now_iso()
        if out_dir:
            path = Path(out_dir)
            path.mkdir(parents=True, exist_ok=True)
            out = path / f"boss-flow-report-{datetime.now().strftime('%Y%m%d-%H%M%S')}.json"
            text = json.dumps(report, ensure_ascii=False, indent=2)
            out.write_text(text, encoding="utf-8")
            report["report_path"] = str(out)
    return report
