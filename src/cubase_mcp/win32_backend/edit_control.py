"""Native Win32 Edit control discovery, WM_GETTEXT readback, WM_SETTEXT write, and Enter/Esc commit."""

from __future__ import annotations

import ctypes
import time
from typing import Any

import win32con
import win32gui

from cubase_mcp.win32_backend.window import assert_window_owner, post_key

user32 = ctypes.windll.user32


def find_visible_edits(parent_hwnd: int, expected_pid: int) -> list[dict[str, Any]]:
    assert_window_owner(parent_hwnd, expected_pid)
    edits: list[dict[str, Any]] = []

    def _cb(child: int, _: Any) -> bool:
        try:
            if win32gui.IsWindowVisible(child) and win32gui.GetClassName(child) == "Edit":
                rect = win32gui.GetWindowRect(child)
                edits.append(
                    {
                        "hwnd": child,
                        "rect": rect,
                        "text": get_control_text(child, expected_pid),
                    }
                )
        except Exception:
            pass
        return True

    try:
        win32gui.EnumChildWindows(parent_hwnd, _cb, None)
    except Exception:
        pass
    return edits


def get_control_text(hwnd: int, expected_pid: int) -> str:
    assert_window_owner(hwnd, expected_pid)
    length = int(user32.SendMessageW(hwnd, win32con.WM_GETTEXTLENGTH, 0, 0))
    buf = ctypes.create_unicode_buffer(max(length + 4, 256))
    user32.SendMessageW(hwnd, win32con.WM_GETTEXT, len(buf), buf)
    return buf.value


def set_control_text(hwnd: int, expected_pid: int, value: str, *, press_enter: bool = True, wait_sec: float = 0.15) -> str:
    assert_window_owner(hwnd, expected_pid)
    user32.SendMessageW(hwnd, win32con.WM_SETTEXT, 0, str(value))
    time.sleep(0.05)
    if press_enter:
        post_key(hwnd, expected_pid, win32con.VK_RETURN, scan=28)
        time.sleep(wait_sec)
    if win32gui.IsWindow(hwnd):
        return get_control_text(hwnd, expected_pid)
    return str(value)


def wait_for_edit_control(parent_hwnd: int, expected_pid: int, timeout_sec: float = 1.2) -> dict[str, Any] | None:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        edits = find_visible_edits(parent_hwnd, expected_pid)
        if edits:
            return edits[-1]
        time.sleep(0.05)
    return None


def cancel_edit(hwnd: int, expected_pid: int) -> None:
    if win32gui.IsWindow(hwnd):
        post_key(hwnd, expected_pid, win32con.VK_ESCAPE, scan=1)
        time.sleep(0.08)
