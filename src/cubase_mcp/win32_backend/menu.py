"""Dynamic Win32 menu tree lookup and WM_COMMAND dispatch for Cubase LE 16."""

from __future__ import annotations

import ctypes
import re
import time
from typing import Any

import win32con
import win32gui

from cubase_mcp.win32_backend.window import CubaseWindowError, assert_window_owner

user32 = ctypes.windll.user32


def _normalize_label(s: str) -> str:
    # Strip mnemonic ampersands, trailing ellipses, and shortcut hints after tab
    s = s.split("\t", 1)[0]
    s = s.replace("&", "")
    s = re.sub(r"[.…]+$", "", s.strip())
    return s.strip()


def list_menu_items(hwnd: int, expected_pid: int) -> list[dict[str, Any]]:
    assert_window_owner(hwnd, expected_pid)
    hmenu = win32gui.GetMenu(hwnd)
    if not hmenu:
        return []
    items: list[dict[str, Any]] = []

    def _walk(menu: int, prefix: list[str]) -> None:
        count = win32gui.GetMenuItemCount(menu)
        for i in range(max(0, count)):
            buf = ctypes.create_unicode_buffer(256)
            user32.GetMenuStringW(menu, i, buf, 256, 0x0400)  # MF_BYPOSITION
            raw = buf.value.strip()
            if not raw:
                continue
            norm = _normalize_label(raw)
            cur_path = prefix + [norm]
            sub = win32gui.GetSubMenu(menu, i)
            if sub:
                _walk(sub, cur_path)
            else:
                cmd_id = int(user32.GetMenuItemID(menu, i))
                state = int(user32.GetMenuState(menu, i, 0x0400))
                enabled = not bool(state & (0x0001 | 0x0002))  # MF_GRAYED | MF_DISABLED
                checked = bool(state & 0x0008)  # MF_CHECKED
                if cmd_id > 0:
                    items.append(
                        {
                            "id": cmd_id,
                            "path": "/".join(cur_path),
                            "raw_label": raw,
                            "enabled": enabled,
                            "checked": checked,
                        }
                    )

    _walk(hmenu, [])
    return items


def find_menu_item(hwnd: int, expected_pid: int, path_candidates: list[str]) -> dict[str, Any] | None:
    """Match a menu item dynamically by exact or normalized suffix/substring path."""
    items = list_menu_items(hwnd, expected_pid)
    norm_candidates = [p.strip().replace("&", "").rstrip(".…") for p in path_candidates]
    # Exact match first
    for cand in norm_candidates:
        for it in items:
            if it["path"] == cand:
                return it
    # Segment match fallback (case-insensitive)
    for cand in norm_candidates:
        cand_l = cand.lower()
        for it in items:
            if it["path"].lower() == cand_l or it["path"].lower().endswith("/" + cand_l):
                return it
    # Substring fallback for localized ellipsis/spaces
    for cand in norm_candidates:
        parts = [p.strip().lower() for p in cand.split("/") if p.strip()]
        for it in items:
            it_parts = [p.strip().lower() for p in it["path"].split("/")]
            if len(it_parts) >= len(parts) and all(pc in ic for pc, ic in zip(parts, it_parts[-len(parts):])):
                return it
    return None


def invoke_menu_command(hwnd: int, expected_pid: int, path_candidates: list[str], wait_sec: float = 0.45) -> dict[str, Any]:
    item = find_menu_item(hwnd, expected_pid, path_candidates)
    if item is None:
        raise CubaseWindowError(f"Menu item not found for candidates: {path_candidates}")
    if not item["enabled"]:
        raise CubaseWindowError(f"Menu item is currently disabled: {item['path']} (id={item['id']})")
    assert_window_owner(hwnd, expected_pid)
    win32gui.PostMessage(hwnd, win32con.WM_COMMAND, item["id"], 0)
    time.sleep(wait_sec)
    return item
