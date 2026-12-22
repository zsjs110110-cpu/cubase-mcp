import ctypes, ctypes.wintypes as wt, json, subprocess, win32api, win32con, win32gui, win32process

wins = []
def cb(h, _):
    if win32gui.IsWindowVisible(h):
        t = win32gui.GetWindowText(h)
        if t and any(k in t for k in ("Cubase", "安全", "许可", "Steinberg", "Hub")):
            _, pid = win32process.GetWindowThreadProcessId(h)
            wins.append((h, pid, win32gui.GetClassName(h), t, win32gui.GetWindowRect(h)))
    return True
win32gui.EnumWindows(cb, None)
print("EnumWindows:", wins)

r = subprocess.run(
    ["powershell", "-NoProfile", "-Command", "Get-Process | Where-Object { $_.ProcessName -like '*Cubase*' } | Select-Object Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress"],
    capture_output=True
)
print("PS rc:", r.returncode, "bytes:", r.stdout, "err:", r.stderr)
