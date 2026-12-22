import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const STEMS_DIR = 'G:\\术力口\\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\\混音分轨';

const STEMS = [
  '01_主唱含效果.wav',
  '02_伴奏.wav',
  '03_和声含效果.wav',
  '04_叠唱左.wav',
  '05_叠唱右.wav',
  '06_共用短房间声.wav',
].map((n) => path.join(STEMS_DIR, n));

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 240000 });
  const parsed = JSON.parse(res.content?.[0]?.text || '{}');
  console.log(`\n=== ${name} (ok=${parsed.ok}, verified=${parsed.verified}, status=${parsed.status || 'n/a'}) ===`);
  if (!parsed.ok || parsed.verified === false) {
    console.log(JSON.stringify(parsed, null, 2).slice(0, 1800));
  }
  return parsed;
}

async function main() {
  const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const runDir = path.join(ROOT, 'runs', `acceptance_a_${ts}`);
  const outMixDir = path.join(runDir, 'Mixdown');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(outMixDir, { recursive: true });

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
  const client = new Client({ name: 'acceptance-a-client', version: '0.1.0' });
  await client.connect(transport);
  const evidence = { started_at: new Date().toISOString(), run_dir: runDir, stems: STEMS };
  try {
    // 1. Create blank 44.1 kHz / 24-bit project
    const created = await callJson(client, 'project_create_blank', {
      project_dir: runDir,
      project_name: `AcceptanceA_${ts}`,
      sample_rate_hz: 44100,
      bit_depth: 24,
    });
    evidence.project_create_blank = created;
    if (!created.ok) throw new Error('project_create_blank failed');
    const pid = created.target.project_id;

    // 2. Import 6 v15 stems from zero
    const imp = await callJson(client, 'import_stems', {
      project_id: pid,
      stem_paths: STEMS,
      disable_musical_mode: true,
    });
    evidence.import_stems = imp;
    if (!imp.ok) throw new Error('import_stems failed');
    console.log('Imported tracks:', imp.observed.tracks.map(t => `${t.track_id}:${t.name}`));
    console.log('All at zero:', imp.observed.all_at_zero, 'All internal:', imp.observed.all_internal_audio);

    // 3. Save project
    evidence.project_save = await callJson(client, 'project_save', { project_id: pid });

    // 4. Export Stereo Out 44.1 kHz / 24-bit WAV
    const exp = await callJson(client, 'mixdown_export', {
      project_id: pid,
      out_dir: outMixDir,
      name: 'AcceptanceA_Sum',
      allow_overwrite: false,
      sample_rate_hz: 44100,
      bit_depth: 24,
      timeout_sec: 180,
    });
    evidence.mixdown_export = exp;
    if (!exp.ok) throw new Error('mixdown_export failed');

    // 5. Verify bit-exact 24-bit integer PCM sum of the 6 stems
    const ver = await callJson(client, 'audio_verify', {
      path: exp.target.path,
      stem_paths: STEMS,
      lag_timestamps_sec: [1.0, 83.0, 187.0, 225.0],
    });
    evidence.audio_verify_vs_stems = ver;
    console.log('ACCEPTANCE A AUDIO VERIFY:', JSON.stringify({
      frames: ver.frame_count_samples,
      duration_sec: ver.duration_sec,
      sample_rate_hz: ver.sample_rate_hz,
      bit_depth: ver.bit_depth,
      bit_exact_match: ver.bit_exact_match,
      max_int_residual: ver.max_int_residual,
      rms_diff_dbfs: ver.rms_diff_dbfs,
      clipping_samples: ver.clipping_samples,
      lag_checks: ver.lag_checks,
    }, null, 2));

    evidence.passed = Boolean(
      ver.frame_count_samples === 10166285 &&
      ver.bit_exact_match === true &&
      ver.max_int_residual === 0 &&
      ver.clipping_samples === 0
    );
    evidence.source_hashes = await callJson(client, 'source_hashes_verify');
    evidence.finished_at = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, 'runs', 'acceptance_a_result.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('\nACCEPTANCE A PASSED:', evidence.passed);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('ACCEPTANCE_A_FAIL:', e);
  process.exit(1);
});
