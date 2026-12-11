"""Browser attach / launch helpers (Playwright CDP). Never logs secrets."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.request import urlopen

from playwright.async_api import Browser, BrowserContext, Page, Playwright, async_playwright

Mode = Literal["connect", "launch", "profile_cdp"]


@dataclass
class Session:
    playwright: Playwright
    browser: Browser
    context: BrowserContext
    page: Page
    mode: Mode
    endpoint: str | None = None
    child_proc: subprocess.Popen | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    async def close(self) -> None:
        # In connect mode to a pre-existing browser, only disconnect.
        if self.mode == "connect":
            await self.playwright.stop()
            return
        if self.mode == "profile_cdp":
            try:
                await self.playwright.stop()
            except Exception:
                pass
            proc = self.child_proc
            if proc is not None:
                pid = proc.pid
                try:
                    if os.name == "nt":
                        subprocess.run(
                            ["taskkill", "/PID", str(pid), "/T", "/F"],
                            capture_output=True,
                            text=True,
                            timeout=15,
                        )
                    elif proc.poll() is None:
                        proc.terminate()
                        try:
                            proc.wait(timeout=5)
                        except Exception:
                            proc.kill()
                except Exception:
                    pass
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
        }
    except Exception as exc:  # noqa: BLE001 — probe must never raise
        return {"ok": False, "endpoint": endpoint, "error_type": type(exc).__name__, "error": str(exc)[:200]}


def _edge_exe() -> Path | None:
    candidates = [
        Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Microsoft/Edge/Application/msedge.exe",
        Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Microsoft/Edge/Application/msedge.exe",
    ]
    for c in candidates:
        if c.exists():
            return c
    return None


def edge_process_snapshot() -> dict[str, Any]:
    """Best-effort msedge process info without killing anything."""
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", "IMAGENAME eq msedge.exe", "/FO", "CSV", "/NH"],
            text=True,
            errors="replace",
        )
    except Exception as exc:  # noqa: BLE001
        return {"running": None, "error": str(exc)[:120]}
    lines = [ln for ln in out.splitlines() if "msedge.exe" in ln.lower()]
    return {"running": bool(lines), "rows": len(lines)}


def start_edge_profile_debugging(
    *,
    port: int = 9222,
    profile_directory: str = "Default",
    ready_timeout_s: float = 45.0,
) -> tuple[subprocess.Popen, str, dict[str, Any]]:
    """Start Edge on the user's profile with remote debugging. Caller owns shutdown.

    Requires Edge to be fully closed so the profile lock is free. Does not
    decrypt cookies; Edge itself holds the logged-in session.
    """
    exe = _edge_exe()
    if exe is None:
        raise FileNotFoundError("msedge.exe not found")
    snap = edge_process_snapshot()
    if snap.get("running"):
        raise RuntimeError("msedge_already_running_refusing_profile_cdp_start")
    endpoint = f"http://127.0.0.1:{port}"
    if probe_cdp(endpoint, timeout_s=0.5).get("ok"):
        raise RuntimeError(f"cdp_port_already_in_use:{port}")
    args = [
        str(exe),
        f"--remote-debugging-port={port}",
        f"--profile-directory={profile_directory}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-popup-blocking",
        "about:blank",
    ]
    # CREATE_NEW_PROCESS_GROUP on Windows so terminate is scoped to this tree when possible
    creationflags = 0
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    proc = subprocess.Popen(args, creationflags=creationflags)
    meta: dict[str, Any] = {"pid": proc.pid, "port": port, "profile_directory": profile_directory}
    deadline = time.time() + ready_timeout_s
    last = None
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"edge_exited_early_code={proc.returncode}")
        last = probe_cdp(endpoint, timeout_s=1.0)
        if last.get("ok"):
            meta["cdp"] = {k: last[k] for k in ("ok", "endpoint", "browser") if k in last}
            return proc, endpoint, meta
        time.sleep(0.5)
    try:
        proc.terminate()
    except Exception:
        pass
    raise TimeoutError(f"cdp_not_ready:{last}")




def _default_edge_user_data() -> Path:
    local = os.environ.get("LOCALAPPDATA") or ""
    return Path(local) / "Microsoft" / "Edge" / "User Data"


def start_edge_copied_profile_debugging(
    *,
    port: int = 9222,
    profile_directory: str = "Default",
    ready_timeout_s: float = 60.0,
    copy_root: Path | None = None,
) -> tuple[subprocess.Popen, str, dict[str, Any]]:
    """Copy Local State + Default into a non-default user-data-dir and start CDP.

    Edge refuses --remote-debugging-port on the real default User Data path
    ("DevTools remote debugging requires a non-default data directory").
    A copied profile allows CDP. Session cookies may still fail to load when
    App-Bound Encryption / device-bound session state does not transfer; callers
    must verify cookie names (never values) after attach.
    """
    import shutil

    exe = _edge_exe()
    if exe is None:
        raise FileNotFoundError("msedge.exe not found")
    snap = edge_process_snapshot()
    if snap.get("running"):
        raise RuntimeError("msedge_already_running_refusing_copied_profile_start")
    endpoint = f"http://127.0.0.1:{port}"
    if probe_cdp(endpoint, timeout_s=0.5).get("ok"):
        raise RuntimeError(f"cdp_port_already_in_use:{port}")

    src = _default_edge_user_data()
    dst = Path(copy_root) if copy_root else Path(os.environ.get("TEMP") or tempfile.gettempdir()) / "boss-edge-ud-cdp"
    if dst.exists():
        shutil.rmtree(dst, ignore_errors=True)
    (dst / profile_directory / "Network").mkdir(parents=True, exist_ok=True)
    shutil.copy2(src / "Local State", dst / "Local State")
    # Prefer full Default copy minus bulky caches
    src_prof = src / profile_directory
    dst_prof = dst / profile_directory
    if src_prof.exists():
        shutil.copytree(
            src_prof,
            dst_prof,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(
                "Cache", "Code Cache", "GPUCache", "Service Worker",
                "DawnGraphiteCache", "DawnWebGPUCache", "GrShaderCache",
                "ShaderCache", "blob_storage",
            ),
        )
    else:
        raise FileNotFoundError(f"missing profile: {src_prof}")

    # Quote user-data-dir: paths contain spaces ("User Data" copies under TEMP usually OK,
    # but still quote). Use ProcessStartInfo-equivalent via list args (no shell split).
    args = [
        str(exe),
        f"--user-data-dir={dst}",
        f"--profile-directory={profile_directory}",
        f"--remote-debugging-port={port}",
        "--remote-allow-origins=*",
        "--no-first-run",
        "--no-default-browser-check",
        "about:blank",
    ]
    creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) if os.name == "nt" else 0
    proc = subprocess.Popen(args, creationflags=creationflags)
    meta: dict[str, Any] = {
        "pid": proc.pid,
        "port": port,
        "profile_directory": profile_directory,
        "copied_user_data_dir": str(dst),
        "note": "edge_requires_non_default_user_data_dir_for_cdp",
    }
    deadline = time.time() + ready_timeout_s
    last = None
    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"edge_exited_early_code={proc.returncode}")
        last = probe_cdp(endpoint, timeout_s=1.0)
        if last.get("ok"):
            meta["cdp"] = {k: last[k] for k in ("ok", "endpoint", "browser") if k in last}
            return proc, endpoint, meta
        time.sleep(0.5)
    try:
        proc.terminate()
    except Exception:
        pass
    raise TimeoutError(f"cdp_not_ready:{last}")


def pick_zhipin_page(context: BrowserContext) -> Page | None:
    """Prefer an existing BOSS tab. Edge often leaves a new-tab page first."""
    pages = list(context.pages)
    for page in pages:
        if "zhipin.com" in (page.url or ""):
            return page
    return pages[0] if pages else None


async def connect_cdp(endpoint: str = "http://127.0.0.1:9222") -> Session:
    pw = await async_playwright().start()
    browser = await pw.chromium.connect_over_cdp(endpoint)
    if browser.contexts:
        context = browser.contexts[0]
    else:
        context = await browser.new_context()
    page = pick_zhipin_page(context)
    if page is None:
        page = await context.new_page()
    return Session(playwright=pw, browser=browser, context=context, page=page, mode="connect", endpoint=endpoint)


async def connect_profile_cdp(endpoint: str, child_proc: subprocess.Popen, meta: dict[str, Any] | None = None) -> Session:
    pw = await async_playwright().start()
    browser = await pw.chromium.connect_over_cdp(endpoint)
    if browser.contexts:
        context = browser.contexts[0]
    else:
        context = await browser.new_context()
    page = pick_zhipin_page(context)
    if page is None:
        page = await context.new_page()
    return Session(
        playwright=pw,
        browser=browser,
        context=context,
        page=page,
        mode="profile_cdp",
        endpoint=endpoint,
        child_proc=child_proc,
        extra=meta or {},
    )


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
            class _BrowserShim:
                contexts = [context]
            browser = _BrowserShim()  # type: ignore[assignment]
        return Session(playwright=pw, browser=browser, context=context, page=page, mode="launch")
    browser = await pw.chromium.launch(channel=channel, headless=headless)
    context = await browser.new_context()
    page = await context.new_page()
    return Session(playwright=pw, browser=browser, context=context, page=page, mode="launch")
