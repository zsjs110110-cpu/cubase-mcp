<#
Persistent NDJSON stdin/stdout Win32/UIA/WinRT-OCR worker for Cubase LE 16.
Runs in the caller's normal Windows Integrity Level (NO auto-elevation, NO sandbox bypass).
All diagnostics go to stderr; stdout is strictly one JSON line per command.
#>
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationTypes  -ErrorAction SilentlyContinue

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class CbWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int pid);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool GetClientRect(IntPtr hWnd, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT p);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, int nFlags);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool PostMessageW(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr SendMessageW(IntPtr hWnd, int msg, IntPtr wParam, string lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr SendMessageW(IntPtr hWnd, int msg, IntPtr wParam, StringBuilder lParam);
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SendMessageW(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr hMenu, int nPos);
    [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr hMenu);
    [DllImport("user32.dll")] public static extern int GetMenuItemID(IntPtr hMenu, int nPos);
    [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr hMenu, int uId, uint uFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuStringW(IntPtr hMenu, int uIDItem, StringBuilder lpString, int cchMax, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(int idAttach, int idAttachTo, bool fAttach);
    [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION u;
    }
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    public static string WinText(IntPtr h) {
        var sb = new StringBuilder(512);
        GetWindowTextW(h, sb, sb.Capacity);
        return sb.ToString();
    }
    public static string WinClass(IntPtr h) {
        var sb = new StringBuilder(256);
        GetClassNameW(h, sb, sb.Capacity);
        return sb.ToString();
    }
    public static int WinPid(IntPtr h) {
        int p = 0;
        GetWindowThreadProcessId(h, out p);
        return p;
    }
    public static string EditText(IntPtr h) {
        int len = (int)SendMessageW(h, 0x000E, IntPtr.Zero, IntPtr.Zero); // WM_GETTEXTLENGTH
        var sb = new StringBuilder(Math.Max(len + 4, 256));
        SendMessageW(h, 0x000D, (IntPtr)sb.Capacity, sb); // WM_GETTEXT
        return sb.ToString();
    }
    public static List<IntPtr> GetWindowsForPid(int targetPid, bool visibleOnly) {
        var res = new List<IntPtr>();
        EnumWindows((h, l) => {
            if (visibleOnly && !IsWindowVisible(h)) return true;
            if (WinPid(h) == targetPid) res.Add(h);
            return true;
        }, IntPtr.Zero);
        return res;
    }
    public static List<IntPtr> GetChildWindows(IntPtr parent, bool visibleOnly) {
        var res = new List<IntPtr>();
        EnumChildWindows(parent, (h, l) => {
            if (visibleOnly && !IsWindowVisible(h)) return true;
            res.Add(h);
            return true;
        }, IntPtr.Zero);
        return res;
    }
    public static void SendLeftClick(bool doubleClick) {
        var down = new INPUT { type = 0, u = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = 0x0002 } } };
        var up   = new INPUT { type = 0, u = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = 0x0004 } } };
        if (doubleClick) {
            SendInput(4, new[] { down, up, down, up }, Marshal.SizeOf(typeof(INPUT)));
        } else {
            SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
        }
    }
    public static void SendRightClick() {
        var down = new INPUT { type = 0, u = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = 0x0008 } } };
        var up   = new INPUT { type = 0, u = new INPUTUNION { mi = new MOUSEINPUT { dwFlags = 0x0010 } } };
        SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
    }
    public static void SendUnicodeString(string text) {
        if (string.IsNullOrEmpty(text)) return;
        var list = new List<INPUT>();
        foreach (char ch in text) {
            list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = 0x0004 } } });
            list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = 0x0004 | 0x0002 } } });
        }
        SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
    public static void SendVk(ushort vk, bool ctrl, bool shift, bool alt) {
        var list = new List<INPUT>();
        if (ctrl)  list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x11 } } });
        if (shift) list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x10 } } });
        if (alt)   list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x12 } } });
        list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk } } });
        list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk, dwFlags = 0x0002 } } });
        if (alt)   list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x12, dwFlags = 0x0002 } } });
        if (shift) list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x10, dwFlags = 0x0002 } } });
        if (ctrl)  list.Add(new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x11, dwFlags = 0x0002 } } });
        SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
    }
    public static void MouseWheelAt(int delta) {
        var inp = new INPUT { type = 0, u = new INPUTUNION { mi = new MOUSEINPUT { mouseData = unchecked((uint)delta), dwFlags = 0x0800 } } };
        SendInput(1, new[] { inp }, Marshal.SizeOf(typeof(INPUT)));
    }
}
"@

[void][CbWin32]::SetProcessDPIAware()

# Initialize WinRT OCR lazily
$script:OcrReady = $false
function Ensure-WinRtOcr {
    if ($script:OcrReady) { return }
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    [void][Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    [void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    [void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
    [void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
    [void][Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
    $script:OcrReady = $true
}

function Await-WinRt($WinRtTask, $ResultType) {
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $netTask = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

function Get-SelfIntegrity {
    try {
        $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        foreach ($g in $id.Groups) {
            $sid = $g.Value
            if ($sid -eq 'S-1-16-16384') { return 'System' }
            if ($sid -eq 'S-1-16-12288') { return 'High' }
            if ($sid -eq 'S-1-16-8192')  { return 'Medium' }
            if ($sid -eq 'S-1-16-4096')  { return 'Low' }
        }
        $p = New-Object System.Security.Principal.WindowsPrincipal($id)
        if ($p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) { return 'High' }
    } catch {}
    return 'Unknown'
}

function Assert-Owner([IntPtr]$hwnd, [int]$expectedPid) {
    if ($hwnd -eq [IntPtr]::Zero -or -not [CbWin32]::IsWindow($hwnd)) {
        throw "INVALID_HWND: window $hwnd no longer exists"
    }
    $actual = [CbWin32]::WinPid($hwnd)
    if ($actual -ne $expectedPid) {
        throw "OWNER_MISMATCH: expected pid=$expectedPid, actual pid=$actual for hwnd=$hwnd"
    }
}

function Get-WindowInfo([IntPtr]$h) {
    $r = New-Object CbWin32+RECT
    [void][CbWin32]::GetWindowRect($h, [ref]$r)
    $cr = New-Object CbWin32+RECT
    [void][CbWin32]::GetClientRect($h, [ref]$cr)
    $org = New-Object CbWin32+POINT
    [void][CbWin32]::ClientToScreen($h, [ref]$org)
    $dpi = 96
    try { $dpi = [CbWin32]::GetDpiForWindow($h) } catch {}
    $menu = [CbWin32]::GetMenu($h)
    return @{
        hwnd = $h.ToInt64()
        pid = [CbWin32]::WinPid($h)
        class_name = [CbWin32]::WinClass($h)
        title = [CbWin32]::WinText($h)
        rect = @($r.Left, $r.Top, $r.Right, $r.Bottom)
        width = $r.Right - $r.Left
        height = $r.Bottom - $r.Top
        client_origin = @($org.X, $org.Y)
        client_size = @($cr.Right, $cr.Bottom)
        dpi = [int]$dpi
        has_menu = ($menu -ne [IntPtr]::Zero)
        is_enabled = [CbWin32]::IsWindowEnabled($h)
        is_iconic = [CbWin32]::IsIconic($h)
    }
}

function Normalize-MenuLabel([string]$s) {
    if (-not $s) { return '' }
    $base = ($s -split "`t", 2)[0]
    $base = $base.Replace('&', '').Trim()
    $base = [regex]::Replace($base, '[\.…]+$', '').Trim()
    return $base
}

function Walk-MenuTree([IntPtr]$hMenu, [string]$prefix, [System.Collections.ArrayList]$out) {
    $cnt = [CbWin32]::GetMenuItemCount($hMenu)
    for ($i = 0; $i -lt $cnt; $i++) {
        $sb = New-Object System.Text.StringBuilder 256
        [void][CbWin32]::GetMenuStringW($hMenu, $i, $sb, 256, 0x0400)
        $raw = $sb.ToString().Trim()
        if (-not $raw) { continue }
        $norm = Normalize-MenuLabel $raw
        $path = if ($prefix) { "$prefix/$norm" } else { $norm }
        $sub = [CbWin32]::GetSubMenu($hMenu, $i)
        if ($sub -ne [IntPtr]::Zero) {
            Walk-MenuTree $sub $path $out
        } else {
            $id = [CbWin32]::GetMenuItemID($hMenu, $i)
            $st = [CbWin32]::GetMenuState($hMenu, $i, 0x0400)
            $enabled = -not (($st -band 0x0001) -or ($st -band 0x0002))
            $checked = [bool]($st -band 0x0008)
            if ($id -gt 0) {
                [void]$out.Add(@{
                    id = $id
                    path = $path
                    raw_label = $raw
                    enabled = $enabled
                    checked = $checked
                })
            }
        }
    }
}

function Capture-WindowBitmap([IntPtr]$hwnd, [int]$expectedPid) {
    Assert-Owner $hwnd $expectedPid
    $r = New-Object CbWin32+RECT
    [void][CbWin32]::GetWindowRect($hwnd, [ref]$r)
    $w = $r.Right - $r.Left
    $ht = $r.Bottom - $r.Top
    if ($w -le 0 -or $ht -le 0) { throw "INVALID_RECT: ${w}x${ht}" }
    $bmp = New-Object System.Drawing.Bitmap($w, $ht, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $dc = $g.GetHdc()
    try {
        $ok = [CbWin32]::PrintWindow($hwnd, $dc, 2)
        if (-not $ok) {
            $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
            $ok = [CbWin32]::PrintWindow($hwnd, $dc, 0)
            if (-not $ok) {
                $err2 = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
                throw "PRINTWINDOW_FAILED: flag2_err=$err flag0_err=$err2"
            }
        }
    } finally {
        $g.ReleaseHdc($dc)
        $g.Dispose()
    }
    return $bmp
}

function Invoke-OcrOnFile([string]$imgPath, [string]$lang = 'zh-Hans-CN') {
    Ensure-WinRtOcr
    $abs = [System.IO.Path]::GetFullPath($imgPath)
    $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($abs)) ([Windows.Storage.StorageFile])
    $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $langObj = [Windows.Globalization.Language]::new($lang)
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($langObj)
    if (-not $engine) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    $result = Await-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $stream.Dispose()
    $lines = @()
    foreach ($ln in $result.Lines) {
        $words = @()
        foreach ($wd in $ln.Words) {
            $br = $wd.BoundingRect
            $words += @{ text = $wd.Text; x = [int]$br.X; y = [int]$br.Y; w = [int]$br.Width; h = [int]$br.Height }
        }
        $lines += @{ text = $ln.Text; words = $words }
    }
    return @{ text = $result.Text; lines = $lines; language = $engine.RecognizerLanguage.LanguageTag }
}

function With-InteractiveGuard([IntPtr]$hwnd, [int]$expectedPid, [bool]$bringTop, [bool]$focus, [bool]$restoreCursor, [scriptblock]$action) {
    Assert-Owner $hwnd $expectedPid
    $prevFg = [CbWin32]::GetForegroundWindow()
    $prevPt = New-Object CbWin32+POINT
    [void][CbWin32]::GetCursorPos([ref]$prevPt)
    $exStyle = [CbWin32]::GetWindowLongW($hwnd, -20)
    $wasTop = [bool]($exStyle -band 0x0008)
    try {
        if ([CbWin32]::IsIconic($hwnd)) {
            [void][CbWin32]::ShowWindow($hwnd, 9) # SW_RESTORE
            Start-Sleep -Milliseconds 120
        }
        if ($bringTop -and -not $wasTop) {
            [void][CbWin32]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0043) # NOMOVE|NOSIZE|SHOWWINDOW
            Start-Sleep -Milliseconds 90
        }
        if ($focus) {
            $fgOk = [CbWin32]::SetForegroundWindow($hwnd)
            if (-not $fgOk) {
                $curTid = [CbWin32]::GetCurrentThreadId()
                $dummy = 0
                $tgtTid = [CbWin32]::GetWindowThreadProcessId($hwnd, [ref]$dummy)
                [void][CbWin32]::AttachThreadInput($curTid, $tgtTid, $true)
                try { [void][CbWin32]::SetForegroundWindow($hwnd) } finally { [void][CbWin32]::AttachThreadInput($curTid, $tgtTid, $false) }
            }
            Start-Sleep -Milliseconds 120
        }
        return & $action
    } finally {
        if ($restoreCursor) {
            [void][CbWin32]::SetCursorPos($prevPt.X, $prevPt.Y)
        }
        if ($bringTop -and -not $wasTop -and [CbWin32]::IsWindow($hwnd)) {
            [void][CbWin32]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x0013) # NOMOVE|NOSIZE|NOACTIVATE
        }
        if ($focus -and $prevFg -ne [IntPtr]::Zero -and $prevFg -ne $hwnd -and [CbWin32]::IsWindow($prevFg)) {
            [void][CbWin32]::SetForegroundWindow($prevFg)
        }
    }
}

function Ensure-Dir([string]$path) {
    $dir = [System.IO.Path]::GetDirectoryName($path)
    if ($dir -and -not (Test-Path $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
}

function Handle-Command($req) {
    $cmd = $req.cmd
    switch ($cmd) {
        'ping' {
            return @{
                ok = $true
                self_pid = $PID
                self_integrity = Get-SelfIntegrity
                ps_version = $PSVersionTable.PSVersion.ToString()
            }
        }
        'list_processes' {
            $procs = @(Get-Process | Where-Object { $_.ProcessName -like '*Cubase*' } | ForEach-Object {
                @{
                    pid = $_.Id
                    process_name = $_.ProcessName
                    main_window_title = $_.MainWindowTitle
                    main_window_handle = $_.MainWindowHandle.ToInt64()
                    path = $_.Path
                }
            })
            return @{ ok = $true; self_integrity = Get-SelfIntegrity; processes = $procs }
        }
        'list_windows' {
            $targetPid = [int]$req.pid
            $vis = if ($null -ne $req.visible_only) { [bool]$req.visible_only } else { $true }
            $wins = @([CbWin32]::GetWindowsForPid($targetPid, $vis) | ForEach-Object { Get-WindowInfo $_ })
            return @{ ok = $true; windows = $wins }
        }
        'list_children' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            $vis = if ($null -ne $req.visible_only) { [bool]$req.visible_only } else { $true }
            $children = @([CbWin32]::GetChildWindows($hwnd, $vis) | ForEach-Object {
                $cls = [CbWin32]::WinClass($_)
                $r = New-Object CbWin32+RECT
                [void][CbWin32]::GetWindowRect($_, [ref]$r)
                $txt = if ($cls -eq 'Edit') { [CbWin32]::EditText($_) } else { [CbWin32]::WinText($_) }
                @{
                    hwnd = $_.ToInt64()
                    class_name = $cls
                    text = $txt
                    rect = @($r.Left, $r.Top, $r.Right, $r.Bottom)
                    width = $r.Right - $r.Left
                    height = $r.Bottom - $r.Top
                    enabled = [CbWin32]::IsWindowEnabled($_)
                }
            })
            return @{ ok = $true; children = $children }
        }
        'screenshot_screen_window' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $outPath = [string]$req.out_path
            Ensure-Dir $outPath
            return With-InteractiveGuard $hwnd $targetPid $true $true $false {
                Start-Sleep -Milliseconds 180
                $r = New-Object CbWin32+RECT
                [void][CbWin32]::GetWindowRect($hwnd, [ref]$r)
                $w = $r.Right - $r.Left
                $ht = $r.Bottom - $r.Top
                if ($w -le 0 -or $ht -le 0) { throw "INVALID_RECT: ${w}x${ht}" }
                # Verify center & corners belong strictly to target Cubase PID (never capture other apps)
                $pts = @(
                    @([int]($r.Left + $w / 2), [int]($r.Top + $ht / 2)),
                    @([int]($r.Left + 12), [int]($r.Top + 12)),
                    @([int]($r.Right - 12), [int]($r.Bottom - 12))
                )
                foreach ($xy in $pts) {
                    $cp = New-Object CbWin32+POINT
                    $cp.X = $xy[0]; $cp.Y = $xy[1]
                    $hit = [CbWin32]::WindowFromPoint($cp)
                    if ([CbWin32]::WinPid($hit) -ne $targetPid) {
                        throw "OCCLUDED_REFUSED: screen point ($($xy[0]),$($xy[1])) hit pid=$([CbWin32]::WinPid($hit)) != target pid=$targetPid"
                    }
                }
                $bmp = New-Object System.Drawing.Bitmap($w, $ht, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
                $g = [System.Drawing.Graphics]::FromImage($bmp)
                try {
                    $g.CopyFromScreen($r.Left, $r.Top, 0, 0, [System.Drawing.Size]::new($w, $ht))
                    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
                    return @{ ok = $true; path = $outPath; width = $w; height = $ht; method = 'screen_window_rect_verified' }
                } finally {
                    $g.Dispose()
                    $bmp.Dispose()
                }
            }
        }
        'pixel_stats' {
            # Return brightness/white-ratio stats of a small window crop (e.g. checkbox checkmark detection)
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $cx = [int]$req.x; $cy = [int]$req.y; $cw = [int]$req.w; $ch = [int]$req.h
            $bmp = Capture-WindowBitmap $hwnd $targetPid
            try {
                $cx = [Math]::Max(0, [Math]::Min($bmp.Width - 1, $cx))
                $cy = [Math]::Max(0, [Math]::Min($bmp.Height - 1, $cy))
                $cw = [Math]::Max(1, [Math]::Min($bmp.Width - $cx, $cw))
                $ch = [Math]::Max(1, [Math]::Min($bmp.Height - $cy, $ch))
                $bright = 0; $yellow = 0; $total = 0; $sumLuma = 0.0; $sumR = 0.0; $sumG = 0.0; $sumB = 0.0
                for ($y = $cy; $y -lt ($cy + $ch); $y++) {
                    for ($x = $cx; $x -lt ($cx + $cw); $x++) {
                        $c = $bmp.GetPixel($x, $y)
                        $sumR += $c.R; $sumG += $c.G; $sumB += $c.B
                        $luma = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
                        $sumLuma += $luma
                        if ($luma -gt 160) { $bright++ }
                        if ($c.R -gt 160 -and $c.G -gt 120 -and $c.B -lt 100) { $yellow++ }
                        $total++
                    }
                }
                $denom = [Math]::Max(1, $total)
                return @{
                    ok = $true
                    bright_ratio = [Math]::Round($bright / $denom, 4)
                    yellow_ratio = [Math]::Round($yellow / $denom, 4)
                    mean_luma = [Math]::Round($sumLuma / $denom, 2)
                    mean_r = [Math]::Round($sumR / $denom, 2)
                    mean_g = [Math]::Round($sumG / $denom, 2)
                    mean_b = [Math]::Round($sumB / $denom, 2)
                    bright_pixels = $bright
                    total_pixels = $total
                }
            } finally {
                $bmp.Dispose()
            }
        }
        'screenshot' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $outPath = [string]$req.out_path
            Ensure-Dir $outPath
            $bmp = Capture-WindowBitmap $hwnd $targetPid
            try {
                if ($null -ne $req.crop -and $req.crop.Count -eq 4) {
                    $cx = [int]$req.crop[0]; $cy = [int]$req.crop[1]; $cw = [int]$req.crop[2]; $ch = [int]$req.crop[3]
                    $cx = [Math]::Max(0, [Math]::Min($bmp.Width - 1, $cx))
                    $cy = [Math]::Max(0, [Math]::Min($bmp.Height - 1, $cy))
                    $cw = [Math]::Max(1, [Math]::Min($bmp.Width - $cx, $cw))
                    $ch = [Math]::Max(1, [Math]::Min($bmp.Height - $cy, $ch))
                    $cropBmp = $bmp.Clone([System.Drawing.Rectangle]::new($cx, $cy, $cw, $ch), $bmp.PixelFormat)
                    try { $cropBmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png) } finally { $cropBmp.Dispose() }
                    return @{ ok = $true; path = $outPath; width = $cw; height = $ch; full_width = $bmp.Width; full_height = $bmp.Height }
                } else {
                    $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
                    return @{ ok = $true; path = $outPath; width = $bmp.Width; height = $bmp.Height }
                }
            } finally {
                $bmp.Dispose()
            }
        }
        'ocr_window' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $lang = if ($req.lang) { [string]$req.lang } else { 'zh-Hans-CN' }
            $upscale = if ($null -ne $req.upscale) { [double]$req.upscale } else { 2.0 }
            $invert = if ($null -ne $req.invert) { [bool]$req.invert } else { $false }
            $shearX = if ($null -ne $req.shear_x) { [single]$req.shear_x } else { [single]0.0 }
            $padPx = if ($null -ne $req.pad) { [int]$req.pad } else { 0 }
            $contrast = if ($null -ne $req.contrast) { [single]$req.contrast } else { [single]1.0 }
            $tmpPath = if ($req.tmp_path) { [string]$req.tmp_path } else { [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "cb_ocr_$PID.png") }
            Ensure-Dir $tmpPath
            $bmp = Capture-WindowBitmap $hwnd $targetPid
            $cropRect = $null
            try {
                $work = $bmp
                if ($null -ne $req.crop -and $req.crop.Count -eq 4) {
                    $cx = [int]$req.crop[0]; $cy = [int]$req.crop[1]; $cw = [int]$req.crop[2]; $ch = [int]$req.crop[3]
                    $cx = [Math]::Max(0, [Math]::Min($bmp.Width - 1, $cx))
                    $cy = [Math]::Max(0, [Math]::Min($bmp.Height - 1, $cy))
                    $cw = [Math]::Max(1, [Math]::Min($bmp.Width - $cx, $cw))
                    $ch = [Math]::Max(1, [Math]::Min($bmp.Height - $cy, $ch))
                    $cropRect = @($cx, $cy, $cw, $ch)
                    $work = $bmp.Clone([System.Drawing.Rectangle]::new($cx, $cy, $cw, $ch), $bmp.PixelFormat)
                }
                if ($upscale -ne 1.0 -or $invert -or $shearX -ne 0.0 -or $padPx -gt 0) {
                    $extraShearW = [int][Math]::Ceiling([Math]::Abs($shearX) * $work.Height)
                    $nw = [int][Math]::Max(1, [Math]::Round(($work.Width + $padPx * 2 + $extraShearW) * $upscale))
                    $nh = [int][Math]::Max(1, [Math]::Round(($work.Height + $padPx * 2) * $upscale))
                    $scaled = New-Object System.Drawing.Bitmap($nw, $nh)
                    $sg = [System.Drawing.Graphics]::FromImage($scaled)
                    $sg.Clear($(if ($invert) { [System.Drawing.Color]::White } else { [System.Drawing.Color]::Transparent }))
                    $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $mat = $null
                    if ($padPx -gt 0 -or $shearX -ne 0.0) {
                        $mat = New-Object System.Drawing.Drawing2D.Matrix
                        $mat.Translate([single]($padPx * $upscale), [single]($padPx * $upscale))
                        if ($shearX -ne 0.0) { $mat.Shear($shearX, [single]0.0) }
                        $sg.Transform = $mat
                    }
                    $dw = [int][Math]::Round($work.Width * $upscale)
                    $dh = [int][Math]::Round($work.Height * $upscale)
                    if ($invert) {
                        $ia = New-Object System.Drawing.Imaging.ImageAttributes
                        $cm = New-Object System.Drawing.Imaging.ColorMatrix
                        $gain = [single](-1.0 * $contrast)
                        $off = if ($contrast -gt 1.5) { [single]1.45 } else { [single]1.0 }
                        $cm.Matrix00 = $gain; $cm.Matrix11 = $gain; $cm.Matrix22 = $gain
                        $cm.Matrix33 = 1.0;   $cm.Matrix44 = 1.0
                        $cm.Matrix40 = $off;  $cm.Matrix41 = $off;  $cm.Matrix42 = $off
                        $ia.SetColorMatrix($cm)
                        $sg.DrawImage($work, [System.Drawing.Rectangle]::new(0, 0, $dw, $dh), 0, 0, $work.Width, $work.Height, [System.Drawing.GraphicsUnit]::Pixel, $ia)
                        $ia.Dispose()
                    } else {
                        $sg.DrawImage($work, 0, 0, $dw, $dh)
                    }
                    if ($null -ne $mat) { $mat.Dispose() }
                    $sg.Dispose()
                    $scaled.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Png)
                    $scaled.Dispose()
                } else {
                    $work.Save($tmpPath, [System.Drawing.Imaging.ImageFormat]::Png)
                }
                if ($work -ne $bmp) { $work.Dispose() }
            } finally {
                $bmp.Dispose()
            }
            $ocr = Invoke-OcrOnFile $tmpPath $lang
            $ox = if ($cropRect) { $cropRect[0] } else { 0 }
            $oy = if ($cropRect) { $cropRect[1] } else { 0 }
            foreach ($ln in $ocr.lines) {
                foreach ($wd in $ln.words) {
                    $wd.x = [int][Math]::Round($wd.x / $upscale) + $ox
                    $wd.y = [int][Math]::Round($wd.y / $upscale) + $oy
                    $wd.w = [int][Math]::Round($wd.w / $upscale)
                    $wd.h = [int][Math]::Round($wd.h / $upscale)
                }
            }
            return @{ ok = $true; text = $ocr.text; lines = $ocr.lines; language = $ocr.language; crop = $cropRect }
        }
        'ocr_file' {
            $imgPath = [string]$req.path
            $lang = if ($req.lang) { [string]$req.lang } else { 'zh-Hans-CN' }
            $ocr = Invoke-OcrOnFile $imgPath $lang
            return @{ ok = $true; text = $ocr.text; lines = $ocr.lines; language = $ocr.language }
        }
        'list_menu' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            $hMenu = [CbWin32]::GetMenu($hwnd)
            if ($hMenu -eq [IntPtr]::Zero) { return @{ ok = $true; items = @() } }
            $out = New-Object System.Collections.ArrayList
            Walk-MenuTree $hMenu '' $out
            return @{ ok = $true; items = @($out) }
        }
        'invoke_menu_id' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $cmdId = [int]$req.menu_id
            Assert-Owner $hwnd $targetPid
            $ok = [CbWin32]::PostMessageW($hwnd, 0x0111, [IntPtr]$cmdId, [IntPtr]::Zero) # WM_COMMAND
            if (-not $ok) { throw "POSTMESSAGE_FAILED: err=$([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
            if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
            return @{ ok = $true; menu_id = $cmdId }
        }
        'post_click' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $x = [int]$req.x; $y = [int]$req.y
            $dbl = [bool]$req.double
            $right = [bool]$req.right
            Assert-Owner $hwnd $targetPid
            $lp = [IntPtr](($x -band 0xFFFF) -bor (($y -band 0xFFFF) -shl 16))
            [void][CbWin32]::PostMessageW($hwnd, 0x0200, [IntPtr]0, $lp) # WM_MOUSEMOVE
            Start-Sleep -Milliseconds 30
            if ($right) {
                [void][CbWin32]::PostMessageW($hwnd, 0x0204, [IntPtr]2, $lp)
                Start-Sleep -Milliseconds 60
                [void][CbWin32]::PostMessageW($hwnd, 0x0205, [IntPtr]0, $lp)
            } else {
                [void][CbWin32]::PostMessageW($hwnd, 0x0201, [IntPtr]1, $lp)
                Start-Sleep -Milliseconds 60
                [void][CbWin32]::PostMessageW($hwnd, 0x0202, [IntPtr]0, $lp)
                if ($dbl) {
                    Start-Sleep -Milliseconds 50
                    [void][CbWin32]::PostMessageW($hwnd, 0x0203, [IntPtr]1, $lp)
                    Start-Sleep -Milliseconds 40
                    [void][CbWin32]::PostMessageW($hwnd, 0x0202, [IntPtr]0, $lp)
                }
            }
            if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
            return @{ ok = $true; mode = 'post'; x = $x; y = $y }
        }
        'interactive_click' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $rx = [int]$req.x; $ry = [int]$req.y
            $coordMode = if ($req.coord_mode) { [string]$req.coord_mode } else { 'window' }
            $dbl = [bool]$req.double
            $right = [bool]$req.right
            $focus = if ($null -ne $req.focus) { [bool]$req.focus } else { $true }
            return With-InteractiveGuard $hwnd $targetPid $true $focus $true {
                $r = New-Object CbWin32+RECT
                [void][CbWin32]::GetWindowRect($hwnd, [ref]$r)
                if ($coordMode -eq 'client') {
                    $pt = New-Object CbWin32+POINT
                    $pt.X = $rx; $pt.Y = $ry
                    [void][CbWin32]::ClientToScreen($hwnd, [ref]$pt)
                    $sx = $pt.X; $sy = $pt.Y
                } else {
                    $sx = $r.Left + $rx; $sy = $r.Top + $ry
                }
                [void][CbWin32]::SetCursorPos($sx, $sy)
                Start-Sleep -Milliseconds 100
                $chkPt = New-Object CbWin32+POINT
                $chkPt.X = $sx; $chkPt.Y = $sy
                $hit = [CbWin32]::WindowFromPoint($chkPt)
                $hitPid = [CbWin32]::WinPid($hit)
                if ($hitPid -ne $targetPid) {
                    throw "USER_INTERVENTION_OR_OCCLUDED: point ($sx,$sy) hit pid=$hitPid (hwnd=$hit, title='$([CbWin32]::WinText($hit))') instead of target pid=$targetPid"
                }
                if ($right) { [CbWin32]::SendRightClick() } else { [CbWin32]::SendLeftClick($dbl) }
                if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
                return @{ ok = $true; mode = 'interactive'; screen_x = $sx; screen_y = $sy; hit_hwnd = $hit.ToInt64() }
            }
        }
        'interactive_key' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $vk = [uint16]$req.vk
            $ctrl = [bool]$req.ctrl
            $shift = [bool]$req.shift
            $alt = [bool]$req.alt
            return With-InteractiveGuard $hwnd $targetPid $false $true $false {
                $fg = [CbWin32]::GetForegroundWindow()
                if ([CbWin32]::WinPid($fg) -ne $targetPid) {
                    throw "FOCUS_MISMATCH: foreground pid=$([CbWin32]::WinPid($fg)) != target pid=$targetPid"
                }
                [CbWin32]::SendVk($vk, $ctrl, $shift, $alt)
                if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
                return @{ ok = $true; vk = $vk; ctrl = $ctrl; shift = $shift; alt = $alt }
            }
        }
        'interactive_type' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $text = [string]$req.text
            return With-InteractiveGuard $hwnd $targetPid $false $true $false {
                $fg = [CbWin32]::GetForegroundWindow()
                if ([CbWin32]::WinPid($fg) -ne $targetPid) {
                    throw "FOCUS_MISMATCH: foreground pid=$([CbWin32]::WinPid($fg)) != target pid=$targetPid"
                }
                [CbWin32]::SendUnicodeString($text)
                if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
                return @{ ok = $true; typed_len = $text.Length }
            }
        }
        'post_key' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $vk = [int]$req.vk
            $scan = if ($null -ne $req.scan) { [int]$req.scan } else { 0 }
            Assert-Owner $hwnd $targetPid
            $lpDown = [IntPtr](1 + ($scan * 65536))
            $lpUp   = [IntPtr](1 + ($scan * 65536) -bor -1073741824)
            [void][CbWin32]::PostMessageW($hwnd, 0x0100, [IntPtr]$vk, $lpDown)
            Start-Sleep -Milliseconds 25
            [void][CbWin32]::PostMessageW($hwnd, 0x0101, [IntPtr]$vk, $lpUp)
            if ($req.wait_ms) { Start-Sleep -Milliseconds ([int]$req.wait_ms) }
            return @{ ok = $true; vk = $vk }
        }
        'edit_field' {
            # Atomic double-click -> wait for native Edit -> WM_GETTEXT -> optional WM_SETTEXT+Enter -> Esc -> restore focus/cursor/zorder
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $rx = [int]$req.x; $ry = [int]$req.y
            $hasValue = ($null -ne $req.value)
            $newVal = if ($hasValue) { [string]$req.value } else { '' }
            $waitMs = if ($req.wait_ms) { [int]$req.wait_ms } else { 320 }
            $dbl = if ($null -ne $req.double) { [bool]$req.double } else { $true }
            return With-InteractiveGuard $hwnd $targetPid $true $true $true {
                $r = New-Object CbWin32+RECT
                [void][CbWin32]::GetWindowRect($hwnd, [ref]$r)
                $sx = $r.Left + $rx; $sy = $r.Top + $ry
                [void][CbWin32]::SetCursorPos($sx, $sy)
                Start-Sleep -Milliseconds 60
                $chkPt = New-Object CbWin32+POINT
                $chkPt.X = $sx; $chkPt.Y = $sy
                $hit = [CbWin32]::WindowFromPoint($chkPt)
                if ([CbWin32]::WinPid($hit) -ne $targetPid) {
                    throw "USER_INTERVENTION_OR_OCCLUDED: point ($sx,$sy) hit pid=$([CbWin32]::WinPid($hit)) != target pid=$targetPid"
                }
                [CbWin32]::SendLeftClick($dbl)
                $foundEdit = [IntPtr]::Zero
                $deadline = (Get-Date).AddMilliseconds([Math]::Max(600, $waitMs + 400))
                while ((Get-Date) -lt $deadline) {
                    Start-Sleep -Milliseconds 40
                    $children = [CbWin32]::GetChildWindows($hwnd, $true)
                    foreach ($c in $children) {
                        if ([CbWin32]::WinClass($c) -eq 'Edit') { $foundEdit = $c }
                    }
                    if ($foundEdit -ne [IntPtr]::Zero) { break }
                }
                if ($foundEdit -eq [IntPtr]::Zero) {
                    return @{ ok = $true; found = $false; before = $null; after = $null }
                }
                Start-Sleep -Milliseconds 60
                $before = [CbWin32]::EditText($foundEdit)
                if (-not $hasValue) {
                    # Dismiss cleanly with Escape
                    $lpDown = [IntPtr](1 + (1 * 65536))
                    $lpUp   = [IntPtr](1 + (1 * 65536) -bor -1073741824)
                    [void][CbWin32]::PostMessageW($foundEdit, 0x0100, [IntPtr]27, $lpDown)
                    Start-Sleep -Milliseconds 20
                    [void][CbWin32]::PostMessageW($foundEdit, 0x0101, [IntPtr]27, $lpUp)
                    Start-Sleep -Milliseconds 60
                    return @{ ok = $true; found = $true; edit_hwnd = $foundEdit.ToInt64(); before = $before; after = $before }
                }
                [void][CbWin32]::SendMessageW($foundEdit, 0x000C, [IntPtr]::Zero, $newVal) # WM_SETTEXT
                Start-Sleep -Milliseconds 40
                $lpEDown = [IntPtr](1 + (28 * 65536))
                $lpEUp   = [IntPtr](1 + (28 * 65536) -bor -1073741824)
                [void][CbWin32]::PostMessageW($foundEdit, 0x0100, [IntPtr]13, $lpEDown)
                Start-Sleep -Milliseconds 25
                [void][CbWin32]::PostMessageW($foundEdit, 0x0101, [IntPtr]13, $lpEUp)
                Start-Sleep -Milliseconds 140
                # Re-open once to read back true committed value inside Cubase
                [CbWin32]::SendLeftClick($dbl)
                $readBack = $null
                $dl2 = (Get-Date).AddMilliseconds(600)
                $ed2 = [IntPtr]::Zero
                while ((Get-Date) -lt $dl2) {
                    Start-Sleep -Milliseconds 40
                    foreach ($c in [CbWin32]::GetChildWindows($hwnd, $true)) {
                        if ([CbWin32]::WinClass($c) -eq 'Edit') { $ed2 = $c }
                    }
                    if ($ed2 -ne [IntPtr]::Zero) { break }
                }
                if ($ed2 -ne [IntPtr]::Zero) {
                    Start-Sleep -Milliseconds 40
                    $readBack = [CbWin32]::EditText($ed2)
                    $lpDown = [IntPtr](1 + (1 * 65536))
                    $lpUp   = [IntPtr](1 + (1 * 65536) -bor -1073741824)
                    [void][CbWin32]::PostMessageW($ed2, 0x0100, [IntPtr]27, $lpDown)
                    Start-Sleep -Milliseconds 20
                    [void][CbWin32]::PostMessageW($ed2, 0x0101, [IntPtr]27, $lpUp)
                    Start-Sleep -Milliseconds 50
                }
                return @{ ok = $true; found = $true; edit_hwnd = $foundEdit.ToInt64(); before = $before; after = $readBack }
            }
        }
        'get_edit_text' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            return @{ ok = $true; text = [CbWin32]::EditText($hwnd) }
        }
        'set_edit_text' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $val = [string]$req.value
            $enter = if ($null -ne $req.enter) { [bool]$req.enter } else { $true }
            Assert-Owner $hwnd $targetPid
            $before = [CbWin32]::EditText($hwnd)
            [void][CbWin32]::SendMessageW($hwnd, 0x000C, [IntPtr]::Zero, $val) # WM_SETTEXT
            Start-Sleep -Milliseconds 50
            $afterSet = [CbWin32]::EditText($hwnd)
            if ($enter) {
                $lpDown = [IntPtr](1 + (28 * 65536))
                $lpUp   = [IntPtr](1 + (28 * 65536) -bor -1073741824)
                [void][CbWin32]::PostMessageW($hwnd, 0x0100, [IntPtr]13, $lpDown)
                Start-Sleep -Milliseconds 25
                [void][CbWin32]::PostMessageW($hwnd, 0x0101, [IntPtr]13, $lpUp)
                Start-Sleep -Milliseconds 140
            }
            $stillOpen = [CbWin32]::IsWindow($hwnd)
            $after = if ($stillOpen) { [CbWin32]::EditText($hwnd) } else { $afterSet }
            return @{ ok = $true; before = $before; after_set = $afterSet; after = $after; still_open = $stillOpen }
        }
        'uia_tree' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            $maxNodes = if ($req.max_nodes) { [int]$req.max_nodes } else { 80 }
            $maxDepth = if ($req.max_depth) { [int]$req.max_depth } else { 4 }
            $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
            $nodes = New-Object System.Collections.ArrayList
            $queue = New-Object System.Collections.Queue
            $queue.Enqueue(@{ el = $root; depth = 0 })
            $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
            while ($queue.Count -gt 0 -and $nodes.Count -lt $maxNodes) {
                $item = $queue.Dequeue()
                $el = $item.el; $d = $item.depth
                try {
                    $c = $el.Current
                    $br = $c.BoundingRectangle
                    $rectArr = if ([double]::IsInfinity($br.X) -or [double]::IsNaN($br.X)) { @() } else { @([int]$br.X, [int]$br.Y, [int]$br.Right, [int]$br.Bottom) }
                    [void]$nodes.Add(@{
                        depth = $d
                        name = $c.Name
                        control_type = $c.ControlType.ProgrammaticName
                        class_name = $c.ClassName
                        automation_id = $c.AutomationId
                        rect = $rectArr
                        enabled = $c.IsEnabled
                    })
                    if ($d -lt $maxDepth) {
                        $child = $walker.GetFirstChild($el)
                        $sibs = 0
                        while ($null -ne $child -and $sibs -lt 40) {
                            $queue.Enqueue(@{ el = $child; depth = $d + 1 })
                            $child = $walker.GetNextSibling($child)
                            $sibs++
                        }
                    }
                } catch {}
            }
            return @{ ok = $true; count = $nodes.Count; nodes = @($nodes) }
        }
        'move_window' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            $x = [int]$req.x; $y = [int]$req.y
            $w = if ($req.width) { [int]$req.width } else { 0 }
            $h = if ($req.height) { [int]$req.height } else { 0 }
            $flags = 0x0004 -bor 0x0010 # SWP_NOZORDER | SWP_NOACTIVATE
            if ($w -le 0 -or $h -le 0) { $flags = $flags -bor 0x0001 } # SWP_NOSIZE
            $ok = [CbWin32]::SetWindowPos($hwnd, [IntPtr]::Zero, $x, $y, $w, $h, $flags)
            Start-Sleep -Milliseconds 120
            return @{ ok = $ok; window = Get-WindowInfo $hwnd }
        }
        'mouse_wheel' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            $rx = [int]$req.x; $ry = [int]$req.y
            $delta = [int]$req.delta
            return With-InteractiveGuard $hwnd $targetPid $true $true $true {
                $r = New-Object CbWin32+RECT
                [void][CbWin32]::GetWindowRect($hwnd, [ref]$r)
                $sx = $r.Left + $rx; $sy = $r.Top + $ry
                [void][CbWin32]::SetCursorPos($sx, $sy)
                Start-Sleep -Milliseconds 80
                $chkPt = New-Object CbWin32+POINT
                $chkPt.X = $sx; $chkPt.Y = $sy
                $hit = [CbWin32]::WindowFromPoint($chkPt)
                if ([CbWin32]::WinPid($hit) -ne $targetPid) {
                    throw "USER_INTERVENTION_OR_OCCLUDED: hit pid=$([CbWin32]::WinPid($hit)) != target pid=$targetPid"
                }
                [CbWin32]::MouseWheelAt($delta)
                Start-Sleep -Milliseconds 100
                return @{ ok = $true; delta = $delta }
            }
        }
        'close_window' {
            $hwnd = [IntPtr][long]$req.hwnd
            $targetPid = [int]$req.pid
            Assert-Owner $hwnd $targetPid
            [void][CbWin32]::PostMessageW($hwnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) # WM_CLOSE
            Start-Sleep -Milliseconds 250
            return @{ ok = $true; closed_posted = $true }
        }
        'open_file' {
            $exe = [string]$req.exe
            $filePath = [string]$req.file_path
            if (-not (Test-Path $exe)) { throw "EXE_NOT_FOUND: $exe" }
            if ($filePath -and -not (Test-Path $filePath)) { throw "FILE_NOT_FOUND: $filePath" }
            if ($filePath) {
                $p = Start-Process -FilePath $exe -ArgumentList "`"$filePath`"" -WorkingDirectory ([System.IO.Path]::GetDirectoryName($exe)) -PassThru
            } else {
                $p = Start-Process -FilePath $exe -WorkingDirectory ([System.IO.Path]::GetDirectoryName($exe)) -PassThru
            }
            return @{ ok = $true; launched_pid = $p.Id }
        }
        'quit' {
            return @{ ok = $true; quitting = $true }
        }
        'check_file_locks' {
            if (-not ('RmFileLock' -as [type])) {
                Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class RmFileLock {
    [StructLayout(LayoutKind.Sequential)] public struct RM_UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct RM_PROCESS_INFO {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
        public int ApplicationType; public uint AppStatus; public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags, string strSessionKey);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint pSessionHandle, uint nFiles, string[] rgsFilenames, uint nApplications, IntPtr rgApplications, uint nServices, string[] rgsServiceNames);
    [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded, ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps, ref uint lpdwRebootReasons);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint pSessionHandle);
    public static int[] GetLockingPids(string path) {
        uint handle;
        if (RmStartSession(out handle, 0, Guid.NewGuid().ToString()) != 0) return new int[0];
        try {
            if (RmRegisterResources(handle, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return new int[0];
            uint needed = 0, count = 0, reasons = 0;
            int res = RmGetList(handle, out needed, ref count, null, ref reasons);
            if (res == 234 && needed > 0) {
                var infos = new RM_PROCESS_INFO[needed];
                count = needed;
                res = RmGetList(handle, out needed, ref count, infos, ref reasons);
                if (res == 0) {
                    var pids = new List<int>();
                    for (int i = 0; i < count; i++) pids.Add(infos[i].Process.dwProcessId);
                    return pids.ToArray();
                }
            }
            return new int[0];
        } finally { RmEndSession(handle); }
    }
}
"@
            }
            $results = @()
            foreach ($fp in @($req.paths)) {
                $pStr = [string]$fp
                if ($pStr -and (Test-Path -LiteralPath $pStr)) {
                    $pids = @([RmFileLock]::GetLockingPids($pStr))
                    $results += @{ path = $pStr; exists = $true; pids = $pids }
                } else {
                    $results += @{ path = $pStr; exists = $false; pids = @() }
                }
            }
            return @{ ok = $true; locks = $results }
        }
        default {
            throw "UNKNOWN_CMD: $cmd"
        }
    }
}

# Main NDJSON loop
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if (-not $line) { continue }
    $reqId = $null
    try {
        $req = $line | ConvertFrom-Json
        $reqId = $req.id
        $res = Handle-Command $req
        $res['id'] = $reqId
        $json = $res | ConvertTo-Json -Depth 12 -Compress
        [Console]::Out.WriteLine($json)
        [Console]::Out.Flush()
        if ($req.cmd -eq 'quit') { break }
    } catch {
        $errObj = @{
            id = $reqId
            ok = $false
            error = $_.Exception.Message
        }
        [Console]::Out.WriteLine(($errObj | ConvertTo-Json -Depth 6 -Compress))
        [Console]::Out.Flush()
    }
}
