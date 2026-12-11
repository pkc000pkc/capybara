"""CLI entrypoints: probe / run."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sqlite3
import shutil
import tempfile
from pathlib import Path

from .driver import probe_cdp
from .flow import run_flow


def _edge_user_data() -> Path:
    local = os.environ.get("LOCALAPPDATA") or ""
    return Path(local) / "Microsoft" / "Edge" / "User Data"


def probe_edge_cookies_hosts_only() -> dict:
    """Copy Edge Cookies DB and list zhipin host_key / names only — never values."""
    src = _edge_user_data() / "Default" / "Network" / "Cookies"
    if not src.exists():
        return {"ok": False, "error": "cookies_db_missing", "path": str(src)}
    dst_dir = Path(tempfile.gettempdir()) / "boss-edge-probe"
    dst_dir.mkdir(parents=True, exist_ok=True)
    dst = dst_dir / "Cookies.copy"
    con = None
    try:
        # Edge often locks Cookies; prefer immutable URI read, then shared copy fallbacks.
        try:
            con = sqlite3.connect(f"file:{src.as_posix()}?immutable=1", uri=True)
            con.execute("select 1 from cookies limit 1").fetchone()
        except Exception:
            if con:
                con.close()
            try:
                import subprocess
                ps = (
                    "$in=[System.IO.File]::Open('%s',[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]::ReadWrite);"
                    "try{$out=[System.IO.File]::Create('%s');try{$in.CopyTo($out)}finally{$out.Close()}}finally{$in.Close()}"
                ) % (str(src).replace("'", "''"), str(dst).replace("'", "''"))
                subprocess.check_call(["powershell", "-NoProfile", "-Command", ps])
                con = sqlite3.connect(str(dst))
            except Exception:
                shutil.copy2(src, dst)
                con = sqlite3.connect(str(dst))
        rows = con.execute(
            "select host_key, name from cookies where host_key like '%zhipin%' order by host_key, name"
        ).fetchall()
    finally:
        if con is not None:
            con.close()
    hosts = sorted({r[0] for r in rows})
    names = sorted({r[1] for r in rows})
    sessionish = [
        n
        for n in names
        if ("token" in n.lower() or "sess" in n.lower() or n.lower().startswith("wt") or n in ("t", "bst", "__zp_stoken__"))
    ]
    return {
        "ok": True,
        "zhipin_cookie_rows": len(rows),
        "hosts": hosts,
        "cookie_names": names,
        "sessionish_names": sessionish,
        "cookies_mtime": src.stat().st_mtime,
    }


def probe_local() -> dict:
    cdp = probe_cdp("http://127.0.0.1:9222")
    cookies = probe_edge_cookies_hosts_only()
    # Process listing is best-effort via tasklist on Windows
    edge_running = None
    try:
        import subprocess

        out = subprocess.check_output(["tasklist", "/FI", "IMAGENAME eq msedge.exe"], text=True, errors="replace")
        edge_running = "msedge.exe" in out.lower()
    except Exception as exc:  # noqa: BLE001
        edge_running = None
        edge_err = str(exc)[:120]
    else:
        edge_err = None
    return {
        "cdp_9222": cdp,
        "edge_running": edge_running,
        "edge_running_error": edge_err,
        "devtools_active_port_exists": (_edge_user_data() / "DevToolsActivePort").exists(),
        "zhipin_cookies": cookies,
        "note": "Live attach needs Edge started with --remote-debugging-port; this probe does not restart Edge.",
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="boss_flow")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_probe = sub.add_parser("probe", help="Local Edge/CDP/cookie-host probe (no browser control)")
    p_probe.add_argument("--out", default=None)

    p_run = sub.add_parser("run", help="Run search → prepare_message → listen")
    p_run.add_argument("--cdp", default="http://127.0.0.1:9222")
    p_run.add_argument("--launch", action="store_true", help="Launch a fresh Edge (no existing login)")
    p_run.add_argument("--require-cdp", action="store_true", help="Do not fall back to cookie bridge")
    p_run.add_argument("--query", default="Java")
    p_run.add_argument("--city", default="101010100")
    p_run.add_argument("--out-dir", default=".")
    p_run.add_argument("--dry-run", action="store_true", default=True)
    p_run.add_argument("--no-dry-run", action="store_true", help="Rejected: send remains disabled")

    args = parser.parse_args(argv)
    if args.cmd == "probe":
        report = probe_local()
        text = json.dumps(report, ensure_ascii=False, indent=2)
        print(text)
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8")
        return 0

    if args.no_dry_run:
        print(json.dumps({"ok": False, "blocker": "send_disabled_in_this_build"}, ensure_ascii=False))
        return 2

    report = asyncio.run(
        run_flow(
            cdp=None if args.launch else args.cdp,
            launch=args.launch,
            query=args.query,
            city=args.city,
            dry_run=True,
            out_dir=args.out_dir,
            allow_cookie_bridge=not args.require_cdp,
        )
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if not report.get("blockers") else 1


if __name__ == "__main__":
    raise SystemExit(main())
