"""Read Chromium/Edge Cookies SQLite while the browser may hold a lock."""

from __future__ import annotations

import sqlite3
import sys
from pathlib import Path
from typing import Any
from urllib.request import pathname2url


def open_cookies_connection(src: Path) -> sqlite3.Connection:
    """Open Cookies DB read-only; copy via shared Win32 handle if needed.

    Any temporary shared copy is deleted after the connection is closed
    (or immediately if open fails). Callers must close the connection.
    """
    src = Path(src)
    # 1) Direct immutable URI (works when file not exclusively locked)
    uri = "file:" + pathname2url(str(src.resolve())) + "?mode=ro&immutable=1"
    try:
        con = sqlite3.connect(uri, uri=True)
        con.execute("select 1 from cookies limit 1").fetchone()
        return con
    except Exception:
        try:
            con.close()
        except Exception:
            pass

    # 2) Windows shared-read copy into temp, then open
    if sys.platform == "win32":
        import atexit
        import tempfile
        import win32file  # type: ignore
        import win32con  # type: ignore

        tmp = Path(tempfile.gettempdir()) / "boss-edge-probe"
        tmp.mkdir(parents=True, exist_ok=True)
        dst = tmp / "Cookies.sharedcopy"
        handle = win32file.CreateFile(
            str(src),
            win32con.GENERIC_READ,
            win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE | win32con.FILE_SHARE_DELETE,
            None,
            win32con.OPEN_EXISTING,
            0,
            None,
        )
        try:
            data = win32file.ReadFile(handle, 64 * 1024 * 1024)[1]
        finally:
            win32file.CloseHandle(handle)
        dst.write_bytes(data)

        def _cleanup(path: Path = dst) -> None:
            try:
                path.unlink(missing_ok=True)
            except Exception:
                pass

        con = sqlite3.connect(str(dst))
        # Delete the on-disk copy as soon as SQLite has opened it (page cache holds data).
        # Also register atexit in case close is skipped.
        atexit.register(_cleanup)
        original_close = con.close

        def close_and_cleanup() -> None:
            try:
                original_close()
            finally:
                _cleanup()

        con.close = close_and_cleanup  # type: ignore[method-assign]
        return con

    raise RuntimeError(f"cannot open cookies db: {src}")


def query_host_names(src: Path, host_like: str = "%zhipin%") -> list[tuple[str, str]]:
    con = open_cookies_connection(src)
    try:
        return con.execute(
            "select host_key, name from cookies where host_key like ? order by host_key, name",
            (host_like,),
        ).fetchall()
    finally:
        con.close()


def query_cookie_rows(src: Path, host_like: str = "%zhipin%") -> list[tuple[Any, ...]]:
    con = open_cookies_connection(src)
    try:
        return con.execute(
            "select host_key, name, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite "
            "from cookies where host_key like ?",
            (host_like,),
        ).fetchall()
    finally:
        con.close()
