"""Cubase process detection, version check, integrity/UIPI check, and normal-desktop launch.

Uses native Win32 APIs (CreateToolhelp32Snapshot / EnumWindows / QueryFullProcessImageNameW)
instead of spawning PowerShell, for speed, reliability, and zero escaping issues.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import subprocess
import time
from pathlib import Path
from typing import Any

import win32api
import win32con
import win32gui
import win32process
import win32security

from cubase_mcp.config import AppConfig, DEFAULT_CONFIG

kernel32 = ctypes.windll.kernel32
TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


def get_file_version(path: Path) -> str | None:
    if not path.exists():
        return None
    try:
        info = win32api.GetFileVersionInfo(str(path), "\\")
        ms = info["FileVersionMS"]
        ls = info["FileVersionLS"]
        return f"{win32api.HIWORD(ms)}.{win32api.LOWORD(ms)}.{win32api.HIWORD(ls)}.{win32api.LOWORD(ls)}"
    except Exception:
        return None


def get_integrity_level(pid: int) -> str:
    try:
        h_proc = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            h_tok = win32security.OpenProcessToken(h_proc, win32con.TOKEN_QUERY)
            try:
                sid, _ = win32security.GetTokenInformation(h_tok, win32security.TokenIntegrityLevel)
                sid_str = win32security.ConvertSidToStringSid(sid)
                return {
                    "S-1-16-4096": "Low",
                    "S-1-16-8192": "Medium",
                    "S-1-16-12288": "High",
                    "S-1-16-16384": "System",
                }.get(sid_str, sid_str)
            finally:
                win32api.CloseHandle(h_tok)
        finally:
            win32api.CloseHandle(h_proc)
    except Exception as exc:
        return f"unknown:{exc}"


def _query_process_image(pid: int) -> str:
    try:
        h = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            buf = ctypes.create_unicode_buffer(1024)
            size = wt.DWORD(len(buf))
            ok = kernel32.QueryFullProcessImageNameW(int(h), 0, buf, ctypes.byref(size))
            return buf.value if ok else ""
        finally:
            win32api.CloseHandle(h)
    except Exception:
        return ""


def _visible_top_windows(pid: int) -> list[tuple[int, str, str, tuple[int, int, int, int]]]:
    res: list[tuple[int, str, str, tuple[int, int, int, int]]] = []

    def _cb(hwnd: int, _: Any) -> bool:
        if win32gui.IsWindowVisible(hwnd):
            _, wpid = win32process.GetWindowThreadProcessId(hwnd)
            if wpid == pid:
                res.append((hwnd, win32gui.GetClassName(hwnd), win32gui.GetWindowText(hwnd), win32gui.GetWindowRect(hwnd)))
        return True

    win32gui.EnumWindows(_cb, None)
    return res


def list_cubase_processes() -> list[dict[str, Any]]:
    """Return running Cubase processes with PID, path, main window title, and integrity level."""
    self_il = get_integrity_level(win32api.GetCurrentProcessId())
    found: dict[int, tuple[str, str]] = {}

    # 1. Enumerate via Toolhelp32 snapshot
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap and snap != INVALID_HANDLE_VALUE:
        try:
            pe = PROCESSENTRY32W()
            pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            ok = kernel32.Process32FirstW(snap, ctypes.byref(pe))
            while ok:
                exe_name = pe.szExeFile
                if "cubase" in exe_name.lower():
                    pid = int(pe.th32ProcessID)
                    found[pid] = (exe_name, _query_process_image(pid))
                ok = kernel32.Process32NextW(snap, ctypes.byref(pe))
        finally:
            kernel32.CloseHandle(snap)

    # 2. Also cross-check via visible Steinberg/Cubase windows (handles sandboxed Toolhelp views)
    def _win_cb(hwnd: int, _: Any) -> bool:
        try:
            if not win32gui.IsWindowVisible(hwnd):
                return True
            cls = win32gui.GetClassName(hwnd)
            title = win32gui.GetWindowText(hwnd)
            if cls.startswith("SteinbergWindowClass") or ("Cubase" in title and "Chrome" not in cls and "Code" not in cls):
                _, wpid = win32process.GetWindowThreadProcessId(hwnd)
                if wpid not in found:
                    img = _query_process_image(wpid)
                    if img and "cubase" in Path(img).name.lower():
                        found[wpid] = (Path(img).name, img)
                    elif cls.startswith("SteinbergWindowClass") and not img:
                        found[wpid] = ("Cubase 16.exe", "")
        except Exception:
            pass
        return True

    win32gui.EnumWindows(_win_cb, None)

    items = []
    for pid, (exe_name, path) in sorted(found.items()):
        il = get_integrity_level(pid)
        wins = _visible_top_windows(pid)
        main_title = ""
        if wins:
            wins_sorted = sorted(wins, key=lambda w: (w[3][2] - w[3][0]) * (w[3][3] - w[3][1]), reverse=True)
            main_title = wins_sorted[0][2]
        items.append(
            {
                "pid": pid,
                "process_name": Path(exe_name).stem,
                "main_window_title": main_title,
                "path": path,
                "integrity_level": il,
                "self_integrity_level": self_il,
                "uipi_compatible": (il == self_il or self_il in ("High", "System") or il.startswith("unknown:")),
            }
        )
    return items


def check_process_alive(pid: int) -> bool:
    try:
        h = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            code = win32process.GetExitCodeProcess(h)
            return code == win32con.STILL_ACTIVE
        finally:
            win32api.CloseHandle(h)
    except Exception:
        # Fallback: check if any window still belongs to this PID
        return bool(_visible_top_windows(pid))


def launch_cubase(config: AppConfig = DEFAULT_CONFIG, timeout_sec: float = 90.0) -> dict[str, Any]:
    procs = list_cubase_processes()
    if procs:
        return procs[0]
    exe = config.cubase_exe
    if not exe.exists():
        raise FileNotFoundError(f"Cubase executable not found: {exe}")
    subprocess.Popen([str(exe)], cwd=str(exe.parent))
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        time.sleep(1.5)
        procs = list_cubase_processes()
        if procs:
            pid = procs[0]["pid"]
            wins = _visible_top_windows(pid)
            if any((r[2] - r[0]) >= 400 and (r[3] - r[1]) >= 300 for _, _, _, r in wins):
                time.sleep(2.0)
                return list_cubase_processes()[0]
    raise TimeoutError(f"Timed out waiting for Cubase LE 16 window after {timeout_sec}s")
