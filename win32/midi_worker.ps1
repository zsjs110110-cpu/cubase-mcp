# Persistent NDJSON WinMM SysEx bridge worker for Cubase LE 16 MIDI Remote.
# Communicates via loopback virtual MIDI ports (e.g. loopMIDI):
#   out_port: CubaseMCP_To_Cubase   (we write -> Cubase MIDI Remote reads)
#   in_port:  CubaseMCP_From_Cubase (Cubase MIDI Remote writes -> we read)
# Protocol:
#   [0xF0, 0x7D, 0x43, 0x4D, flags, ...asciiJsonBytes, 0xF7]
#   flags bit0 (0x01): more chunks follow
#   flags bit1 (0x02): start of new message (resets reassembly buffer)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public class WinMmSysexBridge : IDisposable {
    public const int CALLBACK_FUNCTION = 0x00030000;
    public const int MIM_LONGDATA      = 0x3C4;
    public const int MIM_LONGERROR     = 0x3C6;
    public const int MHDR_DONE         = 0x01;
    public const int MHDR_PREPARED     = 0x02;
    public const int BUFFER_COUNT      = 16;
    public const int BUFFER_SIZE       = 4096;
    public const int MAX_CHUNK_BYTES   = 180;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MIDIINCAPS {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MIDIOUTCAPS {
        public ushort wMid;
        public ushort wPid;
        public uint vDriverVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szPname;
        public ushort wTechnology;
        public ushort wVoices;
        public ushort wNotes;
        public ushort wChannelMask;
        public uint dwSupport;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MIDIHDR {
        public IntPtr lpData;
        public uint dwBufferLength;
        public uint dwBytesRecorded;
        public IntPtr dwUser;
        public uint dwFlags;
        public IntPtr lpNext;
        public IntPtr reserved;
        public uint dwOffset;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 8)]
        public IntPtr[] dwReserved;
    }

    public delegate void MidiInProc(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);

    [DllImport("winmm.dll")] public static extern uint midiInGetNumDevs();
    [DllImport("winmm.dll")] public static extern uint midiOutGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint midiInGetDevCaps(IntPtr uDeviceID, out MIDIINCAPS lpCaps, uint cbCaps);
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] public static extern uint midiOutGetDevCaps(IntPtr uDeviceID, out MIDIOUTCAPS lpCaps, uint cbCaps);
    [DllImport("winmm.dll")] public static extern uint midiInOpen(out IntPtr phmi, uint uDeviceID, MidiInProc dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")] public static extern uint midiInStart(IntPtr hmi);
    [DllImport("winmm.dll")] public static extern uint midiInStop(IntPtr hmi);
    [DllImport("winmm.dll")] public static extern uint midiInReset(IntPtr hmi);
    [DllImport("winmm.dll")] public static extern uint midiInClose(IntPtr hmi);
    [DllImport("winmm.dll")] public static extern uint midiInPrepareHeader(IntPtr hmi, IntPtr lpMidiInHdr, uint cbMidiInHdr);
    [DllImport("winmm.dll")] public static extern uint midiInUnprepareHeader(IntPtr hmi, IntPtr lpMidiInHdr, uint cbMidiInHdr);
    [DllImport("winmm.dll")] public static extern uint midiInAddBuffer(IntPtr hmi, IntPtr lpMidiInHdr, uint cbMidiInHdr);
    [DllImport("winmm.dll")] public static extern uint midiOutOpen(out IntPtr phmo, uint uDeviceID, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);
    [DllImport("winmm.dll")] public static extern uint midiOutReset(IntPtr hmo);
    [DllImport("winmm.dll")] public static extern uint midiOutClose(IntPtr hmo);
    [DllImport("winmm.dll")] public static extern uint midiOutPrepareHeader(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);
    [DllImport("winmm.dll")] public static extern uint midiOutUnprepareHeader(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);
    [DllImport("winmm.dll")] public static extern uint midiOutLongMsg(IntPtr hmo, IntPtr lpMidiOutHdr, uint cbMidiOutHdr);

    private IntPtr _hIn = IntPtr.Zero;
    private IntPtr _hOut = IntPtr.Zero;
    private MidiInProc _callback;
    private readonly List<IntPtr> _inHeaders = new List<IntPtr>();
    private readonly List<IntPtr> _inDataPtrs = new List<IntPtr>();
    private readonly object _rxLock = new object();
    private readonly List<byte> _rxBuf = new List<byte>();
    private readonly object _txLock = new object();
    private readonly ConcurrentQueue<string> _incomingMessages = new ConcurrentQueue<string>();
    private volatile bool _closing = false;

    public string ConnectedInPort { get; private set; }
    public string ConnectedOutPort { get; private set; }
    public bool IsConnected { get { return _hIn != IntPtr.Zero && _hOut != IntPtr.Zero; } }
    public long RxPacketCount;
    public long TxPacketCount;
    public long RxErrorCount;

    public static string[] ListInputs() {
        uint n = midiInGetNumDevs();
        string[] list = new string[n];
        uint cb = (uint)Marshal.SizeOf(typeof(MIDIINCAPS));
        for (uint i = 0; i < n; i++) {
            MIDIINCAPS caps;
            midiInGetDevCaps(new IntPtr(i), out caps, cb);
            list[i] = caps.szPname;
        }
        return list;
    }

    public static string[] ListOutputs() {
        uint n = midiOutGetNumDevs();
        string[] list = new string[n];
        uint cb = (uint)Marshal.SizeOf(typeof(MIDIOUTCAPS));
        for (uint i = 0; i < n; i++) {
            MIDIOUTCAPS caps;
            midiOutGetDevCaps(new IntPtr(i), out caps, cb);
            list[i] = caps.szPname;
        }
        return list;
    }

    private int FindInputIndex(string name) {
        string[] list = ListInputs();
        for (int i = 0; i < list.Length; i++) {
            if (string.Equals(list[i], name, StringComparison.OrdinalIgnoreCase)) return i;
        }
        for (int i = 0; i < list.Length; i++) {
            if (list[i] != null && list[i].IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0) return i;
        }
        return -1;
    }

    private int FindOutputIndex(string name) {
        string[] list = ListOutputs();
        for (int i = 0; i < list.Length; i++) {
            if (string.Equals(list[i], name, StringComparison.OrdinalIgnoreCase)) return i;
        }
        for (int i = 0; i < list.Length; i++) {
            if (list[i] != null && list[i].IndexOf(name, StringComparison.OrdinalIgnoreCase) >= 0) return i;
        }
        return -1;
    }

    public void Connect(string outPortName, string inPortName) {
        Disconnect();
        int outIdx = FindOutputIndex(outPortName);
        if (outIdx < 0) throw new InvalidOperationException("MIDI_OUT_PORT_NOT_FOUND: " + outPortName);
        int inIdx = FindInputIndex(inPortName);
        if (inIdx < 0) throw new InvalidOperationException("MIDI_IN_PORT_NOT_FOUND: " + inPortName);

        _closing = false;
        lock (_rxLock) { _rxBuf.Clear(); }
        string dummy;
        while (_incomingMessages.TryDequeue(out dummy)) {}

        uint rcOut = midiOutOpen(out _hOut, (uint)outIdx, IntPtr.Zero, IntPtr.Zero, 0);
        if (rcOut != 0) {
            _hOut = IntPtr.Zero;
            throw new InvalidOperationException("midiOutOpen failed rc=" + rcOut);
        }

        _callback = new MidiInProc(OnMidiIn);
        uint rcIn = midiInOpen(out _hIn, (uint)inIdx, _callback, IntPtr.Zero, CALLBACK_FUNCTION);
        if (rcIn != 0) {
            _hIn = IntPtr.Zero;
            Disconnect();
            throw new InvalidOperationException("midiInOpen failed rc=" + rcIn);
        }

        uint hdrSize = (uint)Marshal.SizeOf(typeof(MIDIHDR));
        for (int i = 0; i < BUFFER_COUNT; i++) {
            IntPtr dataPtr = Marshal.AllocHGlobal(BUFFER_SIZE);
            MIDIHDR hdr = new MIDIHDR();
            hdr.lpData = dataPtr;
            hdr.dwBufferLength = BUFFER_SIZE;
            hdr.dwBytesRecorded = 0;
            hdr.dwReserved = new IntPtr[8];
            IntPtr hdrPtr = Marshal.AllocHGlobal((int)hdrSize);
            Marshal.StructureToPtr(hdr, hdrPtr, false);
            _inDataPtrs.Add(dataPtr);
            _inHeaders.Add(hdrPtr);
            uint rp = midiInPrepareHeader(_hIn, hdrPtr, hdrSize);
            if (rp != 0) throw new InvalidOperationException("midiInPrepareHeader failed rc=" + rp);
            uint ra = midiInAddBuffer(_hIn, hdrPtr, hdrSize);
            if (ra != 0) throw new InvalidOperationException("midiInAddBuffer failed rc=" + ra);
        }

        uint rs = midiInStart(_hIn);
        if (rs != 0) {
            Disconnect();
            throw new InvalidOperationException("midiInStart failed rc=" + rs);
        }

        ConnectedOutPort = ListOutputs()[outIdx];
        ConnectedInPort = ListInputs()[inIdx];
    }

    private void OnMidiIn(IntPtr hMidiIn, uint wMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2) {
        if (wMsg != MIM_LONGDATA && wMsg != MIM_LONGERROR) return;
        IntPtr hdrPtr = dwParam1;
        if (hdrPtr == IntPtr.Zero) return;
        try {
            MIDIHDR hdr = (MIDIHDR)Marshal.PtrToStructure(hdrPtr, typeof(MIDIHDR));
            if (wMsg == MIM_LONGDATA && hdr.dwBytesRecorded > 0) {
                byte[] bytes = new byte[hdr.dwBytesRecorded];
                Marshal.Copy(hdr.lpData, bytes, 0, bytes.Length);
                Interlocked.Increment(ref RxPacketCount);
                ProcessSysexBytes(bytes);
            } else if (wMsg == MIM_LONGERROR) {
                Interlocked.Increment(ref RxErrorCount);
            }
            if (!_closing && _hIn != IntPtr.Zero) {
                hdr.dwBytesRecorded = 0;
                uint hdrSize = (uint)Marshal.SizeOf(typeof(MIDIHDR));
                Marshal.StructureToPtr(hdr, hdrPtr, false);
                midiInAddBuffer(_hIn, hdrPtr, hdrSize);
            }
        } catch {
            Interlocked.Increment(ref RxErrorCount);
        }
    }

    private void ProcessSysexBytes(byte[] msg) {
        // Parse one or more F0 ... F7 messages in buffer
        int pos = 0;
        while (pos < msg.Length) {
            if (msg[pos] != 0xF0) { pos++; continue; }
            int end = -1;
            for (int j = pos + 1; j < msg.Length; j++) {
                if (msg[j] == 0xF7) { end = j; break; }
            }
            if (end < 0) break;
            int len = end - pos + 1;
            if (len >= 6 && msg[pos + 1] == 0x7D && msg[pos + 2] == 0x43 && msg[pos + 3] == 0x4D) {
                byte flags = msg[pos + 4];
                int payStart = pos + 5;
                int payLen = end - payStart;
                lock (_rxLock) {
                    if ((flags & 0x02) != 0) _rxBuf.Clear();
                    for (int k = 0; k < payLen; k++) {
                        _rxBuf.Add(msg[payStart + k]);
                    }
                    if ((flags & 0x01) == 0) {
                        byte[] complete = _rxBuf.ToArray();
                        _rxBuf.Clear();
                        string json = Encoding.ASCII.GetString(complete);
                        _incomingMessages.Enqueue(json);
                    }
                }
            }
            pos = end + 1;
        }
    }

    public static string EscapeToAsciiJson(string s) {
        StringBuilder sb = new StringBuilder(s.Length + 16);
        foreach (char ch in s) {
            if (ch < 0x80 && ch >= 0x20) {
                sb.Append(ch);
            } else if (ch == '\r' || ch == '\n' || ch == '\t') {
                sb.Append(' ');
            } else {
                sb.Append("\\u");
                sb.Append(((int)ch).ToString("x4"));
            }
        }
        return sb.ToString();
    }

    public int SendJson(string jsonText) {
        if (!IsConnected) throw new InvalidOperationException("MIDI_NOT_CONNECTED");
        string ascii = EscapeToAsciiJson(jsonText);
        byte[] payload = Encoding.ASCII.GetBytes(ascii);
        int chunks = 0;
        int hdrSize = Marshal.SizeOf(typeof(MIDIHDR));
        lock (_txLock) {
            int offset = 0;
            if (payload.Length == 0) return 0;
            while (offset < payload.Length) {
                int take = Math.Min(MAX_CHUNK_BYTES, payload.Length - offset);
                bool isFirst = (offset == 0);
                bool hasMore = (offset + take < payload.Length);
                byte flags = (byte)((isFirst ? 0x02 : 0x00) | (hasMore ? 0x01 : 0x00));
                byte[] sysex = new byte[take + 6];
                sysex[0] = 0xF0;
                sysex[1] = 0x7D;
                sysex[2] = 0x43;
                sysex[3] = 0x4D;
                sysex[4] = flags;
                Buffer.BlockCopy(payload, offset, sysex, 5, take);
                sysex[take + 5] = 0xF7;

                IntPtr dataPtr = Marshal.AllocHGlobal(sysex.Length);
                IntPtr hdrPtr = Marshal.AllocHGlobal(hdrSize);
                try {
                    Marshal.Copy(sysex, 0, dataPtr, sysex.Length);
                    MIDIHDR hdr = new MIDIHDR();
                    hdr.lpData = dataPtr;
                    hdr.dwBufferLength = (uint)sysex.Length;
                    hdr.dwBytesRecorded = (uint)sysex.Length;
                    hdr.dwReserved = new IntPtr[8];
                    Marshal.StructureToPtr(hdr, hdrPtr, false);

                    uint rp = midiOutPrepareHeader(_hOut, hdrPtr, (uint)hdrSize);
                    if (rp != 0) throw new InvalidOperationException("midiOutPrepareHeader failed rc=" + rp);
                    uint rs = midiOutLongMsg(_hOut, hdrPtr, (uint)hdrSize);
                    if (rs != 0) {
                        midiOutUnprepareHeader(_hOut, hdrPtr, (uint)hdrSize);
                        throw new InvalidOperationException("midiOutLongMsg failed rc=" + rs);
                    }
                    // Wait briefly for driver to mark DONE before unprepare
                    int spins = 0;
                    while (spins < 500) {
                        MIDIHDR cur = (MIDIHDR)Marshal.PtrToStructure(hdrPtr, typeof(MIDIHDR));
                        if ((cur.dwFlags & MHDR_DONE) != 0) break;
                        Thread.Sleep(1);
                        spins++;
                    }
                    midiOutUnprepareHeader(_hOut, hdrPtr, (uint)hdrSize);
                    Interlocked.Increment(ref TxPacketCount);
                    chunks++;
                } finally {
                    Marshal.FreeHGlobal(hdrPtr);
                    Marshal.FreeHGlobal(dataPtr);
                }
                offset += take;
                if (hasMore) Thread.Sleep(4);
            }
        }
        return chunks;
    }

    public void DrainIncoming() {
        string dummy;
        while (_incomingMessages.TryDequeue(out dummy)) {}
    }

    public bool TryDequeue(out string msg) {
        return _incomingMessages.TryDequeue(out msg);
    }

    public void Disconnect() {
        _closing = true;
        if (_hIn != IntPtr.Zero) {
            try { midiInStop(_hIn); } catch {}
            try { midiInReset(_hIn); } catch {}
            uint hdrSize = (uint)Marshal.SizeOf(typeof(MIDIHDR));
            foreach (IntPtr hdrPtr in _inHeaders) {
                try { midiInUnprepareHeader(_hIn, hdrPtr, hdrSize); } catch {}
                try { Marshal.FreeHGlobal(hdrPtr); } catch {}
            }
            _inHeaders.Clear();
            foreach (IntPtr dataPtr in _inDataPtrs) {
                try { Marshal.FreeHGlobal(dataPtr); } catch {}
            }
            _inDataPtrs.Clear();
            try { midiInClose(_hIn); } catch {}
            _hIn = IntPtr.Zero;
        }
        if (_hOut != IntPtr.Zero) {
            try { midiOutReset(_hOut); } catch {}
            try { midiOutClose(_hOut); } catch {}
            _hOut = IntPtr.Zero;
        }
        ConnectedInPort = null;
        ConnectedOutPort = null;
    }

    public void Dispose() {
        Disconnect();
    }
}
"@

$bridge = New-Object WinMmSysexBridge

function Write-Reply($obj) {
    $line = $obj | ConvertTo-Json -Depth 16 -Compress
    [Console]::Out.WriteLine($line)
    [Console]::Out.Flush()
}

try {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        $reqId = $null
        $shouldQuit = $false
        try {
            $req = $trimmed | ConvertFrom-Json
            $reqId = $req.id
            $cmd = [string]$req.cmd
            switch ($cmd) {
                'ping' {
                    Write-Reply @{
                        id = $reqId
                        ok = $true
                        connected = $bridge.IsConnected
                        in_port = $bridge.ConnectedInPort
                        out_port = $bridge.ConnectedOutPort
                        tx_packets = $bridge.TxPacketCount
                        rx_packets = $bridge.RxPacketCount
                        rx_errors = $bridge.RxErrorCount
                    }
                }
                'list_ports' {
                    Write-Reply @{
                        id = $reqId
                        ok = $true
                        inputs = @([WinMmSysexBridge]::ListInputs())
                        outputs = @([WinMmSysexBridge]::ListOutputs())
                    }
                }
                'connect' {
                    $outPort = if ($req.out_port) { [string]$req.out_port } else { 'CubaseMCP_To_Cubase' }
                    $inPort  = if ($req.in_port)  { [string]$req.in_port }  else { 'CubaseMCP_From_Cubase' }
                    $bridge.Connect($outPort, $inPort)
                    Write-Reply @{
                        id = $reqId
                        ok = $true
                        out_port = $bridge.ConnectedOutPort
                        in_port = $bridge.ConnectedInPort
                    }
                }
                'disconnect' {
                    $bridge.Disconnect()
                    Write-Reply @{ id = $reqId; ok = $true }
                }
                'rpc' {
                    if (-not $bridge.IsConnected) {
                        $outPort = if ($req.out_port) { [string]$req.out_port } else { 'CubaseMCP_To_Cubase' }
                        $inPort  = if ($req.in_port)  { [string]$req.in_port }  else { 'CubaseMCP_From_Cubase' }
                        $bridge.Connect($outPort, $inPort)
                    }
                    $timeoutMs = if ($req.timeout_ms) { [int]$req.timeout_ms } else { 5000 }
                    $rpcId = [string]$req.id
                    $payloadObj = @{
                        id = $rpcId
                        op = [string]$req.op
                        args = if ($null -ne $req.args) { $req.args } else { @{} }
                    }
                    $payloadJson = $payloadObj | ConvertTo-Json -Depth 12 -Compress
                    $chunks = $bridge.SendJson($payloadJson)
                    $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
                    $matched = $null
                    while ([DateTime]::UtcNow -lt $deadline) {
                        $raw = $null
                        while ($bridge.TryDequeue([ref]$raw)) {
                            try {
                                $parsed = $raw | ConvertFrom-Json
                                if ([string]$parsed.id -eq $rpcId) {
                                    $matched = $parsed
                                    break
                                }
                            } catch {
                                # ignore malformed non-matching frame
                            }
                        }
                        if ($null -ne $matched) { break }
                        Start-Sleep -Milliseconds 10
                    }
                    if ($null -eq $matched) {
                        Write-Reply @{
                            id = $reqId
                            ok = $false
                            error = "MIDI_RPC_TIMEOUT: op=$($req.op) after ${timeoutMs}ms (tx_chunks=$chunks, rx_packets=$($bridge.RxPacketCount), rx_errors=$($bridge.RxErrorCount))"
                        }
                    } else {
                        Write-Reply @{
                            id = $reqId
                            ok = [bool]$matched.ok
                            data = $matched.data
                            error = $matched.error
                            chunks_sent = $chunks
                        }
                    }
                }
                'echo_raw' {
                    # Standalone loopback test helper: send raw JSON and wait for exact dequeued string
                    $timeoutMs = if ($req.timeout_ms) { [int]$req.timeout_ms } else { 3000 }
                    $bridge.DrainIncoming()
                    $jsonText = if ($req.payload -is [string]) { $req.payload } else { $req.payload | ConvertTo-Json -Depth 10 -Compress }
                    $chunks = $bridge.SendJson($jsonText)
                    $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
                    $got = $null
                    while ([DateTime]::UtcNow -lt $deadline) {
                        if ($bridge.TryDequeue([ref]$got)) { break }
                        Start-Sleep -Milliseconds 10
                    }
                    if ($null -eq $got) {
                        Write-Reply @{ id = $reqId; ok = $false; error = "ECHO_TIMEOUT (chunks=$chunks, rx=$($bridge.RxPacketCount), err=$($bridge.RxErrorCount))" }
                    } else {
                        Write-Reply @{ id = $reqId; ok = $true; chunks = $chunks; received = ($got | ConvertFrom-Json) }
                    }
                }
                'quit' {
                    Write-Reply @{ id = $reqId; ok = $true }
                    $shouldQuit = $true
                    break
                }
                default {
                    Write-Reply @{ id = $reqId; ok = $false; error = "UNKNOWN_CMD: $cmd" }
                }
            }
            if ($shouldQuit) { break }
        } catch {
            Write-Reply @{ id = $reqId; ok = $false; error = $_.Exception.Message }
        }
    }
} finally {
    $bridge.Dispose()
}
