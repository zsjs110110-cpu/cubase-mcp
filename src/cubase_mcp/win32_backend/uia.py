"""Native Windows UI Automation (IUIAutomation) helpers for dialogs and accessible controls."""

from __future__ import annotations

from typing import Any

import comtypes.client

from cubase_mcp.win32_backend.window import assert_window_owner


def _get_uia():
    mod = comtypes.client.GetModule("UIAutomationCore.dll")
    uia = comtypes.client.CreateObject(
        "{ff48dba4-60ef-4201-aa87-54103eef594e}",
        interface=mod.IUIAutomation,
    )
    return uia, mod


def list_uia_controls(hwnd: int, expected_pid: int, max_nodes: int = 120, max_depth: int = 5) -> list[dict[str, Any]]:
    assert_window_owner(hwnd, expected_pid)
    uia, _ = _get_uia()
    root = uia.ElementFromHandle(hwnd)
    if not root:
        return []
    cond = uia.CreateTrueCondition()
    walker = uia.CreateTreeWalker(cond)
    out: list[dict[str, Any]] = []
    queue = [(root, 0)]
    while queue and len(out) < max_nodes:
        el, depth = queue.pop(0)
        try:
            r = el.CurrentBoundingRectangle
            out.append(
                {
                    "depth": depth,
                    "name": el.CurrentName or "",
                    "control_type": int(el.CurrentControlType),
                    "class": el.CurrentClassName or "",
                    "automation_id": el.CurrentAutomationId or "",
                    "rect": [int(r.left), int(r.top), int(r.right), int(r.bottom)],
                    "enabled": bool(el.CurrentIsEnabled),
                }
            )
            if depth < max_depth:
                child = walker.GetFirstChildElement(el)
                n = 0
                while child and n < 50:
                    queue.append((child, depth + 1))
                    child = walker.GetNextSiblingElement(child)
                    n += 1
        except Exception:
            continue
    return out


def find_uia_element_by_name(hwnd: int, expected_pid: int, names: list[str], control_type: int | None = None) -> Any | None:
    assert_window_owner(hwnd, expected_pid)
    uia, _ = _get_uia()
    root = uia.ElementFromHandle(hwnd)
    if not root:
        return None
    for name in names:
        cond = uia.CreatePropertyCondition(30005, name)  # UIA_NamePropertyId
        if control_type is not None:
            cond = uia.CreateAndCondition(cond, uia.CreatePropertyCondition(30003, control_type))
        el = root.FindFirst(4, cond)  # TreeScope_Descendants
        if el:
            return el
    return None
