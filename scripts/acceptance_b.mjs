import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const STEMS_DIR = 'G:\\术力口\\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\\混音分轨';
const REF_WAV = 'G:\\术力口\\星が瞬くこんな夜に_v15_Cubase_LE实验\\Native\\Mixdown\\Hoshi_Native.wav';

const STEMS = [
  '01_主唱含效果.wav',
  '02_伴奏.wav',
  '03_和声含效果.wav',
  '04_叠唱左.wav',
  '05_叠唱右.wav',
  '06_共用短房间声.wav',
].map((n) => path.join(STEMS_DIR, n));

// Representative editable volume automation curve matching 工程说明.txt sections:
// base +0.12 dB, 0:43-1:09 +0.38 dB, 1:15-1:24 +0.35 dB, chorus +0.19 dB, 2:04 & 3:02 back to 0 dB
const VOCAL_AUTOMATION_POINTS = [
  { time_sec: 0.76,   value_db: 0.12 },
  { time_sec: 42.09,  value_db: 0.12 },
  { time_sec: 43.61,  value_db: 0.38 },
  { time_sec: 68.23,  value_db: 0.38 },
  { time_sec: 69.59,  value_db: 0.12 },
  { time_sec: 74.00,  value_db: 0.12 },
  { time_sec: 75.21,  value_db: 0.35 },
  { time_sec: 83.72,  value_db: 0.35 },
  { time_sec: 84.94,  value_db: 0.19 },
  { time_sec: 105.91, value_db: 0.19 },
  { time_sec: 107.43, value_db: 0.00 },
  { time_sec: 113.05, value_db: 0.00 },
  { time_sec: 115.03, value_db: 0.18 },
  { time_sec: 123.53, value_db: 0.18 },
  { time_sec: 124.45, value_db: 0.00 },
  { time_sec: 126.88, value_db: 0.00 },
  { time_sec: 127.94, value_db: 0.18 },
  { time_sec: 134.02, value_db: 0.18 },
  { time_sec: 135.99, value_db: 0.00 },
  { time_sec: 165.02, value_db: 0.00 },
  { time_sec: 166.99, value_db: 0.19 },
  { time_sec: 181.58, value_db: 0.00 },
  { time_sec: 184.92, value_db: 0.00 },
  { time_sec: 186.14, value_db: 0.14 },
  { time_sec: 193.13, value_db: 0.14 },
  { time_sec: 194.95, value_db: 0.00 },
];

const AB_SEGMENTS = [
  [43.0, 49.3],
  [85.0, 91.5],
  [123.3, 129.4],
  [166.0, 172.5],
  [187.45, 193.67],
  [199.0, 205.6],
];

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
  const parsed = JSON.parse(res.content?.[0]?.text || '{}');
  console.log(`\n=== ${name} (ok=${parsed.ok}, verified=${parsed.verified}, status=${parsed.status || 'n/a'}) ===`);
  if (!parsed.ok || parsed.verified === false) {
    console.log(JSON.stringify(parsed, null, 2).slice(0, 1200));
  }
  return parsed;
}

async function main() {
  const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const runDir = path.join(ROOT, 'runs', `acceptance_b_${ts}`);
  const mixDir = path.join(runDir, 'Mixdown');
  const abDir = path.join(runDir, 'AB_vs_Reference');
  fs.mkdirSync(mixDir, { recursive: true });
  fs.mkdirSync(abDir, { recursive: true });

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
  const client = new Client({ name: 'acceptance-b-client', version: '0.1.0' });
  await client.connect(transport);

  const evidence = { started_at: new Date().toISOString(), run_dir: runDir, ref_wav: REF_WAV };
  try {
    // 1. Build from a brand-new blank 44.1 kHz / 24-bit project (NEVER copying Hoshi_Native.cpr!)
    const created = await callJson(client, 'project_create_blank', {
      project_dir: runDir,
      project_name: `AcceptanceB_${ts}`,
      sample_rate_hz: 44100,
      bit_depth: 24,
    });
    evidence.project_create_blank = created;
    if (!created.ok) throw new Error('project_create_blank failed');
    const pid = created.target.project_id;

    // 2. Import the 6 v15 stems cleanly from zero
    const imp = await callJson(client, 'import_stems', {
      project_id: pid,
      stem_paths: STEMS,
      disable_musical_mode: true,
    });
    evidence.import_stems = imp;
    if (!imp.ok) throw new Error('import_stems failed');

    // 3. Configure Track 01: Standard Compressor + EQ Band 2 + Volume Automation (26 real points)
    evidence.t01_comp_add = await callJson(client, 'fx_add', {
      project_id: pid, track_id: 'track-01', slot_kind: 'channel_strip', plugin_name: 'Standard Compressor',
    });
    evidence.t01_comp_set = await callJson(client, 'fx_set', {
      project_id: pid, track_id: 'track-01', slot_kind: 'channel_strip', plugin_name: 'Standard Compressor',
      params: {
        threshold_db: -15.0,
        ratio: 1.5,
        attack_ms: 17.0,
        hold_ms: 1,
        release_ms: 115,
        auto_makeup: false,
        makeup_db: 0.0,
        dry_mix_pct: 0,
      },
    });
    evidence.t01_eq_set = await callJson(client, 'channel_eq_set', {
      project_id: pid, track_id: 'track-01',
      bands: [{ band: 2, enabled: true, freq_hz: 610, gain_db: 0.7, q_factor: 0.8 }],
    });

    // 4. Configure Track 02: fader -0.15 dB, EQ Band 3 (2670 Hz, -0.6 dB, Q 1.1)
    evidence.t02_fader = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-02', volume_db: -0.15 });
    evidence.t02_eq_set = await callJson(client, 'channel_eq_set', {
      project_id: pid, track_id: 'track-02',
      bands: [{ band: 3, enabled: true, freq_hz: 2670, gain_db: -0.6, q_factor: 1.1 }],
    });

    // 5. Configure Tracks 03, 04, 05 faders
    evidence.t03_fader = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-03', volume_db: 0.85 });
    evidence.t04_fader = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-04', volume_db: 0.55 });
    evidence.t05_fader = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-05', volume_db: 0.55 });

    // 6. Configure Track 06: fader -0.30 dB, Insert 1 RoomWorks SE
    evidence.t06_fader = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-06', volume_db: -0.30 });
    evidence.t06_rw_add = await callJson(client, 'fx_add', {
      project_id: pid, track_id: 'track-06', slot_kind: 'insert', slot_index: 1, plugin_name: 'RoomWorks SE',
    });
    evidence.t06_rw_set = await callJson(client, 'fx_set', {
      project_id: pid, track_id: 'track-06', slot_kind: 'insert', plugin_name: 'RoomWorks SE',
      params: {
        predelay_ms: 8,
        reverb_time_sec: 0.49,
        diffusion_pct: 50,
        low_level_pct: 60,
        high_level_pct: 30,
        mix_pct: 14,
      },
    });

    // 7. Write real Volume Automation curve on Track 01 (26 points, R ON, W OFF)
    const revBeforeAuto = evidence.t06_rw_set.revision;
    evidence.t01_auto = await callJson(client, 'automation_apply', {
      project_id: pid,
      track_id: 'track-01',
      revision: revBeforeAuto,
      lane: 'volume',
      mode: 'set_points',
      points: VOCAL_AUTOMATION_POINTS,
      operation_id: `acc-b-vocal-curve-${ts}`,
      ensure_read_on: true,
    });
    console.log('Vocal automation precision:', evidence.t01_auto.precision_note, 'count:', evidence.t01_auto.observed?.point_count);

    // 8. Save -> Close -> Reopen -> Verify everything survived reopen!
    evidence.save = await callJson(client, 'project_save', { project_id: pid });
    evidence.reopen = await callJson(client, 'project_reopen', { project_id: pid });
    evidence.reopen_tracks = await callJson(client, 'tracks_list', { project_id: pid });
    evidence.reopen_t01_fx = await callJson(client, 'fx_list', { project_id: pid, track_id: 'track-01' });
    evidence.reopen_t06_fx = await callJson(client, 'fx_list', { project_id: pid, track_id: 'track-06' });
    evidence.reopen_t01_eq = await callJson(client, 'channel_eq_get', { project_id: pid, track_id: 'track-01' });
    evidence.reopen_t02_eq = await callJson(client, 'channel_eq_get', { project_id: pid, track_id: 'track-02' });
    evidence.reopen_t01_auto = await callJson(client, 'automation_get', { project_id: pid, track_id: 'track-01' });

    // 9. Export full stereo mixdown & verify against reference Hoshi_Native.wav
    const exp = await callJson(client, 'mixdown_export', {
      project_id: pid,
      out_dir: mixDir,
      name: 'AcceptanceB_Mix',
      sample_rate_hz: 44100,
      bit_depth: 24,
      timeout_sec: 180,
    });
    evidence.mixdown_export = exp;
    const ver = await callJson(client, 'audio_verify', {
      path: exp.target.path,
      reference_path: REF_WAV,
      lag_timestamps_sec: [1.0, 43.0, 85.0, 123.3, 166.0, 187.45, 199.0],
    });
    evidence.audio_verify = ver;
    console.log('ACCEPTANCE B AUDIO VERIFY:', JSON.stringify({
      frames: ver.frame_count_samples,
      duration_sec: ver.duration_sec,
      integrated_lufs: ver.integrated_lufs,
      reference_lufs: ver.reference_lufs,
      delta_lufs: ver.delta_lufs,
      true_peak_dbtp: ver.true_peak_dbtp,
      clipping_samples: ver.clipping_samples,
      rms_diff_dbfs: ver.rms_diff_dbfs,
      lag_checks: ver.lag_checks,
    }, null, 2));

    // 10. Bypass & restore proof on RoomWorks SE, Standard Compressor, and EQ (full export delta)
    evidence.bypass_tests = {};
    for (const [label, track_id, slot_kind, plugin_name] of [
      ['roomworks', 'track-06', 'insert', 'RoomWorks SE'],
      ['compressor', 'track-01', 'channel_strip', 'Standard Compressor'],
      ['vocal_eq', 'track-01', 'channel_eq', 'EQ'],
    ]) {
      const bOn = await callJson(client, 'fx_bypass', { project_id: pid, track_id, slot_kind, plugin_name, bypassed: true });
      const bExp = await callJson(client, 'mixdown_export', {
        project_id: pid, out_dir: mixDir, name: `bypass_${label}`, allow_overwrite: true, timeout_sec: 180,
      });
      const bCmp = await callJson(client, 'audio_verify', { path: bExp.target.path, reference_path: exp.target.path });
      const bOff = await callJson(client, 'fx_bypass', { project_id: pid, track_id, slot_kind, plugin_name, bypassed: false });
      evidence.bypass_tests[label] = {
        bypass_on_verified: bOn.verified,
        bypass_off_verified: bOff.verified,
        rms_diff_vs_mix_dbfs: bCmp.rms_diff_dbfs,
        delta_lufs: bCmp.delta_lufs,
      };
      console.log(`BYPASS ${label}:`, JSON.stringify(evidence.bypass_tests[label]));
    }

    // 11. Build 6 LUFS-matched A/B comparison clips vs Hoshi_Native.wav
    evidence.ab_comparison = await callJson(client, 'audio_compare_ab', {
      reference_wav: REF_WAV,
      candidate_wav: exp.target.path,
      out_dir: abDir,
      segments: AB_SEGMENTS,
      label_a: 'A_Hoshi_Native_Ref',
      label_b: 'B_AcceptanceB_MCP',
    });

    evidence.source_hashes = await callJson(client, 'source_hashes_verify');
    evidence.passed = Boolean(
      ver.frame_count_samples === 10166285 &&
      ver.clipping_samples === 0 &&
      ver.true_peak_dbtp <= -1.0 &&
      Math.abs(ver.delta_lufs ?? 99) <= 0.3 &&
      evidence.source_hashes.all_match
    );
    evidence.finished_at = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, 'runs', 'acceptance_b_result.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('\nACCEPTANCE B PASSED:', evidence.passed);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('ACCEPTANCE_B_FAIL:', e);
  process.exit(1);
});
