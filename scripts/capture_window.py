"""Read-only inspection tool to capture current Cubase LE 16 windows, menus, and UIA."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from cubase_mcp.config import DEFAULT_CONFIG  # noqa: E402
from cubase_mcp.win32_backend.menu import list_menu_items  # noqa: E402
from cubase_mcp.win32_backend.process import list_cubase_processes  # noqa: E402
from cubase_mcp.win32_backend.window import enum_windows, save_window_screenshot  # noqa: E402


def main() -> int:
    procs = list_cubase_processes()
    if not procs:
        print(json.dumps({"running": False}))
        return 1
    pid = procs[0]["pid"]
    wins = enum_windows(pid, visible_only=True)
    out = []
    for w in wins:
        if w.width < 120 or w.height < 60:
            continue
        shot = DEFAULT_CONFIG.screenshots_dir / f"win_{w.hwnd}.png"
        try:
            save_window_screenshot(w.hwnd, pid, shot)
            shot_str = str(shot)
        except Exception as exc:
            shot_str = f"ERR:{exc}"
        entry = w.to_dict()
        entry["screenshot"] = shot_str
        if w.has_menu:
            items = list_menu_items(w.hwnd, pid)
            entry["menu_count"] = len(items)
            menu_file = DEFAULT_CONFIG.runs_dir / f"menu_{w.hwnd}.json"
            menu_file.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
            entry["menu_file"] = str(menu_file)
        out.append(entry)
    print(json.dumps({"running": True, "process": procs[0], "windows": out}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
