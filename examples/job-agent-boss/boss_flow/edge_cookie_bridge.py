"""Load zhipin cookies from the local Edge profile into a new Playwright context.

Cookies are held only in process memory. Never print, log, or write cookie values.
Requires Windows DPAPI (pywin32) + cryptography. Does not restart Edge.
"""

from __future__ import annotations

import base64
import json
import os
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path
from typing import Any


def _copy_sqlite_even_if_locked(src: Path, dst: Path) -> None:
    """Best-effort copy of Chromium Cookies while Edge holds a lock (Windows)."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        import subprocess
        ps = (
            "$in=[System.IO.File]::Open('%s',[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::ReadWrite);"
            "try{$out=[System.IO.File]::Create('%s');try{$in.CopyTo($out)}finally{$out.Close()}}finally{$in.Close()}"
        ) % (str(src).replace("'", "''"), str(dst).replace("'", "''"))
        subprocess.check_call(["powershell", "-NoProfile", "-Command", ps])
        return
    shutil.copy2(src, dst)


def _user_data() -> Path:
    local = os.environ.get("LOCALAPPDATA") or ""
    return Path(local) / "Microsoft" / "Edge" / "User Data"


def _decrypt_key(local_state_path: Path) -> bytes:
    import win32crypt  # type: ignore

    data = json.loads(local_state_path.read_text(encoding="utf-8"))
    enc = base64.b64decode(data["os_crypt"]["encrypted_key"])
    if enc.startswith(b"DPAPI"):
        enc = enc[5:]
    return win32crypt.CryptUnprotectData(enc, None, None, None, 0)[1]


def _decrypt_value(key: bytes, encrypted_value: bytes) -> str | None:
    if not encrypted_value:
        return None
    # Chrome/Edge: v10 / v20 AES-GCM
    if encrypted_value[:3] in (b"v10", b"v20"):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        nonce = encrypted_value[3:15]
        ciphertext = encrypted_value[15:]
        try:
            plain = AESGCM(key).decrypt(nonce, ciphertext, None)
            return plain.decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            return None
    # Legacy DPAPI blob
    try:
        import win32crypt  # type: ignore

        return win32crypt.CryptUnprotectData(encrypted_value, None, None, None, 0)[1].decode("utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        return None


def load_zhipin_cookies_for_playwright() -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Return (playwright_cookies, meta). Meta never includes values."""
    if sys.platform != "win32":
        return [], {"ok": False, "error": "windows_only"}

    user_data = _user_data()
    cookie_db = user_data / "Default" / "Network" / "Cookies"
    local_state = user_data / "Local State"
    if not cookie_db.exists() or not local_state.exists():
        return [], {"ok": False, "error": "edge_profile_missing"}

    tmp = Path(tempfile.mkdtemp(prefix="boss-cookie-bridge-"))
    try:
        dst = tmp / "Cookies"
        key = _decrypt_key(local_state)
        con = None
        rows = []
        try:
            con = sqlite3.connect(f"file:{cookie_db.as_posix()}?immutable=1", uri=True)
            rows = con.execute(
                "select host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite "
                "from cookies where host_key like '%zhipin%'"
            ).fetchall()
        except Exception:
            if con:
                con.close()
            # Fallbacks when immutable open fails
            try:
                _copy_sqlite_even_if_locked(cookie_db, dst)
            except Exception:
                shutil.copy2(cookie_db, dst)
            con = sqlite3.connect(str(dst))
            rows = con.execute(
                "select host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite "
                "from cookies where host_key like '%zhipin%'"
            ).fetchall()
        finally:
            if con is not None:
                con.close()

        out: list[dict[str, Any]] = []
        skipped = 0
        for host, name, enc, path, expires_utc, is_secure, is_httponly, samesite in rows:
            val = _decrypt_value(key, enc or b"")
            if val is None:
                skipped += 1
                continue
            # Chromium expires_utc is microseconds since 1601-01-01
            expires = None
            if expires_utc and expires_utc > 0:
                expires = int(expires_utc / 1_000_000 - 11644473600)
            cookie: dict[str, Any] = {
                "name": name,
                "value": val,
                "domain": host if host.startswith(".") else host,
                "path": path or "/",
                "secure": bool(is_secure),
                "httpOnly": bool(is_httponly),
            }
            if expires and expires > 0:
                cookie["expires"] = expires
            # Playwright sameSite
            ss = {0: "None", 1: "Lax", 2: "Strict"}.get(samesite)
            if ss:
                cookie["sameSite"] = ss
            out.append(cookie)

        meta = {
            "ok": True,
            "count": len(out),
            "skipped_undecryptable": skipped,
            "hosts": sorted({c["domain"] for c in out}),
            "names": sorted({c["name"] for c in out}),
        }
        return out, meta
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


async def open_context_with_edge_zhipin_cookies(playwright, *, channel: str = "msedge", headless: bool = False):
    """Launch a fresh browser context and inject decrypted zhipin cookies (memory only)."""
    cookies, meta = load_zhipin_cookies_for_playwright()
    if not meta.get("ok") or not cookies:
        return None, None, meta

    browser = await playwright.chromium.launch(channel=channel, headless=headless)
    context = await browser.new_context()
    # Playwright rejects cookies whose domain doesn't match; filter carefully
    safe = []
    for c in cookies:
        item = dict(c)
        # Ensure domain form Playwright accepts
        if not item.get("domain"):
            continue
        safe.append(item)
    await context.add_cookies(safe)
    page = await context.new_page()
    # Drop values from caller-visible meta
    return browser, page, meta
