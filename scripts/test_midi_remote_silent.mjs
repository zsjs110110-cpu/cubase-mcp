/**
 * Minimized-Window Silent Verification for Cubase LE 16 MIDI Remote DirectAccess Bridge.
 * Proves that tracks_list, track_set (vol/pan/mute/solo/R/W), channel_eq_get/set,
 * fx_list/fx_set/fx_bypass ALL execute silently over loopMIDI SysEx while Cubase is
 * MINIMIZED to the taskbar — ZERO foreground HWND change, ZERO mouse movement!
 */

import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const PROBE_CPR = path.join(ROOT, 'runs', 'midi_probe_copy', 'midi_probe_copy.cpr');

function psJson(script) {
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8' },
  );
  return JSON.parse(out.trim());
}

function getDesktopState(targetHwnd) {
  return psJson(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DeskCheck {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out PT pt);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$pt = New-Object DeskCheck+PT
[void][DeskCheck]::GetCursorPos([ref]$pt)
$fg = [DeskCheck]::GetForegroundWindow().ToInt64()
$ic = [DeskCheck]::IsIconic([IntPtr]${targetHwnd})
@{ fg_hwnd = $fg; cursor_x = $pt.X; cursor_y = $pt.Y; is_iconic = $ic } | ConvertTo-Json -Compress
`);
}

function minimizeWindow(targetHwnd) {
  return psJson(`
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinMin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
[void][WinMin]::ShowWindow([IntPtr]${targetHwnd}, 6)
Start-Sleep -Milliseconds 500
@{ is_iconic = [WinMin]::IsIconic([IntPtr]${targetHwnd}) } | ConvertTo-Json -Compress
`);
}

async function main() {
  // 1. Register midi_probe_copy in state.json cleanly if not active
  const statePath = path.join(ROOT, 'runs', 'state.json');
  const origStateRaw = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null;

  // Locate running Cubase window via cubase_worker.ps1 (also confirms copy dialog if needed)
  const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'win32', 'cubase_worker.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = readline.createInterface({ input: p.stdout });
  let nextId = 1;
  const pending = new Map();
  rl.on('line', (l) => { const m = JSON.parse(l); const cb = pending.get(m.id); if (cb) { pending.delete(m.id); cb(m); } });
  const wcall = (cmd, a = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); p.stdin.write(JSON.stringify({ id, cmd, ...a }) + '\n'); });

  let cubaseHwnd = 0;
  let cubasePid = 0;
  try {
    for (let i = 0; i < 40; i++) {
      const procs = (await wcall('list_processes')).processes || [];
      if (procs[0]) {
        cubasePid = procs[0].pid;
        const wins = (await wcall('list_windows', { pid: cubasePid })).windows || [];
        const dlg = wins.find((w) => w.title === 'Cubase LE' && w.width >= 350 && w.width <= 560 && w.height >= 140 && w.height <= 360);
        if (dlg) {
          const ocr = await wcall('ocr_window', { hwnd: dlg.hwnd, pid: cubasePid, lang: 'zh-Hans-CN', upscale: 2.0 });
          const c = (ocr.text || '').replace(/\s+/g, '');
          if (c.includes('工作目录') || c.includes('已被移动')) {
            await wcall('interactive_click', { hwnd: dlg.hwnd, pid: cubasePid, x: 150, y: dlg.height - 29, wait_ms: 900 });
            continue;
          }
          if (c.includes('激活')) {
            await wcall('interactive_click', { hwnd: dlg.hwnd, pid: cubasePid, x: dlg.width - 170, y: dlg.height - 29, wait_ms: 900 });
            continue;
          }
        }
        const main = wins.find((w) => w.has_menu && w.title.includes('midi_probe_copy'));
        if (main && !dlg) {
          cubaseHwnd = main.hwnd;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 800));
    }
  } finally {
    await wcall('quit').catch(() => {});
    p.kill();
  }
  if (!cubaseHwnd) throw new Error('midi_probe_copy window not found in Cubase');

  // Ensure active project points to midi_probe_copy for this test
  const stObj = origStateRaw ? JSON.parse(origStateRaw) : { active_project_id: null, projects: {}, operations: {}, snapshots: {}, jobs: {} };
  const testProjId = 'proj-midi-silent-test';
  stObj.projects[testProjId] = {
    project_id: testProjId,
    cpr_path: PROBE_CPR,
    work_dir: path.dirname(PROBE_CPR),
    source_cpr: null,
    revision_num: 1,
    revision: 'r1',
    sample_rate_hz: 44100,
    bit_depth: 24,
    hwnd: cubaseHwnd,
    pid: cubasePid,
    tracks: {},
    automation_cache: {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  stObj.active_project_id = testProjId;
  fs.writeFileSync(statePath, JSON.stringify(stObj, null, 2), 'utf8');

  // Minimize Cubase FIRST so every single MCP call executes while minimized!
  const minRes = minimizeWindow(cubaseHwnd);
  await new Promise((r) => setTimeout(r, 1200));
  console.log('Minimized Cubase hwnd:', cubaseHwnd, 'is_iconic:', minRes.is_iconic);

  const transport = new StdioClientTransport({
    command: 'G:\\node.exe',
    args: [SERVER_ENTRY],
    cwd: 'G:\\work',
    env: {
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      WINDIR: process.env.WINDIR || 'C:\\Windows',
      PATH: process.env.PATH || 'C:\\Windows\\System32;C:\\Windows',
      USERPROFILE: process.env.USERPROFILE || '',
      APPDATA: process.env.APPDATA || '',
      LOCALAPPDATA: process.env.LOCALAPPDATA || '',
      TEMP: process.env.TEMP || '',
      TMP: process.env.TMP || '',
    },
  });
  const client = new Client({ name: 'midi-silent-test', version: '1.0.0' });
  await client.connect(transport);

  const checks = [];
  let allSilent = true;
  async function runSilent(name, args = {}) {
    const before = getDesktopState(cubaseHwnd);
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
    const after = getDesktopState(cubaseHwnd);
    const parsed = JSON.parse(res.content?.[0]?.text || '{}');
    const fgSame = before.fg_hwnd === after.fg_hwnd;
    const curSame = before.cursor_x === after.cursor_x && before.cursor_y === after.cursor_y;
    const stayedMin = before.is_iconic && after.is_iconic;
    if (!fgSame || !curSame || !stayedMin) allSilent = false;
    checks.push({ tool: name, ok: parsed.ok, verified: parsed.verified, method: parsed.verification_method, fg_same: fgSame, cursor_same: curSame, stayed_minimized: stayedMin });
    console.log(`SILENT ${name}: ok=${parsed.ok} verified=${parsed.verified} method=${parsed.verification_method || 'n/a'} fgSame=${fgSame} curSame=${curSame} min=${stayedMin}`);
    return parsed;
  }

  const evidence = { started_at: new Date().toISOString(), cubase_hwnd: cubaseHwnd, results: {} };
  try {
    evidence.results.status = await runSilent('cubase_status');
    if (evidence.results.status.midi_remote?.connected !== true) {
      throw new Error(`MIDI Remote is NOT connected! Refusing fallback. status.midi_remote=${JSON.stringify(evidence.results.status.midi_remote)}`);
    }
    evidence.results.capabilities = await runSilent('cubase_capabilities');
    evidence.results.tracks_list = await runSilent('tracks_list', { project_id: testProjId });

    // track_set: modify vol + pan + mute + solo on track-02, verify, then restore!
    evidence.results.track_set_change = await runSilent('track_set', {
      project_id: testProjId, track_id: 'track-02', volume_db: -2.5, pan_pct: 25, mute: true, solo: false,
    });
    evidence.results.track_set_restore = await runSilent('track_set', {
      project_id: testProjId, track_id: 'track-02', volume_db: -0.15, pan_pct: 0, mute: false, solo: false,
    });

    // channel_eq_get / set (modify Band 3, verify untouched bands unchanged, then restore!)
    evidence.results.eq_get = await runSilent('channel_eq_get', { project_id: testProjId, track_id: 'track-02' });
    evidence.results.eq_set_change = await runSilent('channel_eq_set', {
      project_id: testProjId, track_id: 'track-02',
      bands: [{ band: 3, enabled: true, freq_hz: 2700, gain_db: -1.8, q_factor: 1.4 }],
    });
    evidence.results.eq_set_restore = await runSilent('channel_eq_set', {
      project_id: testProjId, track_id: 'track-02',
      bands: [{ band: 3, enabled: true, freq_hz: 2670, gain_db: -0.6, q_factor: 1.1 }],
    });

    // fx_list / fx_set (Standard Compressor & RoomWorks SE) + restore!
    evidence.results.t1_fx_list = await runSilent('fx_list', { project_id: testProjId, track_id: 'track-01' });
    evidence.results.comp_set = await runSilent('fx_set', {
      project_id: testProjId, track_id: 'track-01', slot_kind: 'channel_strip', plugin_name: 'Standard Compressor',
      params: { threshold_db: -18.0, ratio: 2.0, dry_mix_pct: 0, auto_makeup: false },
    });
    evidence.results.comp_restore = await runSilent('fx_set', {
      project_id: testProjId, track_id: 'track-01', slot_kind: 'channel_strip', plugin_name: 'Standard Compressor',
      params: { threshold_db: -15.0, ratio: 1.5, dry_mix_pct: 0, auto_makeup: false },
    });

    evidence.results.t6_fx_list = await runSilent('fx_list', { project_id: testProjId, track_id: 'track-06' });
    evidence.results.rw_set = await runSilent('fx_set', {
      project_id: testProjId, track_id: 'track-06', slot_kind: 'insert', plugin_name: 'RoomWorks SE',
      params: { predelay_ms: 15, reverb_time_sec: 0.75, mix_pct: 20 },
    });
    evidence.results.rw_restore = await runSilent('fx_set', {
      project_id: testProjId, track_id: 'track-06', slot_kind: 'insert', plugin_name: 'RoomWorks SE',
      params: { predelay_ms: 8, reverb_time_sec: 0.49, mix_pct: 14 },
    });

    // fx_bypass ON + OFF on all 3 plugins silently!
    evidence.results.bypass = {};
    for (const [label, track_id, slot_kind, plugin_name] of [
      ['roomworks', 'track-06', 'insert', 'RoomWorks SE'],
      ['compressor', 'track-01', 'channel_strip', 'Standard Compressor'],
      ['vocal_eq', 'track-01', 'channel_eq', 'EQ'],
    ]) {
      const on = await runSilent('fx_bypass', { project_id: testProjId, track_id, slot_kind, plugin_name, bypassed: true });
      const off = await runSilent('fx_bypass', { project_id: testProjId, track_id, slot_kind, plugin_name, bypassed: false });
      evidence.results.bypass[label] = { on_verified: on.verified, off_verified: off.verified };
    }

    evidence.results.source_hashes = await runSilent('source_hashes_verify');
    evidence.checks = checks;
    evidence.all_silent = allSilent;
    evidence.passed = Boolean(
      allSilent &&
      evidence.results.status.midi_remote?.connected === true &&
      evidence.results.status.transport_state === 'stopped' &&
      evidence.results.tracks_list.verification_method === 'midi_remote_direct_access' &&
      evidence.results.track_set_change.verified === true &&
      evidence.results.eq_set_change.verified === true &&
      evidence.results.comp_set.verified === true &&
      evidence.results.rw_set.verified === true &&
      evidence.results.bypass.roomworks.on_verified && evidence.results.bypass.roomworks.off_verified &&
      evidence.results.bypass.compressor.on_verified && evidence.results.bypass.compressor.off_verified &&
      evidence.results.bypass.vocal_eq.on_verified && evidence.results.bypass.vocal_eq.off_verified &&
      evidence.results.source_hashes.all_match === true,
    );
    evidence.finished_at = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, 'runs', 'midi_remote_silent_result.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('\nMINIMIZED SILENT ACCEPTANCE PASSED:', evidence.passed, 'all_silent:', allSilent);
  } finally {
    await client.close();
    if (origStateRaw !== null) fs.writeFileSync(statePath, origStateRaw, 'utf8');
  }
}

main().catch((e) => {
  console.error('MIDI_SILENT_FAIL:', e);
  process.exit(1);
});
