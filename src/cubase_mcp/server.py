"""Thin Python MCP server wrapper (mcp==2.4.0 MCPServer).

On Windows hosts where python.exe executes at a lower Integrity Level (e.g. Low IL)
than Cubase LE 16 (Medium/High IL), cross-process Win32 calls return ERROR_ACCESS_DENIED (5).
In that case, this wrapper cleanly reports UIPI_INTEGRITY_MISMATCH without elevating,
pointing clients to the primary Node.js MCP entrypoint (G:\\work\\cubase-mcp\\mcp-server\\src\\index.mjs).
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

from mcp.server import MCPServer

from cubase_mcp.audio.verify import analyze_audio
from cubase_mcp.config import DEFAULT_CONFIG
from cubase_mcp.domain.automation_math import Point, plan_automation_edit
from cubase_mcp.win32_backend.process import get_file_version, list_cubase_processes

mcp = MCPServer("cubase-le16-python-helper")


@mcp.tool()
def cubase_status() -> str:
    """Inspect Cubase LE 16 process status, version, and UIPI integrity compatibility."""
    procs = list_cubase_processes()
    ver = get_file_version(DEFAULT_CONFIG.cubase_exe)
    payload: dict[str, Any] = {
        "cubase_exe": str(DEFAULT_CONFIG.cubase_exe),
        "cubase_version": ver,
        "processes": procs,
        "primary_server_hint": str(DEFAULT_CONFIG.root_dir / "mcp-server" / "src" / "index.mjs"),
    }
    if procs and not procs[0].get("uipi_compatible", False):
        payload["error_code"] = "UIPI_INTEGRITY_MISMATCH"
        payload["message"] = (
            f"Python process integrity ({procs[0]['self_integrity_level']}) is lower than "
            f"Cubase ({procs[0]['integrity_level']}). No auto-elevation performed; use the "
            "Node.js stdio MCP server entrypoint instead."
        )
    return json.dumps(payload, ensure_ascii=False, indent=2)


@mcp.tool()
def audio_verify(path: str, reference_path: str | None = None, stem_paths: list[str] | None = None) -> str:
    """Verify a WAV file (duration, sample rate, LUFS, true peak, clipping, lag, or exact PCM24 stem sum)."""
    rep = analyze_audio(
        Path(path),
        reference_path=Path(reference_path) if reference_path else None,
        stem_paths=[Path(s) for s in stem_paths] if stem_paths else None,
    )
    return json.dumps(rep, ensure_ascii=False, indent=2)


@mcp.tool()
def automation_math_preview(
    existing_points_json: str,
    mode: str,
    start_sec: float,
    end_sec: float,
    delta_db: float | None = None,
    target_db: float | None = None,
    fade_in_sec: float = 0.0,
    fade_out_sec: float = 0.0,
    preserve_existing: bool = True,
) -> str:
    """Pure math preview for relative/absolute volume automation edits."""
    raw = json.loads(existing_points_json)
    pts = [Point(float(p["time_sec"]), float(p["value_db"]), p.get("source", "existing")) for p in raw]
    plan = plan_automation_edit(
        pts,
        mode="relative_db" if mode == "relative_db" else "absolute_db",
        start_sec=start_sec,
        end_sec=end_sec,
        delta_db=delta_db,
        target_db=target_db,
        fade_in_sec=fade_in_sec,
        fade_out_sec=fade_out_sec,
        preserve_existing=preserve_existing,
    )
    return json.dumps(plan, ensure_ascii=False, indent=2)


def main() -> None:
    print("[cubase-mcp-python] Starting stdio helper server (diagnostics on stderr only).", file=sys.stderr)
    mcp.run()


if __name__ == "__main__":
    main()
