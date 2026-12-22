/**
 * Acceptance C: Automation precision on synthetic 440 Hz tone + layout perturbations + fault/safety tests.
 * Runs through the REAL MCP stdio client from external cwd (G:\work).
 */

import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const PYTHON = path.join(ROOT, '.venv', 'Scripts', 'python.exe');

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 240000 });
  const parsed = JSON.parse(res.content?.[0]?.text || '{}');
  console.log(`\n=== ${name} (ok=${parsed.ok}, verified=${parsed.verified}, err=${parsed.error?.error_code || 'none'}) ===`);
  return parsed;
}

function runPyCli(args) {
  const out = execFileSync(PYTHON, ['-m', 'cubase_mcp.cli', ...args], {
    cwd: ROOT,
    env: { ...process.env, PYTHONPATH: path.join(ROOT, 'src'), PYTHONUTF8: '1' },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

async function moveCubaseWindowTemporarily(deltaX, deltaY) {
  const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'win32', 'cubase_worker.ps1')], { stdio: ['pipe', 'pipe', 'inherit'] });
  const rl = readline.createInterface({ input: p.stdout });
  const q = [];
  rl.on('line', (l) => q.shift()(JSON.parse(l)));
  const call = (cmd, a = {}) => new Promise((r) => { q.push(r); p.stdin.write(JSON.stringify({ id: 1, cmd, ...a }) + '\n'); });
  const pid = (await call('list_processes')).processes[0].pid;
  const wins = (await call('list_windows', { pid })).windows;
  const main = wins.find((w) => w.has_menu && w.width >= 800 && !w.title.includes('Hub'));
  if (!main) { await call('quit'); return null; }
  const origRect = main.rect;
  const moved = await call('move_window', { hwnd: main.hwnd, pid, x: origRect[0] + deltaX, y: origRect[1] + deltaY });
  await call('quit');
  return { origRect, newRect: moved.window.rect, hwnd: main.hwnd };
}

async function main() {
  const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const runDir = path.join(ROOT, 'runs', `acceptance_c_${ts}`);
  const mixDir = path.join(runDir, 'Mixdown');
  fs.mkdirSync(mixDir, { recursive: true });

  // 1. Generate constant 440 Hz -18 dBFS stereo WAV (20 s)
  const toneWav = path.join(runDir, 'tone_440hz_20s.wav');
  const toneInfo = runPyCli(['gen-tone', '--path', toneWav, '--duration-sec', '20', '--freq-hz', '440', '--amplitude-dbfs', '-18', '--sample-rate-hz', '44100']);
  console.log('Generated synthetic tone:', toneInfo);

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
  const client = new Client({ name: 'acceptance-c-client', version: '0.1.0' });
  await client.connect(transport);
  const evidence = { started_at: new Date().toISOString(), run_dir: runDir, tone: toneInfo };
  try {
    // 2. Create blank project & import synthetic tone
    const created = await callJson(client, 'project_create_blank', {
      project_dir: runDir,
      project_name: `AcceptanceC_${ts}`,
      sample_rate_hz: 44100,
      bit_depth: 24,
    });
    evidence.project_create_blank = created;
    if (!created.ok) throw new Error('project_create_blank failed');
    const pid = created.target.project_id;
    const imp = await callJson(client, 'import_stems', { project_id: pid, stem_paths: [toneWav], disable_musical_mode: true });
    evidence.import_stems = imp;

    // 3. Write known automation plateau + ramp + relative lift on Track 01
    const basePts = [
      { time_sec: 1.0, value_db: 0.0 },
      { time_sec: 4.0, value_db: 0.0 },
      { time_sec: 5.0, value_db: 2.0 },
      { time_sec: 10.0, value_db: 2.0 },
      { time_sec: 11.0, value_db: 0.0 },
      { time_sec: 18.0, value_db: 0.0 },
    ];
    const autoBase = await callJson(client, 'automation_apply', {
      project_id: pid,
      track_id: 'track-01',
      revision: imp.revision,
      mode: 'set_points',
      points: basePts,
      operation_id: `acc-c-base-${ts}`,
      ensure_read_on: true,
    });
    evidence.auto_base = autoBase;

    // Relative lift +0.5 dB inside 6..9 s with 0.5 s fade in/out
    const relOpId = `acc-c-rel-${ts}`;
    const autoRel = await callJson(client, 'automation_apply', {
      project_id: pid,
      track_id: 'track-01',
      revision: autoBase.revision,
      mode: 'relative_db',
      start_sec: 6.0,
      end_sec: 9.0,
      delta_db: 0.5,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: relOpId,
      ensure_read_on: true,
    });
    evidence.auto_relative = autoRel;

    // 4. Export rendered WAV and reverse-measure gain envelope!
    const exp = await callJson(client, 'mixdown_export', {
      project_id: pid, out_dir: mixDir, name: 'AcceptanceC_ToneAuto', allow_overwrite: false, timeout_sec: 120,
    });
    evidence.mixdown_export = exp;

    const regions = [
      { name: 'pre_0db', start_sec: 1.5, end_sec: 3.5, expected_db: 0.0 },
      { name: 'plateau_2db', start_sec: 5.1, end_sec: 5.4, expected_db: 2.0 },
      { name: 'lifted_2.5db', start_sec: 6.2, end_sec: 8.8, expected_db: 2.5 },
      { name: 'post_plateau_2db', start_sec: 9.6, end_sec: 9.9, expected_db: 2.0 },
      { name: 'post_0db', start_sec: 12.0, end_sec: 17.0, expected_db: 0.0 },
    ];
    const env = runPyCli([
      'measure-envelope',
      '--rendered', exp.target.path,
      '--source', toneWav,
      '--window-ms', '20',
      '--hop-ms', '5',
      '--regions', JSON.stringify(regions),
    ]);
    evidence.envelope_measurement = env;
    console.log('ENVELOPE PRECISION:', JSON.stringify(env.regions, null, 2));

    // 5. Fault & safety checks
    evidence.fault_tests = {};
    // 5a. Export overwrite collision guard (refused without allow_overwrite=true)
    evidence.fault_tests.export_collision_refused = await callJson(client, 'mixdown_export', {
      project_id: pid, out_dir: mixDir, name: 'AcceptanceC_ToneAuto', allow_overwrite: false,
    });
    // 5b. Unsupported/missing plugin guard
    evidence.fault_tests.missing_plugin_refused = await callJson(client, 'fx_add', {
      project_id: pid, track_id: 'track-01', slot_kind: 'insert', plugin_name: 'NonExistentPluginXYZ',
    });
    // 5c. Duplicate operation_id idempotency guard
    evidence.fault_tests.duplicate_op_refused = await callJson(client, 'automation_apply', {
      project_id: pid, track_id: 'track-01', revision: autoRel.revision,
      mode: 'relative_db', start_sec: 6.0, end_sec: 9.0, delta_db: 0.5, operation_id: relOpId,
    });
    // 5d. Stale revision guard
    evidence.fault_tests.stale_revision_refused = await callJson(client, 'automation_apply', {
      project_id: pid, track_id: 'track-01', revision: 'r1',
      mode: 'relative_db', start_sec: 6.0, end_sec: 9.0, delta_db: 0.5, operation_id: `stale-${ts}`,
    });
    // 5e. Window move perturbation + reopen + verify readback still works!
    evidence.layout_perturbation = await moveCubaseWindowTemporarily(40, 30);
    evidence.reopen_after_move = await callJson(client, 'project_reopen', { project_id: pid });
    evidence.readback_after_reopen = await callJson(client, 'automation_get', { project_id: pid, track_id: 'track-01' });
    // Restore window position back
    await moveCubaseWindowTemporarily(-40, -30);

    // 5f. Snapshot restore verification
    evidence.save = await callJson(client, 'project_save', { project_id: pid });
    evidence.source_hashes = await callJson(client, 'source_hashes_verify');

    const maxPlateauErr = Math.max(...env.regions.map((r) => Math.abs(r.median_error_db ?? 99)));
    evidence.max_plateau_error_db = maxPlateauErr;
    evidence.passed = Boolean(
      maxPlateauErr <= 0.1 &&
      evidence.fault_tests.export_collision_refused.ok === false &&
      evidence.fault_tests.missing_plugin_refused.ok === false &&
      evidence.fault_tests.duplicate_op_refused.ok === false &&
      evidence.fault_tests.stale_revision_refused.ok === false &&
      evidence.source_hashes.all_match
    );
    evidence.finished_at = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, 'runs', 'acceptance_c_result.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('\nACCEPTANCE C PASSED:', evidence.passed, 'max_plateau_error_db:', maxPlateauErr);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('ACCEPTANCE_C_FAIL:', e);
  process.exit(1);
});
