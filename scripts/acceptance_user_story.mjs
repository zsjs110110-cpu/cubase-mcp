/**
 * §1 / §4 End-to-End User Story Acceptance via Real MCP Stdio Client:
 * "复制当前工程，把主唱 43 到 68 秒的音量相对提高 0.3 dB，前后各用 0.5 秒过渡。
 *  保留这段原有的起伏，其他段落不动。伴奏在 2.7 kHz 附近轻削一点。
 *  保存，重开确认，导出整曲和快唱段等响对比。"
 */

import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');

async function callJson(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
  const parsed = JSON.parse(res.content?.[0]?.text || '{}');
  console.log(`\n=== ${name} (ok=${parsed.ok}, verified=${parsed.verified}, status=${parsed.status || 'n/a'}) ===`);
  if (!parsed.ok || parsed.verified === false) {
    console.log(JSON.stringify(parsed, null, 2).slice(0, 1000));
  }
  return parsed;
}

async function main() {
  // Use latest Acceptance B CPR if available, otherwise fallback to probe_copy
  const accBPath = path.join(ROOT, 'runs', 'acceptance_b_result.json');
  let sourceCpr = path.join(ROOT, 'runs', 'probe_copy', 'Hoshi_Native_probe.cpr');
  let baselineWav = 'G:\\术力口\\星が瞬くこんな夜に_v15_Cubase_LE实验\\Native\\Mixdown\\Hoshi_Native.wav';
  if (fs.existsSync(accBPath)) {
    const accB = JSON.parse(fs.readFileSync(accBPath, 'utf8'));
    if (accB.project_create_blank?.target?.cpr_path && fs.existsSync(accB.project_create_blank.target.cpr_path)) {
      sourceCpr = accB.project_create_blank.target.cpr_path;
      baselineWav = accB.mixdown_export?.target?.path || baselineWav;
    }
  }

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
  const client = new Client({ name: 'acceptance-user-story', version: '0.1.0' });
  await client.connect(transport);
  const evidence = { started_at: new Date().toISOString(), source_cpr: sourceCpr, baseline_wav: baselineWav };
  try {
    // 1. Copy current project
    const opened = await callJson(client, 'project_open_copy', {
      source_cpr: sourceCpr,
      run_label: 'user_story',
    });
    evidence.project_open_copy = opened;
    if (!opened.ok) throw new Error('project_open_copy failed');
    const pid = opened.target.project_id;
    const mixDir = path.join(opened.target.work_dir, 'Mixdown');
    const abDir = path.join(opened.target.work_dir, 'AB_compare');

    // 2. Read tracks and exact vocal automation
    evidence.tracks = await callJson(client, 'tracks_list', { project_id: pid });
    evidence.vocal_auto_before = await callJson(client, 'automation_get', { project_id: pid, track_id: 'track-01' });

    // 3. Dry-run preview (§4 exact example)
    const opId = `verse-lift-${Date.now()}`;
    const preview = await callJson(client, 'automation_preview', {
      project_id: pid,
      track_id: 'track-01',
      revision: evidence.tracks.revision,
      lane: 'volume',
      mode: 'relative_db',
      start_sec: 43.0,
      end_sec: 68.0,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: opId,
      dry_run: true,
    });
    evidence.preview = preview;

    // 4. Apply relative +0.3 dB (43..68 s, 0.5 s fade in/out, preserving existing contour)
    const applied = await callJson(client, 'automation_apply', {
      project_id: pid,
      track_id: 'track-01',
      revision: preview.revision,
      lane: 'volume',
      mode: 'relative_db',
      start_sec: 43.0,
      end_sec: 68.0,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: opId,
      dry_run: false,
      ensure_read_on: true,
    });
    evidence.applied = applied;

    // 5. Verify duplicate operation_id is strictly rejected (idempotency guard!)
    const dupCheck = await callJson(client, 'automation_apply', {
      project_id: pid,
      track_id: 'track-01',
      revision: applied.revision,
      lane: 'volume',
      mode: 'relative_db',
      start_sec: 43.0,
      end_sec: 68.0,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: opId,
      dry_run: false,
    });
    evidence.duplicate_operation_guard = dupCheck;

    // 6. Gentle cut on accompaniment near 2.7 kHz
    const eqBefore = await callJson(client, 'channel_eq_get', { project_id: pid, track_id: 'track-02' });
    const b3Before = eqBefore.bands?.find((b) => b.band === 3);
    const targetGain = Number(((b3Before?.gain_db ?? -0.6) - 0.3).toFixed(1));
    evidence.eq_update = await callJson(client, 'channel_eq_set', {
      project_id: pid,
      track_id: 'track-02',
      bands: [{ band: 3, enabled: true, freq_hz: 2700, gain_db: targetGain, q_factor: 1.1 }],
    });

    // 7. Save & reopen & verify changes persisted
    evidence.save = await callJson(client, 'project_save', { project_id: pid });
    evidence.reopen = await callJson(client, 'project_reopen', { project_id: pid });
    evidence.vocal_auto_after_reopen = await callJson(client, 'automation_get', { project_id: pid, track_id: 'track-01' });
    evidence.eq_after_reopen = await callJson(client, 'channel_eq_get', { project_id: pid, track_id: 'track-02' });

    // 8. Export full mix & generate LUFS-matched full + fast-verse comparison
    const exp = await callJson(client, 'mixdown_export', {
      project_id: pid,
      out_dir: mixDir,
      name: 'UserStory_Edited',
      timeout_sec: 180,
    });
    evidence.mixdown_export = exp;
    evidence.audio_verify = await callJson(client, 'audio_verify', { path: exp.target.path, reference_path: baselineWav });
    evidence.ab_comparison = await callJson(client, 'audio_compare_ab', {
      reference_wav: baselineWav,
      candidate_wav: exp.target.path,
      out_dir: abDir,
      segments: [[0.5, 229.0], [43.0, 68.0], [43.0, 49.3]],
      label_a: 'A_Before_Edit',
      label_b: 'B_After_UserStory',
    });

    // 9. Verify restore from pre-automation snapshot via MCP project_restore creates intact pre-edit bundle
    const snapId = applied.snapshot_id;
    const snapPath = applied.snapshot_path;
    let restored = null;
    if (snapId) {
      restored = await callJson(client, 'project_restore', { snapshot_id: snapId, open_now: false });
    }
    evidence.restore = restored;
    evidence.restore_note = {
      snapshot_id: snapId || null,
      pre_edit_snapshot_cpr: snapPath,
      exists: Boolean(snapPath && fs.existsSync(snapPath)),
      restored_cpr: restored?.observed?.restored_cpr || null,
      restored_verified: Boolean(restored?.verified),
    };
    evidence.source_hashes = await callJson(client, 'source_hashes_verify');
    evidence.passed = Boolean(
      applied.ok &&
      dupCheck.ok === false && dupCheck.error?.error_code === 'DUPLICATE_OPERATION_ID' &&
      evidence.eq_update.verified &&
      evidence.reopen.verified &&
      restored?.verified &&
      evidence.source_hashes.all_match
    );
    evidence.finished_at = new Date().toISOString();
    fs.writeFileSync(path.join(ROOT, 'runs', 'acceptance_user_story_result.json'), JSON.stringify(evidence, null, 2), 'utf8');
    console.log('\nUSER STORY PASSED:', evidence.passed);
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('USER_STORY_FAIL:', e);
  process.exit(1);
});
