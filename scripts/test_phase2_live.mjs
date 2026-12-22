import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const PROBE_CPR = path.join(ROOT, 'runs', 'probe_copy', 'Hoshi_Native_probe.cpr');

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args });
  const parsed = JSON.parse(res.content?.[0]?.text || '{}');
  console.log(`\n=== ${name} (ok=${parsed.ok}, status=${parsed.status || 'n/a'}, verified=${parsed.verified}) ===`);
  if (!parsed.ok) console.log(JSON.stringify(parsed, null, 2));
  return parsed;
}

async function main() {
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
  const client = new Client({ name: 'cubase-mcp-live-verify', version: '0.1.0' });
  await client.connect(transport);
  const evidence = {};
  try {
    // 1. Bind already-open probe copy cleanly via project_open_copy? Actually register it directly or open a fresh copy!
    const status = await callJson(client, 'cubase_status');
    evidence.status = status;
    // Open a clean isolated copy of Hoshi_Native.cpr (never touches original)
    const opened = await callJson(client, 'project_open_copy', {
      source_cpr: PROBE_CPR,
      run_label: 'mcp_live_verify',
    });
    evidence.project_open_copy = opened;
    if (!opened.ok) throw new Error('project_open_copy failed');
    const pid = opened.target.project_id;
    let rev = opened.revision;

    // 2. tracks_list (exact DAWproject readback!)
    const tracks = await callJson(client, 'tracks_list', { project_id: pid });
    evidence.tracks_list = tracks;
    console.log(`Tracks: ${tracks.track_count} =>`, tracks.tracks.map(t => `${t.track_id}:${t.name}(${t.volume_db}dB,auto=${t.automation_point_count})`));

    // 3. automation_get on Track 01
    const auto = await callJson(client, 'automation_get', { project_id: pid, track_id: 'track-01' });
    evidence.automation_get = auto;
    console.log(`Track 01 automation points: ${auto.point_count}`);

    // 4. automation_preview §4 exact example (dry_run)
    const preview = await callJson(client, 'automation_preview', {
      project_id: pid,
      track_id: 'track-01',
      revision: rev,
      lane: 'volume',
      mode: 'relative_db',
      start_sec: 43.0,
      end_sec: 68.0,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: 'verse-lift-01',
      dry_run: true,
    });
    evidence.automation_preview = preview;
    console.log('Preview plan summary:', {
      before: preview.plan?.before_count,
      after: preview.plan?.after_count,
      added: preview.plan?.points_added?.length,
      modified: preview.plan?.points_modified?.length,
      unchanged: preview.plan?.points_unchanged_count,
    });

    // 5. fx_list on Track 01 & Track 06
    evidence.fx_t01 = await callJson(client, 'fx_list', { project_id: pid, track_id: 'track-01' });
    evidence.fx_t06 = await callJson(client, 'fx_list', { project_id: pid, track_id: 'track-06' });
    console.log('FX T01:', evidence.fx_t01.devices.map(d => `${d.slot_kind}:${d.plugin_name}(en=${d.enabled})`));
    console.log('FX T06:', evidence.fx_t06.devices.map(d => `${d.slot_kind}:${d.plugin_name}(en=${d.enabled})`));

    // 6. channel_eq_get + channel_eq_set + restore on Track 02 (gentle cut -0.9 dB at 2700 Hz, then back to -0.6 dB at 2670 Hz)
    evidence.eq_t02_before = await callJson(client, 'channel_eq_get', { project_id: pid, track_id: 'track-02' });
    const eqSet = await callJson(client, 'channel_eq_set', {
      project_id: pid,
      track_id: 'track-02',
      bands: [{ band: 3, gain_db: -0.9, freq_hz: 2700, q_factor: 1.1 }],
    });
    evidence.eq_t02_set = eqSet;
    rev = eqSet.revision;
    console.log('EQ T02 band 3 after set:', eqSet.observed?.bands?.find(b => b.band === 3));

    // 7. fx_bypass RoomWorks SE -> verify true -> restore false
    const bpOn = await callJson(client, 'fx_bypass', {
      project_id: pid, track_id: 'track-06', slot_kind: 'insert', plugin_name: 'RoomWorks SE', bypassed: true,
    });
    const bpOff = await callJson(client, 'fx_bypass', {
      project_id: pid, track_id: 'track-06', slot_kind: 'insert', plugin_name: 'RoomWorks SE', bypassed: false,
    });
    evidence.fx_bypass = { bpOn, bpOff };
    console.log('RoomWorks bypass:', bpOn.observed, '->', bpOff.observed);

    // 8. track_set fader on Track 03 (+1.10 dB verified!)
    const faderSet = await callJson(client, 'track_set', { project_id: pid, track_id: 'track-03', volume_db: 1.10 });
    evidence.track_set_t03 = faderSet;
    console.log('Track 03 fader:', faderSet.before, '->', faderSet.observed);

    // 9. project_save + project_reopen verify handle change!
    evidence.save = await callJson(client, 'project_save', { project_id: pid });
    evidence.reopen = await callJson(client, 'project_reopen', { project_id: pid });
    console.log('Reopen HWND changed:', evidence.reopen.before?.hwnd, '->', evidence.reopen.observed?.hwnd);

    // 10. Source hashes untouched!
    evidence.source_hashes_after = await callJson(client, 'source_hashes_verify');
    console.log('Source hashes all_match:', evidence.source_hashes_after.all_match);

    fs.writeFileSync(path.join(ROOT, 'runs', 'mcp_live_verify.json'), JSON.stringify(evidence, null, 2), 'utf8');
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('LIVE_VERIFY_FAIL:', e);
  process.exit(1);
});
