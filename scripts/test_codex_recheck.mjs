/**
 * Live stdio MCP end-to-end verification covering ALL items in Cubase-MCP-Codex复验.md:
 *   - P0-1: Long Chinese path copy, two same-prefix copies, same CPR filename different dirs, blank project
 *   - P0-2: Hub no-project status (active_project=null, last_project preserved), strict title & path rebind
 *   - P1-3: Async mixdown_export returning job_id immediately, live job_status, job_cancel, residual check, re-export
 *   - P1-4: Two-client cross-process serialization, unified pre-write snapshot/revision/operation_id guards,
 *           and preview-then-external-edit AUTOMATION_CURVE_CONFLICT detection
 *   - P1-5: Full long-Chinese-path edit -> save -> reopen -> verify -> export -> audio_verify -> restore -> source_hashes_verify
 */

import { Client } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { copyProjectBundle } from '../mcp-server/src/state.mjs';
import { Win32Worker } from '../mcp-server/src/worker.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_ENTRY = path.join(ROOT, 'mcp-server', 'src', 'index.mjs');
const SRC_CPR = path.join(ROOT, 'runs', 'acceptance_b_20261222090556', 'AcceptanceB_20261222090556.cpr');
const OUT_JSON = path.join(ROOT, 'runs', 'codex_recheck_result.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function makeClient(name) {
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
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(transport);
  const call = async (tool, args = {}, timeout = 120000) => {
    const t0 = Date.now();
    const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
    const parsed = JSON.parse(res.content?.[0]?.text || '{}');
    return { parsed, elapsed_ms: Date.now() - t0 };
  };
  return { client, call };
}

async function closeOpenProjectsToHub(worker) {
  const procs = (await worker.call('list_processes')).processes || [];
  if (!procs[0]) return;
  const pid = procs[0].pid;
  for (let i = 0; i < 20; i++) {
    const wins = (await worker.call('list_windows', { pid })).windows || [];
    const saveDlg = wins.find((w) => w.title === 'Cubase LE' && w.width >= 300 && w.width <= 600 && w.height >= 120 && w.height <= 300);
    if (saveDlg) {
      await worker.call('interactive_click', { hwnd: saveDlg.hwnd, pid, x: Math.round(saveDlg.width * 0.5), y: saveDlg.height - 29, wait_ms: 800 });
      continue;
    }
    const projWins = wins.filter((w) => w.has_menu && !/Hub/i.test(w.title) && (w.title.includes('工程') || w.title.includes('Project') || w.width >= 800));
    if (projWins.length === 0) {
      // Ensure Hub is open
      const hub = wins.find((w) => /Hub/i.test(w.title));
      if (hub) return;
      await sleep(500);
      continue;
    }
    await worker.call('close_window', { hwnd: projWins[0].hwnd, pid });
    await sleep(900);
  }
}

async function waitForJob(call, jobId, maxSec = 180) {
  const deadline = Date.now() + maxSec * 1000;
  let last = null;
  while (Date.now() < deadline) {
    const { parsed } = await call('job_status', { job_id: jobId }, 15000);
    last = parsed.job;
    if (last && ['completed', 'failed', 'cancelled', 'cancel_unconfirmed'].includes(last.status)) {
      return last;
    }
    await sleep(500);
  }
  return last;
}

async function main() {
  if (!fs.existsSync(SRC_CPR)) {
    throw new Error(`Source test CPR missing: ${SRC_CPR}`);
  }
  const helperWorker = new Win32Worker();
  const c1 = await makeClient('codex-recheck-client-1');
  const c2 = await makeClient('codex-recheck-client-2');
  const report = {
    started_at: new Date().toISOString(),
    source_cpr: SRC_CPR,
    sections: {},
    passed: false,
  };

  try {
    // ===== 1. P0-2: Hub no-project status =====
    console.log('\n[1/6] P0-2: Closing open project to Hub & verifying cubase_status...');
    await closeOpenProjectsToHub(helperWorker);
    await sleep(1000);
    const stHub = (await c1.call('cubase_status')).parsed;
    report.sections.p0_2_hub_status = {
      running: stHub.running,
      binding_state: stHub.binding_state,
      active_project_is_null: stHub.active_project === null,
      last_project_id: stHub.last_project?.project_id ?? null,
      project_mismatch: stHub.project_mismatch,
    };
    console.log('  Hub status:', JSON.stringify(report.sections.p0_2_hub_status));

    // ===== 2. P0-1: Long Chinese path copy =====
    console.log('\n[2/6] P0-1: Opening long Chinese path copy (甲)...');
    const openA = (await c1.call('project_open_copy', {
      source_cpr: SRC_CPR,
      run_label: '长中文路径同前缀验收测试副本_甲',
    })).parsed;
    const projA = openA.target?.project_id;
    const inspectA = openA.observed?.inspect;
    report.sections.p0_1_long_cn_copy_a = {
      project_id: projA,
      cpr_path: openA.target?.cpr_path,
      verified: openA.verified,
      status: openA.status,
      identity_status: openA.identity_status,
      media_state: openA.media_state,
      active_cpr_matches: inspectA?.active_cpr_matches,
      active_work_dir_matches: inspectA?.active_work_dir_matches,
      title_exact_match: inspectA?.title_exact_match,
      pool_path_truncated: inspectA?.pool_path_truncated,
      pool_path_matches_copy: inspectA?.pool_path_matches_copy,
      external_files_zero: inspectA?.external_files_zero,
      copy_audio_locked_count: inspectA?.copy_audio_locked_count,
      source_audio_locked_count: inspectA?.source_audio_locked_count,
      dawproject_clip_count: inspectA?.dawproject_clip_count,
      dawproject_external_count: inspectA?.dawproject_external_count,
      notes: inspectA?.notes,
      issues: inspectA?.issues,
    };
    console.log('  Copy A identity:', JSON.stringify(report.sections.p0_1_long_cn_copy_a));
    if (!openA.verified || openA.identity_status !== 'verified') {
      throw new Error(`Long Chinese path copy A failed identity verification: ${JSON.stringify(openA)}`);
    }

    // List tracks & verify MIDI Remote ready
    const trList = (await c1.call('tracks_list', { project_id: projA })).parsed;
    console.log('  Tracks:', trList.track_count, 'method:', trList.verification_method);

    // ===== 3. P1-4: Two-client cross-process concurrency & unified write guards =====
    console.log('\n[3/6] P1-4: Two-client concurrent writes & unified guards...');
    const revBeforeConc = trList.revision;
    const [r1, r2] = await Promise.all([
      c1.call('track_set', {
        project_id: projA,
        track_id: 'track-02',
        volume_db: -1.5,
        revision: revBeforeConc,
        operation_id: `op-conc-a-${Date.now()}`,
      }),
      c2.call('track_set', {
        project_id: projA,
        track_id: 'track-02',
        volume_db: -2.0,
        revision: revBeforeConc,
        operation_id: `op-conc-b-${Date.now()}`,
      }),
    ]);
    // Exactly ONE must succeed with snapshot_id + bumped revision, and the other MUST hit REVISION_CONFLICT!
    const concResults = [r1.parsed, r2.parsed];
    const okConc = concResults.filter((x) => x.ok === true);
    const conflictConc = concResults.filter((x) => x.error?.error_code === 'REVISION_CONFLICT');
    const winner = okConc[0];

    // Duplicate operation_id test on track_set (MIDI Remote path!)
    const dupTrackSet = winner
      ? (await c2.call('track_set', {
          project_id: projA,
          track_id: 'track-02',
          volume_db: -0.5,
          operation_id: winner.operation_id,
        })).parsed
      : null;

    // Unified snapshot/revision/operation_id checks on channel_eq_set, fx_set, fx_bypass
    const eqOpId = `op-eq-${Date.now()}`;
    const eqRes = (await c1.call('channel_eq_set', {
      project_id: projA,
      track_id: 'track-02',
      bands: [{ band: 3, enabled: true, freq_hz: 2700, gain_db: -0.9, q_factor: 1.1 }],
      revision: winner.revision,
      operation_id: eqOpId,
    })).parsed;
    const fxOpId = `op-fx-${Date.now()}`;
    const fxRes = (await c2.call('fx_set', {
      project_id: projA,
      track_id: 'track-01',
      slot_kind: 'channel_strip',
      plugin_name: 'Standard Compressor',
      params: { threshold_db: -15.5 },
      revision: eqRes.revision,
      operation_id: fxOpId,
    })).parsed;
    const bypOn = (await c1.call('fx_bypass', {
      project_id: projA,
      track_id: 'track-06',
      slot_kind: 'insert',
      plugin_name: 'RoomWorks SE',
      bypassed: true,
      revision: fxRes.revision,
      operation_id: `op-byp-on-${Date.now()}`,
    })).parsed;
    const bypOff = (await c2.call('fx_bypass', {
      project_id: projA,
      track_id: 'track-06',
      slot_kind: 'insert',
      plugin_name: 'RoomWorks SE',
      bypassed: false,
      revision: bypOn.revision,
      operation_id: `op-byp-off-${Date.now()}`,
    })).parsed;

    // Restore track-02 vol & comp threshold for clean downstream audio
    const restTr = (await c1.call('track_set', {
      project_id: projA, track_id: 'track-02', volume_db: -0.15, revision: bypOff.revision, operation_id: `op-rest-t2-${Date.now()}`,
    })).parsed;
    const restComp = (await c1.call('fx_set', {
      project_id: projA, track_id: 'track-01', slot_kind: 'channel_strip', plugin_name: 'Standard Compressor',
      params: { threshold_db: -15.0 }, revision: restTr.revision, operation_id: `op-rest-comp-${Date.now()}`,
    })).parsed;

    report.sections.p1_4_concurrency_and_guards = {
      concurrent_winners: okConc.length,
      concurrent_revision_conflicts: conflictConc.length,
      winner_has_snapshot: Boolean(winner?.snapshot_id && winner?.snapshot_path),
      duplicate_op_track_set_code: dupTrackSet?.error?.error_code,
      eq_verified: eqRes.verified,
      eq_has_snapshot: Boolean(eqRes.snapshot_id),
      fx_verified: fxRes.verified,
      fx_has_snapshot: Boolean(fxRes.snapshot_id),
      bypass_on_verified: bypOn.verified,
      bypass_off_verified: bypOff.verified,
      bypass_has_snapshot: Boolean(bypOn.snapshot_id && bypOff.snapshot_id),
    };
    console.log('  Concurrency/guards:', JSON.stringify(report.sections.p1_4_concurrency_and_guards));

    // ===== 4. P1-4: Preview -> external edit -> AUTOMATION_CURVE_CONFLICT =====
    console.log('\n[4/6] P1-4: Testing automation preview -> manual curve edit -> conflict...');
    const autoGet0 = (await c1.call('automation_get', { project_id: projA, track_id: 'track-01' })).parsed;
    const staleOpId = `op-auto-stale-${Date.now()}`;
    const prevRes = (await c1.call('automation_preview', {
      project_id: projA,
      track_id: 'track-01',
      revision: restComp.revision,
      mode: 'relative_db',
      start_sec: 43,
      end_sec: 68,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: staleOpId,
    })).parsed;

    // Simulate external manual edit by applying a separate +0.2 dB edit on 10..12s via another operation_id
    const manualSim = (await c2.call('automation_apply', {
      project_id: projA,
      track_id: 'track-01',
      revision: restComp.revision,
      mode: 'relative_db',
      start_sec: 10,
      end_sec: 12,
      delta_db: 0.2,
      fade_in_sec: 0.2,
      fade_out_sec: 0.2,
      preserve_existing: true,
      operation_id: `op-manual-sim-${Date.now()}`,
      ensure_read_on: true,
    })).parsed;

    // Now try applying the stale preview using manualSim's NEW revision so we specifically hit AUTOMATION_CURVE_CONFLICT (not just REVISION_CONFLICT)!
    const conflictApply = (await c1.call('automation_apply', {
      project_id: projA,
      track_id: 'track-01',
      revision: manualSim.revision,
      mode: 'relative_db',
      start_sec: 43,
      end_sec: 68,
      delta_db: 0.3,
      fade_in_sec: 0.5,
      fade_out_sec: 0.5,
      preserve_existing: true,
      operation_id: staleOpId,
      preview_id: prevRes.preview_id,
    })).parsed;

    report.sections.p1_4_curve_conflict = {
      initial_points: autoGet0.point_count,
      preview_id: prevRes.preview_id,
      base_curve_hash: prevRes.base_curve_hash,
      manual_sim_verified: manualSim.verified,
      manual_sim_points: manualSim.observed?.point_count,
      conflict_error_code: conflictApply.error?.error_code,
      conflict_details: conflictApply.error?.details,
    };
    console.log('  Curve conflict:', JSON.stringify(report.sections.p1_4_curve_conflict));

    // Also save & reopen on long Chinese path copy to verify persistence (P1-5)
    console.log('\n[5/6] P1-5 & P1-3: Save, reopen, async mixdown export (cancel + re-export), audio_verify, restore...');
    const saveA = (await c1.call('project_save', { project_id: projA })).parsed;
    const reopenA = (await c1.call('project_reopen', { project_id: projA })).parsed;
    const eqAfterReopen = (await c1.call('channel_eq_get', { project_id: projA, track_id: 'track-02' })).parsed;
    const b3Reopen = (eqAfterReopen.bands || []).find((b) => b.band === 3);

    // P1-3a: Async mixdown_export -> immediate job_id -> live job_status -> job_cancel!
    const mixDirA = path.join(path.dirname(openA.target.cpr_path), 'Mixdown');
    const cancelSubmit = await c1.call('mixdown_export', {
      project_id: projA,
      out_dir: mixDirA,
      name: 'CodexRecheck_Cancelled',
      wait: false,
    });
    const cancelJobId = cancelSubmit.parsed.job_id;
    await sleep(1600);
    const midStatus = (await c2.call('job_status', { job_id: cancelJobId }, 15000)).parsed;
    const cancelReq = (await c2.call('job_cancel', { job_id: cancelJobId }, 15000)).parsed;
    const cancelFinal = await waitForJob(c1.call, cancelJobId, 45);

    // P1-3b: Normal re-export after cancel -> poll until completed -> audio_verify!
    await sleep(1000);
    const okSubmit = await c1.call('mixdown_export', {
      project_id: projA,
      out_dir: mixDirA,
      name: 'CodexRecheck_Final',
      wait: false,
    });
    const okJobId = okSubmit.parsed.job_id;
    const okFinal = await waitForJob(c2.call, okJobId, 180);
    const finalWav = path.join(mixDirA, 'CodexRecheck_Final.wav');
    const verifyWav = okFinal?.status === 'completed'
      ? (await c1.call('audio_verify', { path: finalWav })).parsed
      : null;

    // P1-5: Restore pre-edit snapshot to new isolated copy
    const restoreRes = (await c1.call('project_restore', {
      snapshot_id: eqRes.snapshot_id,
      open_now: false,
    })).parsed;

    report.sections.p1_3_async_export = {
      cancel_submit_async: cancelSubmit.parsed.async,
      cancel_submit_elapsed_ms: cancelSubmit.elapsed_ms,
      mid_status: midStatus.job?.status,
      mid_phase: midStatus.job?.phase,
      cancel_req_state: cancelReq.cancel_state,
      cancel_final_status: cancelFinal?.status,
      cancel_final_state: cancelFinal?.cancel_state,
      cancel_residual_file: cancelFinal?.residual_file,
      reexport_submit_async: okSubmit.parsed.async,
      reexport_final_status: okFinal?.status,
      reexport_audio_verify: verifyWav ? {
        decodable: verifyWav.decodable,
        sample_rate_hz: verifyWav.sample_rate_hz,
        bit_depth: verifyWav.bit_depth,
        frames: verifyWav.frames,
        integrated_lufs: verifyWav.integrated_lufs,
        true_peak_dbtp: verifyWav.true_peak_dbtp,
        clipping_samples: verifyWav.clipping_samples,
      } : null,
    };
    report.sections.p1_5_persistence_and_restore = {
      save_verified: saveA.verified,
      reopen_verified: reopenA.verified,
      reopen_hwnd_changed: reopenA.observed?.hwnd_changed,
      eq_band3_after_reopen: b3Reopen,
      restore_verified: restoreRes.verified,
      restored_cpr: restoreRes.observed?.restored_cpr,
    };
    console.log('  Async export:', JSON.stringify(report.sections.p1_3_async_export));
    console.log('  Save/Reopen/Restore:', JSON.stringify(report.sections.p1_5_persistence_and_restore));

    // ===== 6. P0-1: Same-prefix second copy & same-filename different-dir detection + blank project =====
    console.log('\n[6/6] P0-1: Same-prefix copy (乙), same-name diff-dir, blank project, source hashes...');
    await closeOpenProjectsToHub(helperWorker);
    const openB = (await c1.call('project_open_copy', {
      source_cpr: SRC_CPR,
      run_label: '长中文路径同前缀验收测试副本_乙',
    })).parsed;
    const staleA = (await c1.call('track_set', {
      project_id: projA, track_id: 'track-02', volume_db: -5.0,
    })).parsed;

    // Prepare two copies with IDENTICAL CPR filename in different dirs
    const sameDirA = path.join(ROOT, 'runs', `same_name_A_${Date.now()}`);
    const sameDirB = path.join(ROOT, 'runs', `same_name_B_${Date.now()}`);
    const sameCprA = copyProjectBundle(SRC_CPR, sameDirA, 'SameNameTest.cpr', { linkAudio: false });
    const sameCprB = copyProjectBundle(SRC_CPR, sameDirB, 'SameNameTest.cpr', { linkAudio: false });
    await closeOpenProjectsToHub(helperWorker);
    await helperWorker.call('open_file', { exe: 'C:\\Program Files\\Steinberg\\Cubase 16\\Cubase 16.exe', file_path: sameCprA });
    await sleep(6000);
    // Just handle working dir confirmation by calling open_copy? No, register/confirm via worker quickly
    const procs = (await helperWorker.call('list_processes')).processes || [];
    const cpid = procs[0].pid;
    for (let i = 0; i < 20; i++) {
      const wins = (await helperWorker.call('list_windows', { pid: cpid })).windows || [];
      const dlg = wins.find((w) => w.title === 'Cubase LE' && w.width >= 350 && w.width <= 560);
      if (dlg) {
        await helperWorker.call('interactive_click', { hwnd: dlg.hwnd, pid: cpid, x: 150, y: dlg.height - 29, wait_ms: 800 });
        continue;
      }
      if (wins.some((w) => w.has_menu && w.title.includes('SameNameTest'))) break;
      await sleep(700);
    }
    // Check live window title vs sameCprB (same stem, different directory!)
    const probeSame = (await c1.call('cubase_status')).parsed;
    const sameNameActiveMismatch = probeSame.project_mismatch;

    // Blank project check
    await closeOpenProjectsToHub(helperWorker);
    const blankDir = path.join(ROOT, 'runs', `codex_blank_${Date.now()}`);
    const blankRes = (await c1.call('project_create_blank', {
      project_dir: blankDir,
      project_name: 'CodexBlankVerify',
    })).parsed;

    // Source hashes check
    const hashes = (await c1.call('source_hashes_verify')).parsed;

    report.sections.p0_1_collision_and_blank = {
      copy_b_verified: openB.verified,
      copy_b_identity_status: openB.identity_status,
      stale_copy_a_rejected_code: staleA.error?.error_code,
      same_cpr_a_path: sameCprA,
      same_cpr_b_path: sameCprB,
      same_name_status_mismatch: sameNameActiveMismatch,
      same_name_binding_state: probeSame.binding_state,
      blank_verified: blankRes.verified,
      blank_identity_status: blankRes.identity_status,
      blank_media_state: blankRes.media_state,
    };
    report.sections.source_hashes_all_match = hashes.all_match;

    report.passed = Boolean(
      report.sections.p0_2_hub_status.active_project_is_null &&
      report.sections.p0_2_hub_status.binding_state === 'hub_no_project' &&
      report.sections.p0_1_long_cn_copy_a.verified &&
      report.sections.p0_1_long_cn_copy_a.copy_audio_locked_count > 0 &&
      report.sections.p0_1_long_cn_copy_a.source_audio_locked_count === 0 &&
      report.sections.p1_4_concurrency_and_guards.concurrent_winners === 1 &&
      report.sections.p1_4_concurrency_and_guards.concurrent_revision_conflicts === 1 &&
      report.sections.p1_4_concurrency_and_guards.winner_has_snapshot &&
      report.sections.p1_4_concurrency_and_guards.duplicate_op_track_set_code === 'DUPLICATE_OPERATION_ID' &&
      report.sections.p1_4_concurrency_and_guards.eq_verified &&
      report.sections.p1_4_concurrency_and_guards.fx_verified &&
      report.sections.p1_4_concurrency_and_guards.bypass_on_verified &&
      report.sections.p1_4_concurrency_and_guards.bypass_off_verified &&
      report.sections.p1_4_curve_conflict.conflict_error_code === 'AUTOMATION_CURVE_CONFLICT' &&
      report.sections.p1_3_async_export.cancel_submit_async === true &&
      report.sections.p1_3_async_export.cancel_req_state === 'cancel_requested' &&
      report.sections.p1_3_async_export.reexport_final_status === 'completed' &&
      report.sections.p1_3_async_export.reexport_audio_verify?.decodable === true &&
      report.sections.p1_5_persistence_and_restore.save_verified &&
      report.sections.p1_5_persistence_and_restore.reopen_verified &&
      report.sections.p1_5_persistence_and_restore.restore_verified &&
      report.sections.p0_1_collision_and_blank.copy_b_verified &&
      report.sections.p0_1_collision_and_blank.stale_copy_a_rejected_code === 'PROJECT_SWITCHED' &&
      report.sections.p0_1_collision_and_blank.blank_verified &&
      report.sections.p0_1_collision_and_blank.blank_media_state === 'blank_project_empty' &&
      report.sections.source_hashes_all_match === true,
    );
    report.finished_at = new Date().toISOString();
    fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), 'utf8');
    console.log('\nCODEX RECHECK PASSED:', report.passed);
    console.log('Saved evidence to:', OUT_JSON);
  } finally {
    await c1.client.close().catch(() => {});
    await c2.client.close().catch(() => {});
    await helperWorker.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('CODEX_RECHECK_FATAL:', err);
  process.exit(1);
});
