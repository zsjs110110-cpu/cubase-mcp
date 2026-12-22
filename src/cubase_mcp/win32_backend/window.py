"""PID-scoped window management, PrintWindow capture, and safe interactive guard."""

from __future__ import annotations

import ctypes
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

import win32api
import win32con
import win32gui
import win32process
import win32ui
from PIL import Image

user32 = ctypes.windll.user32
try:
    user32.SetProcessDPIAware()
except Exception:
    pass


class CubaseWindowError(RuntimeError):
    pass


class UserInterventionError(CubaseWindowError):
    pass


@dataclass(frozen=True)
class WindowInfo:
    hwnd: int
    pid: int
    class_name: str
    title: str
    rect: tuple[int, int, int, int]
    has_menu: bool
    is_enabled: bool

    @property
    def width(self) -> int:
        return self.rect[2] - self.rect[0]

    @property
    def height(self) -> int:
        return self.rect[3] - self.rect[1]

    def to_dict(self) -> dict[str, Any]:
        return {
            "hwnd": self.hwnd,
            "pid": self.pid,
            "class_name": self.class_name,
            "title": self.title,
            "rect": list(self.rect),
            "width": self.width,
            "height": self.height,
            "has_menu": self.has_menu,
            "is_enabled": self.is_enabled,
        }


def enum_windows(pid: int, visible_only: bool = True) -> list[WindowInfo]:
    out: list[WindowInfo] = []

    def _cb(hwnd: int, _: Any) -> bool:
        _, wpid = win32process.GetWindowThreadProcessId(hwnd)
        if wpid != pid:
            return True
        if visible_only and not win32gui.IsWindowVisible(hwnd):
            return True
        try:
            rect = win32gui.GetWindowRect(hwnd)
            out.append(
                WindowInfo(
                    hwnd=hwnd,
                    pid=wpid,
                    class_name=win32gui.GetClassName(hwnd),
                    title=win32gui.GetWindowText(hwnd),
                    rect=rect,
                    has_menu=bool(win32gui.GetMenu(hwnd)),
                    is_enabled=bool(win32gui.IsWindowEnabled(hwnd)),
                )
            )
        except Exception:
            pass
        return True

    win32gui.EnumWindows(_cb, None)
    return out


def assert_window_owner(hwnd: int, expected_pid: int) -> None:
    if not hwnd or not win32gui.IsWindow(hwnd):
        raise CubaseWindowError(f"Window handle {hwnd} is no longer valid")
    _, actual_pid = win32process.GetWindowThreadProcessId(hwnd)
    if actual_pid != expected_pid:
        raise CubaseWindowError(
            f"Window ownership mismatch for hwnd={hwnd}: expected pid={expected_pid}, actual pid={actual_pid}"
        )


def find_main_project_window(pid: int) -> WindowInfo | None:
    wins = enum_windows(pid, visible_only=True)
    # Main project window typically has a menu bar and title containing Cubase / 工程
    candidates = [w for w in wins if w.has_menu and w.width >= 600 and w.height >= 400]
    if not candidates:
        candidates = [w for w in wins if w.width >= 600 and w.height >= 400 and "Cubase" in w.title]
    if not candidates:
        return None
    # Prefer the window whose title includes "工程" or "Project", otherwise largest area
    candidates.sort(
        key=lambda w: (
            1 if ("工程" in w.title or "Project" in w.title) else 0,
            1 if w.has_menu else 0,
            w.width * w.height,
        ),
        reverse=True,
    )
    return candidates[0]


def find_modal_or_dialog_windows(pid: int, exclude_hwnds: set[int] | None = None) -> list[WindowInfo]:
    excl = exclude_hwnds or set()
    res = []
    for w in enum_windows(pid, visible_only=True):
        if w.hwnd in excl:
            continue
        if w.class_name in ("#32770", "SteinbergWindowClass") or (not w.has_menu and w.width >= 180 and w.height >= 90):
            if "Tooltip" in w.title or w.class_name in ("IME", "MSCTFIME UI"):
                continue
            res.append(w)
    return res


def find_window_by_title(pid: int, substrings: tuple[str, ...]) -> WindowInfo | None:
    for w in enum_windows(pid, visible_only=True):
        if any(s in w.title for s in substrings):
            return w
    return None


def capture_window_image(hwnd: int, expected_pid: int) -> Image.Image:
    """Capture ONLY the target Cubase window using PrintWindow(PW_RENDERFULLCONTENT=2)."""
    assert_window_owner(hwnd, expected_pid)
    l, t, r, b = win32gui.GetWindowRect(hwnd)
    w, h = r - l, b - t
    if w <= 0 or h <= 0:
        raise CubaseWindowError(f"Invalid window rect {(l, t, r, b)} for hwnd={hwnd}")
    hwnd_dc = win32gui.GetWindowDC(hwnd)
    src_dc = win32ui.CreateDCFromHandle(hwnd_dc)
    mem_dc = src_dc.CreateCompatibleDC()
    bmp = win32ui.CreateBitmap()
    try:
        bmp.CreateCompatibleBitmap(src_dc, w, h)
        mem_dc.SelectObject(bmp)
        res = int(user32.PrintWindow(hwnd, mem_dc.GetSafeHdc(), 2))
        if res == 0:
            # Fallback to flag 0 if flag 2 fails on a classic dialog
            res = int(user32.PrintWindow(hwnd, mem_dc.GetSafeHdc(), 0))
        if res == 0:
            raise CubaseWindowError(f"PrintWindow failed for hwnd={hwnd}")
        bits = bmp.GetBitmapBits(True)
        return Image.frombuffer("RGB", (w, h), bits, "raw", "BGRX", 0, 1).copy()
    finally:
        win32gui.DeleteObject(bmp.GetHandle())
        mem_dc.DeleteDC()
        src_dc.DeleteDC()
        win32gui.ReleaseDC(hwnd, hwnd_dc)


def save_window_screenshot(hwnd: int, expected_pid: int, out_path: Path, crop: tuple[int, int, int, int] | None = None) -> Path:
    img = capture_window_image(hwnd, expected_pid)
    if crop is not None:
        img = img.crop(crop)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    img.save(out_path)
    return out_path


def post_mouse_click(hwnd: int, expected_pid: int, client_x: int, client_y: int, double: bool = False) -> None:
    """Post mouse click messages to a verified Cubase window without stealing focus."""
    assert_window_owner(hwnd, expected_pid)
    lparam = win32api.MAKELONG(int(client_x), int(client_y))
    win32gui.PostMessage(hwnd, win32con.WM_MOUSEMOVE, 0, lparam)
    win32gui.PostMessage(hwnd, win32con.WM_LBUTTONDOWN, win32con.MK_LBUTTON, lparam)
    time.sleep(0.05)
    win32gui.PostMessage(hwnd, win32con.WM_LBUTTONUP, 0, lparam)
    if double:
        time.sleep(0.05)
        win32gui.PostMessage(hwnd, win32con.WM_LBUTTONDBLCLK, win32con.MK_LBUTTON, lparam)
        time.sleep(0.04)
        win32gui.PostMessage(hwnd, win32con.WM_LBUTTONUP, 0, lparam)


def post_right_click(hwnd: int, expected_pid: int, client_x: int, client_y: int) -> None:
    assert_window_owner(hwnd, expected_pid)
    lparam = win32api.MAKELONG(int(client_x), int(client_y))
    win32gui.PostMessage(hwnd, win32con.WM_MOUSEMOVE, 0, lparam)
    win32gui.PostMessage(hwnd, win32con.WM_RBUTTONDOWN, win32con.MK_RBUTTON, lparam)
    time.sleep(0.05)
    win32gui.PostMessage(hwnd, win32con.WM_RBUTTONUP, 0, lparam)


def post_key(hwnd: int, expected_pid: int, vk: int, scan: int = 0) -> None:
    assert_window_owner(hwnd, expected_pid)
    lparam_down = 1 | (scan << 16)
    lparam_up = 1 | (scan << 16) | (1 << 30) | (1 << 31)
    win32gui.PostMessage(hwnd, win32con.WM_KEYDOWN, vk, lparam_down)
    time.sleep(0.02)
    win32gui.PostMessage(hwnd, win32con.WM_KEYUP, vk, lparam_up)


def post_ctrl_key(hwnd: int, expected_pid: int, vk: int) -> None:
    """Use SendInput only when focused inside interactive guard (caller must ensure ownership)."""
    assert_window_owner(hwnd, expected_pid)
    win32api.keybd_event(win32con.VK_CONTROL, 0, 0, 0)
    time.sleep(0.02)
    win32api.keybd_event(vk, 0, 0, 0)
    time.sleep(0.03)
    win32api.keybd_event(vk, 0, win32con.KEYEVENTF_KEYUP, 0)
    time.sleep(0.02)
    win32api.keybd_event(win32con.VK_CONTROL, 0, win32con.KEYEVENTF_KEYUP, 0)


@contextmanager
def interactive_guard(hwnd: int, expected_pid: int, *, bring_topmost: bool = False, focus: bool = False, restore_cursor: bool = True) -> Iterator[dict[str, Any]]:
    """Temporarily elevate/focus a Cubase window and strictly restore prior state afterward."""
    assert_window_owner(hwnd, expected_pid)
    prev_fg = win32gui.GetForegroundWindow()
    prev_cursor = win32gui.GetCursorPos()
    prev_exstyle = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
    was_topmost = bool(prev_exstyle & win32con.WS_EX_TOPMOST)
    state: dict[str, Any] = {"prev_fg": prev_fg, "prev_cursor": prev_cursor, "was_topmost": was_topmost}
    try:
        if bring_topmost and not was_topmost:
            win32gui.SetWindowPos(
                hwnd,
                win32con.HWND_TOPMOST,
                0, 0, 0, 0,
                win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_NOACTIVATE,
            )
            time.sleep(0.08)
        if focus:
            try:
                win32gui.SetForegroundWindow(hwnd)
            except Exception:
                # AttachThreadInput fallback only if needed
                cur_tid = win32api.GetCurrentThreadId()
                tgt_tid, _ = win32process.GetWindowThreadProcessId(hwnd)
                user32.AttachThreadInput(cur_tid, tgt_tid, True)
                try:
                    win32gui.SetForegroundWindow(hwnd)
                finally:
                    user32.AttachThreadInput(cur_tid, tgt_tid, False)
            time.sleep(0.12)
        yield state
    finally:
        if restore_cursor:
            try:
                win32api.SetCursorPos(prev_cursor)
            except Exception:
                pass
        if bring_topmost and not was_topmost:
            try:
                if win32gui.IsWindow(hwnd):
                    win32gui.SetWindowPos(
                        hwnd,
                        win32con.HWND_NOTOPMOST,
                        0, 0, 0, 0,
                        win32con.SWP_NOMOVE | win32con.SWP_NOSIZE | win32con.SWP_NOACTIVATE,
                    )
            except Exception:
                pass
        if focus and prev_fg and prev_fg != hwnd and win32gui.IsWindow(prev_fg):
            try:
                win32gui.SetForegroundWindow(prev_fg)
            except Exception:
                pass
