"""Non-destructive capability probe for Cubase LE 16 on Windows.

Checks:
1. Cubase executable version, running process, integrity level (UIPI).
2. MIDI Remote API v1 SDK presence, Windows midisrv status, MIDI loopback ports.
3. Key Commands.xml parsing (with HTML entity fix) for key mixing/automation commands.
4. Optional launch into the user's normal desktop session (--launch).
5. Win32 window enumeration, menu tree walk, child controls, PrintWindow capture.
6. Windows UI Automation (UIA) exposure on Cubase windows.
7. WinRT OCR availability (zh-Hans-CN / en-US).

Writes structured JSON results to G:\\work\\cubase-mcp\\runs\\probe_capabilities.json.
Does NOT modify any project, account, or license file.
"""

from __future__ import annotations

import argparse
import ctypes
import html
import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from ctypes import wintypes
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import win32api
import win32con
import win32gui
import win32process
import win32security

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from cubase_mcp.config import DEFAULT_CONFIG  # noqa: E402

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32
advapi32 = ctypes.windll.advapi32
try:
    user32.SetProcessDPIAware()
except Exception:
    pass


def get_file_version(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"exists": False, "path": str(path)}
    try:
        info = win32api.GetFileVersionInfo(str(path), "\\")
        ms = info["FileVersionMS"]
        ls = info["FileVersionLS"]
        ver = f"{win32api.HIWORD(ms)}.{win32api.LOWORD(ms)}.{win32api.HIWORD(ls)}.{win32api.LOWORD(ls)}"
        return {"exists": True, "path": str(path), "file_version": ver}
    except Exception as exc:
        return {"exists": True, "path": str(path), "error": str(exc)}


def get_process_integrity(pid: int) -> str:
    try:
        h_proc = win32api.OpenProcess(win32con.PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        try:
            h_tok = win32security.OpenProcessToken(h_proc, win32con.TOKEN_QUERY)
            try:
                sid, _ = win32security.GetTokenInformation(h_tok, win32security.TokenIntegrityLevel)
                sid_str = win32security.ConvertSidToStringSid(sid)
                mapping = {
                    "S-1-16-4096": "Low",
                    "S-1-16-8192": "Medium",
                    "S-1-16-12288": "High",
                    "S-1-16-16384": "System",
                }
                return mapping.get(sid_str, sid_str)
            finally:
                win32api.CloseHandle(h_tok)
        finally:
            win32api.CloseHandle(h_proc)
    except Exception as exc:
        return f"unknown ({exc})"


def find_cubase_processes() -> list[dict[str, Any]]:
    ps = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "Get-Process | Where-Object { $_.ProcessName -like '*Cubase*' } | Select-Object Id, ProcessName, MainWindowTitle, MainWindowHandle, Path | ConvertTo-Json -Compress",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    out = ps.stdout.strip()
    if not out:
        return []
    data = json.loads(out)
    if isinstance(data, dict):
        data = [data]
    result = []
    for item in data:
        pid = int(item["Id"])
        item["integrity_level"] = get_process_integrity(pid)
        result.append(item)
    return result


def probe_midi_remote() -> dict[str, Any]:
    api_dts = DEFAULT_CONFIG.midi_remote_dir / "Driver Scripts" / ".api" / "v1" / "midiremote_api_v1.d.ts"
    info: dict[str, Any] = {
        "midi_remote_dir": str(DEFAULT_CONFIG.midi_remote_dir),
        "api_dts_exists": api_dts.exists(),
        "api_dts_bytes": api_dts.stat().st_size if api_dts.exists() else 0,
    }
    if api_dts.exists():
        text = api_dts.read_text(encoding="utf-8", errors="replace")
        info["has_channel_eq"] = "class MR_ChannelEQ" in text
        info["has_strip_compressor"] = "class MR_HostStripEffectSlotCompressor" in text
        info["has_insert_viewer"] = "class MR_HostInsertEffectViewer" in text
        info["has_automation_read_write"] = "class MR_AutomationReadValue" in text
        info["has_automation_points_api"] = bool(re.search(r"AutomationPoint|AutomationLane", text, re.I))
        info["has_mixdown_export_api"] = bool(re.search(r"ExportAudioMixdown|Mixdown", text, re.I))
        info["has_import_audio_api"] = bool(re.search(r"ImportAudio", text, re.I))
    ps = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "$svc = Get-Service -Name '*midi*' -ErrorAction SilentlyContinue | Select-Object Name, Status, StartType; "
            "$dev = Get-PnpDevice -Class MEDIA,SoftwareDevice -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -match 'MIDI|loopMIDI|Virtual MIDI' } | Select-Object Status, Class, FriendlyName; "
            "@{services=@($svc); devices=@($dev)} | ConvertTo-Json -Depth 3 -Compress",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if ps.stdout.strip():
        try:
            info["windows_midi"] = json.loads(ps.stdout)
        except Exception as exc:
            info["windows_midi_error"] = str(exc)
    return info


def probe_key_commands() -> dict[str, Any]:
    kc_path = DEFAULT_CONFIG.cubase_appdata / "Key Commands.xml"
    if not kc_path.exists():
        return {"exists": False, "path": str(kc_path)}
    raw = kc_path.read_text(encoding="utf-8", errors="replace")
    # Replace undefined HTML entities like &sup2; with numeric/unicode equivalents
    def _fix_entity(m: re.Match[str]) -> str:
        ent = m.group(0)
        if ent in ("&amp;", "&lt;", "&gt;", "&quot;", "&apos;"):
            return ent
        return html.unescape(ent)

    fixed = re.sub(r"&[A-Za-z][A-Za-z0-9]+;", _fix_entity, raw)
    try:
        root = ET.fromstring(fixed)
    except ET.ParseError as exc:
        return {"exists": True, "path": str(kc_path), "parse_error": str(exc)}

    categories = []
    interesting_commands: dict[str, list[dict[str, Any]]] = {}
    keywords = ("Save", "Export", "Import", "Mixdown", "Pool", "Automation", "Channel", "Project", "Audio", "Locator", "Zoom", "Undo")

    for cat in root.findall("./list[@name='Categories']/item"):
        cat_name_el = cat.find("./string[@name='Name']")
        cat_name = cat_name_el.attrib.get("value", "") if cat_name_el is not None else ""
        categories.append(cat_name)
        cmds_found = []
        for cmd in cat.findall("./list[@name='Commands']/item"):
            name_el = cmd.find("./string[@name='Name']")
            name = name_el.attrib.get("value", "") if name_el is not None else ""
            keys = [k.attrib.get("value", "") for k in cmd.findall("./list[@name='Key']/string")]
            key_single = cmd.find("./string[@name='Key']")
            if key_single is not None:
                keys.append(key_single.attrib.get("value", ""))
            if any(kw.lower() in name.lower() for kw in keywords) and keys:
                cmds_found.append({"name": name, "keys": [k for k in keys if k]})
        if cmds_found:
            interesting_commands[cat_name] = cmds_found[:25]

    return {
        "exists": True,
        "path": str(kc_path),
        "category_count": len(categories),
        "categories": categories,
        "bound_commands_sample": interesting_commands,
    }


def probe_winrt_ocr() -> dict[str, Any]:
    ps = subprocess.run(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "try { "
            "Add-Type -AssemblyName System.Runtime.WindowsRuntime; "
            "[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]; "
            "$langs = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag }); "
            "@{available=$true; languages=$langs} | ConvertTo-Json -Compress "
            "} catch { @{available=$false; error=$_.ToString()} | ConvertTo-Json -Compress }",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if ps.stdout.strip():
        return json.loads(ps.stdout)
    return {"available": False, "stderr": ps.stderr.strip()}


def enum_windows_for_pid(pid: int) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []

    def _cb(hwnd: int, _: Any) -> bool:
        _, wpid = win32process.GetWindowThreadProcessId(hwnd)
        if wpid != pid:
            return True
        visible = bool(win32gui.IsWindowVisible(hwnd))
        if not visible:
            return True
        rect = win32gui.GetWindowRect(hwnd)
        items.append(
            {
                "hwnd": hwnd,
                "class": win32gui.GetClassName(hwnd),
                "title": win32gui.GetWindowText(hwnd),
                "rect": list(rect),
                "width": rect[2] - rect[0],
                "height": rect[3] - rect[1],
                "has_menu": bool(win32gui.GetMenu(hwnd)),
            }
        )
        return True

    win32gui.EnumWindows(_cb, None)
    return items


def dump_menu_tree(hwnd: int, max_items: int = 400) -> list[dict[str, Any]]:
    hmenu = win32gui.GetMenu(hwnd)
    if not hmenu:
        return []
    results: list[dict[str, Any]] = []

    def _walk(menu: int, prefix: str) -> None:
        if len(results) >= max_items:
            return
        count = win32gui.GetMenuItemCount(menu)
        for i in range(max(0, count)):
            buf = ctypes.create_unicode_buffer(256)
            user32.GetMenuStringW(menu, i, buf, 256, 0x0400)  # MF_BYPOSITION
            label = buf.value.strip()
            if not label:
                continue
            full_path = f"{prefix}/{label}" if prefix else label
            sub = win32gui.GetSubMenu(menu, i)
            if sub:
                _walk(sub, full_path)
            else:
                cmd_id = user32.GetMenuItemID(menu, i)
                results.append({"id": int(cmd_id), "path": full_path})

    _walk(hmenu, "")
    return results


def enum_children_summary(hwnd: int, limit: int = 80) -> dict[str, Any]:
    counts: dict[str, int] = {}
    samples: list[dict[str, Any]] = []

    def _cb(child: int, _: Any) -> bool:
        cls = win32gui.GetClassName(child)
        counts[cls] = counts.get(cls, 0) + 1
        if len(samples) < limit and win32gui.IsWindowVisible(child):
            samples.append(
                {
                    "hwnd": child,
                    "class": cls,
                    "title": win32gui.GetWindowText(child)[:80],
                    "rect": list(win32gui.GetWindowRect(child)),
                }
            )
        return True

    try:
        win32gui.EnumChildWindows(hwnd, _cb, None)
    except Exception as exc:
        return {"error": str(exc)}
    return {"class_counts": counts, "visible_samples": samples}


def probe_uia_on_window(hwnd: int, max_nodes: int = 60) -> dict[str, Any]:
    try:
        import comtypes.client

        uia_mod = comtypes.client.GetModule("UIAutomationCore.dll")
        uia = comtypes.client.CreateObject(
            "{ff48dba4-60ef-4201-aa87-54103eef594e}",
            interface=uia_mod.IUIAutomation,
        )
        root = uia.ElementFromHandle(hwnd)
        if not root:
            return {"ok": False, "error": "ElementFromHandle returned null"}
        cond = uia.CreateTrueCondition()
        walker = uia.CreateTreeWalker(cond)
        nodes: list[dict[str, Any]] = []

        def _bfs() -> None:
            queue = [(root, 0)]
            while queue and len(nodes) < max_nodes:
                el, depth = queue.pop(0)
                try:
                    nodes.append(
                        {
                            "depth": depth,
                            "name": el.CurrentName or "",
                            "control_type": int(el.CurrentControlType),
                            "class": el.CurrentClassName or "",
                            "automation_id": el.CurrentAutomationId or "",
                        }
                    )
                    if depth < 3:
                        child = walker.GetFirstChildElement(el)
                        siblings = 0
                        while child and siblings < 30:
                            queue.append((child, depth + 1))
                            child = walker.GetNextSiblingElement(child)
                            siblings += 1
                except Exception:
                    continue

        _bfs()
        return {"ok": True, "node_count": len(nodes), "nodes": nodes}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def test_print_window(hwnd: int, save_path: Path) -> dict[str, Any]:
    from PIL import Image
    import win32ui

    try:
        l, t, r, b = win32gui.GetWindowRect(hwnd)
        w, h = r - l, b - t
        if w <= 0 or h <= 0:
            return {"ok": False, "error": f"invalid rect {(l, t, r, b)}"}
        hwnd_dc = win32gui.GetWindowDC(hwnd)
        src_dc = win32ui.CreateDCFromHandle(hwnd_dc)
        mem_dc = src_dc.CreateCompatibleDC()
        bmp = win32ui.CreateBitmap()
        bmp.CreateCompatibleBitmap(src_dc, w, h)
        mem_dc.SelectObject(bmp)
        res = int(user32.PrintWindow(hwnd, mem_dc.GetSafeHdc(), 2))
        bits = bmp.GetBitmapBits(True)
        img = Image.frombuffer("RGB", (w, h), bits, "raw", "BGRX", 0, 1)
        save_path.parent.mkdir(parents=True, exist_ok=True)
        img.save(save_path)
        win32gui.DeleteObject(bmp.GetHandle())
        mem_dc.DeleteDC()
        src_dc.DeleteDC()
        win32gui.ReleaseDC(hwnd, hwnd_dc)
        arr = img.resize((min(160, w), min(160, h))).convert("L")
        pixels = list(arr.getdata())
        nonzero = sum(1 for p in pixels if p > 5)
        return {
            "ok": bool(res),
            "print_window_flag2_result": res,
            "width": w,
            "height": h,
            "non_black_ratio": round(nonzero / max(1, len(pixels)), 4),
            "saved_to": str(save_path),
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def launch_cubase_if_needed(timeout_sec: int = 90) -> list[dict[str, Any]]:
    procs = find_cubase_processes()
    if procs:
        return procs
    exe = DEFAULT_CONFIG.cubase_exe
    if not exe.exists():
        raise FileNotFoundError(f"Cubase executable not found: {exe}")
    print(f"[probe] Launching Cubase LE 16: {exe}", file=sys.stderr)
    subprocess.Popen([str(exe)], cwd=str(exe.parent))
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        time.sleep(2.0)
        procs = find_cubase_processes()
        if procs:
            pid = int(procs[0]["Id"])
            wins = enum_windows_for_pid(pid)
            meaningful = [w for w in wins if w["width"] >= 400 and w["height"] >= 300]
            if meaningful:
                time.sleep(3.0)
                return find_cubase_processes()
    return find_cubase_processes()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--launch", action="store_true", help="Launch Cubase LE 16 in normal desktop session if not running")
    parser.add_argument("--timeout", type=int, default=90)
    args = parser.parse_args()

    DEFAULT_CONFIG.ensure_dirs()
    self_pid = win32api.GetCurrentProcessId()
    report: dict[str, Any] = {
        "probed_at": datetime.now(timezone.utc).isoformat(),
        "self_pid": self_pid,
        "self_integrity": get_process_integrity(self_pid),
        "cubase_exe": get_file_version(DEFAULT_CONFIG.cubase_exe),
        "midi_remote": probe_midi_remote(),
        "key_commands": probe_key_commands(),
        "winrt_ocr": probe_winrt_ocr(),
    }

    procs = launch_cubase_if_needed(args.timeout) if args.launch else find_cubase_processes()
    report["cubase_processes"] = procs

    if procs:
        pid = int(procs[0]["Id"])
        windows = enum_windows_for_pid(pid)
        report["windows"] = windows
        window_probes = []
        for w in windows:
            hwnd = w["hwnd"]
            if w["width"] < 200 or w["height"] < 100:
                continue
            wp: dict[str, Any] = {
                "hwnd": hwnd,
                "class": w["class"],
                "title": w["title"],
                "rect": w["rect"],
                "children": enum_children_summary(hwnd),
                "uia": probe_uia_on_window(hwnd),
            }
            if w["has_menu"]:
                menu_items = dump_menu_tree(hwnd)
                wp["menu_item_count"] = len(menu_items)
                wp["menu_sample"] = [
                    m for m in menu_items
                    if any(k in m["path"] for k in ("保存", "打开", "新建", "导入", "导出", "缩混", "素材池", "工程设置", "均衡", "自动化", "关闭"))
                ][:60]
                wp["menu_all"] = menu_items
            shot_path = DEFAULT_CONFIG.screenshots_dir / f"probe_{hwnd}.png"
            wp["print_window"] = test_print_window(hwnd, shot_path)
            window_probes.append(wp)
        report["window_probes"] = window_probes

    out_file = DEFAULT_CONFIG.runs_dir / "probe_capabilities.json"
    out_file.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[probe] Saved report to {out_file}", file=sys.stderr)
    # Concise summary on stdout for CLI inspection
    print(json.dumps({
        "self_integrity": report["self_integrity"],
        "cubase_version": report["cubase_exe"].get("file_version"),
        "running_procs": len(procs),
        "midi_remote_api_exists": report["midi_remote"].get("api_dts_exists"),
        "key_commands_categories": report["key_commands"].get("category_count"),
        "winrt_ocr": report["winrt_ocr"],
        "windows_found": len(report.get("windows", [])),
        "output": str(out_file),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
