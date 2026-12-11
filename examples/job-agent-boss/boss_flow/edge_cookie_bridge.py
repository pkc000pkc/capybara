"""Load zhipin cookies from the local Edge profile into a new Playwright context.

Cookies are held only in process memory. Never print, log, or write cookie values.
Requires Windows DPAPI (pywin32) + cryptography. Does not restart Edge.
"""

from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path
from typing import Any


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
    prefix = encrypted_value[:3]
    if prefix in (b"v10", b"v20"):
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        nonce = encrypted_value[3:15]
        ciphertext = encrypted_value[15:]
        try:
            plain = AESGCM(key).decrypt(nonce, ciphertext, None)
            # v20 plaintext is often SHA256(host)||value
            if prefix == b"v20" and len(plain) > 32:
                plain = plain[32:]
            return plain.decode("utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            return None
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

    try:
        from .cookie_db import query_cookie_rows

        key = _decrypt_key(local_state)
        rows = query_cookie_rows(cookie_db)
    except Exception as exc:  # noqa: BLE001
        return [], {"ok": False, "error": type(exc).__name__, "message": str(exc)[:240]}

    prefixes: dict[str, int] = {}
    for _host, _name, enc, *_rest in rows:
        pfx = (enc or b"")[:3].decode("latin1", errors="replace") if enc else "empty"
        prefixes[pfx] = prefixes.get(pfx, 0) + 1

    has_abe = False
    try:
        osc = json.loads(local_state.read_text(encoding="utf-8")).get("os_crypt", {})
        has_abe = bool(osc.get("app_bound_encrypted_key"))
    except Exception:
        pass

    out: list[dict[str, Any]] = []
    skipped = 0
    for host, name, enc, path, expires_utc, is_secure, is_httponly, samesite in rows:
        val = _decrypt_value(key, enc or b"")
        if val is None:
            skipped += 1
            continue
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
        "encrypted_prefixes": prefixes,
        "has_app_bound_encrypted_key": has_abe,
    }
    if skipped and not out and has_abe and prefixes.get("v20"):
        meta["error"] = "abe_v20_cookies_need_elevation_or_profile_cdp"
        meta["ok"] = False
    return out, meta


async def open_context_with_edge_zhipin_cookies(playwright, *, channel: str = "msedge", headless: bool = False):
    """Launch a fresh browser context and inject decrypted zhipin cookies (memory only)."""
    cookies, meta = load_zhipin_cookies_for_playwright()
    if not meta.get("ok") or not cookies:
        return None, None, meta

    browser = await playwright.chromium.launch(channel=channel, headless=headless)
    context = await browser.new_context()
    safe = []
    for c in cookies:
        item = dict(c)
        if not item.get("domain"):
            continue
        safe.append(item)
    await context.add_cookies(safe)
    page = await context.new_page()
    return browser, page, meta
