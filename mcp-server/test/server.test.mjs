import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isProtectedPath } from '../src/config.mjs';
import {
  checkPoolOcrPathStrict,
  evaluateProjectIdentity,
  extractProjectTitleName,
  parseDialogAddressBar,
  parsePoolExternalFilesCount,
  winPathsEqual,
} from '../src/identity.mjs';
import { withCrossProcessLock } from '../src/lock.mjs';
import { computeCurveHash, SessionStore } from '../src/state.mjs';

test('protected read-only paths guard refuses original song dirs', () => {
  assert.equal(isProtectedPath('G:\\术力口\\星が瞬くこんな夜に_v15_Cubase_LE实验\\Native\\Hoshi_Native.cpr'), true);
  assert.equal(isProtectedPath('G:\\术力口\\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\\混音分轨\\01_主唱含效果.wav'), true);
  assert.equal(isProtectedPath('G:\\work\\cubase-mcp\\runs\\test_copy\\Hoshi.cpr'), false);
});

test('SessionStore disambiguates duplicate track names, separates last_project, and persists cancel/preview', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbmcp-test-'));
  const statePath = path.join(tmp, 'state.json');
  const store = new SessionStore(statePath);
  const cpr = path.join(tmp, 'proj.cpr');
  fs.writeFileSync(cpr, 'v1');
  const rec = store.registerProject({ cprPath: cpr, projectId: 'copy-001' });
  assert.equal(rec.revision, 'r1');
  assert.equal(store.getLastProject().project_id, 'copy-001');

  const synced = store.syncTrackIds('copy-001', [
    { index: 1, name: 'Vocal' },
    { index: 2, name: 'Vocal' },
    { index: 3, name: 'Inst' },
  ]);
  assert.notEqual(synced[0].track_id, synced[1].track_id);
  assert.equal(synced[0].duplicate_count, 2);
  assert.throws(() => store.resolveTrack('copy-001', 'Vocal'), /AMBIGUOUS_TRACK_NAME/);
  assert.equal(store.resolveTrack('copy-001', synced[1].track_id).index, 2);
  assert.equal(store.resolveTrack('copy-001', 'Inst').index, 3);

  store.recordOperation('verse-lift-01', { delta_db: 0.3 });
  assert.equal(store.getOperation('verse-lift-01').delta_db, 0.3);
  assert.equal(store.checkRevision('copy-001', 'r1').ok, true);
  const r2 = store.bumpRevision('copy-001');
  assert.equal(r2, 'r2');
  assert.equal(store.checkRevision('copy-001', 'r1').ok, false);

  // Curve hash changes when a single point is edited manually
  const h1 = computeCurveHash([{ time_sec: 1, value_db: 0 }, { time_sec: 2, value_db: 1.0 }]);
  const h2 = computeCurveHash([{ time_sec: 1, value_db: 0 }, { time_sec: 2, value_db: 1.2 }]);
  assert.notEqual(h1, h2);
  const prev = store.savePreview({
    projectId: 'copy-001',
    trackId: synced[0].track_id,
    operationId: 'op-auto-1',
    revision: 'r2',
    baseCurveHash: h1,
    basePointCount: 2,
    mode: 'relative_db',
    plan: { added_count: 2, modified_count: 1, preserved_count: 1 },
  });
  assert.equal(store.getPreviewByOperationId('op-auto-1').preview_id, prev.preview_id);

  // Active vs last project separation across instances
  store.clearActiveProject();
  const store2 = new SessionStore(statePath);
  assert.equal(store2.getProject(), null);
  assert.equal(store2.getLastProject().project_id, 'copy-001');

  // Job cancel persistence visible from a second SessionStore instance
  const jid = store.createJob('mixdown_export', 'test export');
  const cancelRes = store2.requestCancel(jid);
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.cancel_state, 'cancel_requested');
  assert.equal(store.isCancelled(jid), true);
});

test('P0-2 extractProjectTitleName forbids substring prefix collisions', () => {
  assert.equal(extractProjectTitleName('Cubase LE 工程 - codex_review_20261224122323'), 'codex_review_20261224122323');
  assert.equal(extractProjectTitleName('Cubase LE 工程 - 长中文路径_副本甲*'), '长中文路径_副本甲');
  assert.equal(extractProjectTitleName('Cubase LE Project - SongA'), 'SongA');
  assert.equal(extractProjectTitleName('Cubase LE Hub'), null);
  assert.equal(extractProjectTitleName('Cubase LE 工程 - SongA_copy') === 'SongA', false);
  assert.equal(parseDialogAddressBar(['地址: G:\\work\\cubase-mcp\\runs\\长中文路径_副本甲', 'other']), 'G:\\work\\cubase-mcp\\runs\\长中文路径_副本甲');
  assert.equal(parseDialogAddressBar(['Address: G:\\work\\runs\\dir_b']), 'G:\\work\\runs\\dir_b');
});

test('P0-1 evaluateProjectIdentity covers all review edge cases strictly', () => {
  const dirA = 'G:\\work\\cubase-mcp\\runs\\长中文路径同前缀验收测试副本_甲_20261224';
  const cprA = `${dirA}\\长中文路径同前缀验收测试副本_甲_20261224.cpr`;

  // 1. Normal copy with truncated Pool OCR resolved by native full path + kernel locks + DAWproject clips
  const okTruncated = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    nativeActiveCprPath: cprA,
    nativeActiveWorkDir: dirA,
    poolOcrOk: true,
    poolOcrTopText: 'G:\\work\\...\\长中文路径...20261224',
    poolOcrBotText: '外部文件: 0',
    copyAudioFilesCount: 6,
    copyAudioLockedCount: 6,
    sourceAudioLockedCount: 0,
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(okTruncated.verified, true);
  assert.equal(okTruncated.identity_status, 'verified');
  assert.equal(okTruncated.pool_path_truncated, true);
  assert.equal(okTruncated.pool_path_matches_copy, false);

  // 1b. Exact real-world OCR artifact for Cubase Pool ellipsis ("“ ．")
  const realOcrTrunc = 'G:\\work\\cubase-mcp\\runs\\ 长 中 文 路 径 同 前 缀 验 “ ． 2026122412 27';
  const okRealOcr = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    nativeActiveCprPath: cprA,
    nativeActiveWorkDir: dirA,
    poolOcrOk: true,
    poolOcrTopText: realOcrTrunc,
    poolOcrBotText: '音 频 文 件 ： 6 使 用 状 况 ： 6 规 頻 文 件 ： 0 全 体 大 小 ： 349 ℃ 3 MB 外 部 文 件 ： 0',
    copyAudioFilesCount: 7,
    copyAudioLockedCount: 7,
    sourceAudioLockedCount: 0,
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(okRealOcr.pool_path_truncated, true);
  assert.equal(okRealOcr.verified, true);
  assert.equal(okRealOcr.identity_status, 'verified');
  const missNativeRealOcr = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    poolOcrOk: true,
    poolOcrTopText: realOcrTrunc,
    poolOcrBotText: '外 部 文 件 ： 0',
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(missNativeRealOcr.verified, false);
  assert.equal(missNativeRealOcr.identity_status, 'path_truncated');

  // 2. Truncated Pool OCR WITHOUT full native path -> path_truncated (MUST reject!)
  const truncNoNative = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    poolOcrOk: true,
    poolOcrTopText: 'codex_revi...20261224122323',
    poolOcrBotText: '外部文件: 0',
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(truncNoNative.verified, false);
  assert.equal(truncNoNative.identity_status, 'path_truncated');

  // 3. Two same-prefix copies must NOT collide in checkPoolOcrPathStrict!
  const pfx1 = 'G:\\work\\runs\\sameprefix_20261224';
  const pfx2 = 'G:\\work\\runs\\sameprefix_20261224_b';
  assert.equal(checkPoolOcrPathStrict(pfx2, pfx1).matches, false);
  assert.equal(winPathsEqual(pfx1, pfx2), false);

  // 4. Same CPR filename in TWO different directories -> evidence_conflict!
  const sameNameConflict = evaluateProjectIdentity({
    expectedCprPath: 'G:\\work\\runs\\dir_A\\SameName.cpr',
    expectedWorkDir: 'G:\\work\\runs\\dir_A',
    windowTitle: 'Cubase LE 工程 - SameName',
    nativeActiveCprPath: 'G:\\work\\runs\\dir_B\\SameName.cpr',
    nativeActiveWorkDir: 'G:\\work\\runs\\dir_B',
    poolOcrOk: true,
    poolOcrTopText: 'G:\\work\\runs\\dir_B',
    poolOcrBotText: '外部文件: 0',
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(sameNameConflict.verified, false);
  assert.equal(sameNameConflict.identity_status, 'evidence_conflict');

  // 5. OCR failed -> ocr_failed (DAWproject must NOT silently override!)
  const ocrFail = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    nativeActiveCprPath: cprA,
    nativeActiveWorkDir: dirA,
    poolOcrOk: false,
    poolOcrError: 'POOL_WINDOW_NOT_OPENED',
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 0,
  });
  assert.equal(ocrFail.verified, false);
  assert.equal(ocrFail.identity_status, 'ocr_failed');

  // 6. External references present (Pool > 0 OR source audio locked) -> external_references_present
  assert.equal(parsePoolExternalFilesCount('外部文件: 3').count, 3);
  const extRef = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    nativeActiveCprPath: cprA,
    nativeActiveWorkDir: dirA,
    poolOcrOk: true,
    poolOcrTopText: dirA,
    poolOcrBotText: '外部文件: 2',
    copyAudioFilesCount: 6,
    copyAudioLockedCount: 4,
    sourceAudioLockedCount: 2,
    dawprojectAvailable: true,
    dawprojectClipCount: 6,
    dawprojectExternalCount: 2,
  });
  assert.equal(extRef.verified, false);
  assert.equal(extRef.identity_status, 'external_references_present');

  // 7. Non-blank project with zero clips & zero locked audio -> empty_clips (never `[].every`!)
  const emptyNonBlank = evaluateProjectIdentity({
    expectedCprPath: cprA,
    expectedWorkDir: dirA,
    windowTitle: 'Cubase LE 工程 - 长中文路径同前缀验收测试副本_甲_20261224',
    isBlankProject: false,
    nativeActiveCprPath: cprA,
    nativeActiveWorkDir: dirA,
    poolOcrOk: true,
    poolOcrTopText: dirA,
    poolOcrBotText: '外部文件: 0',
    copyAudioFilesCount: 0,
    copyAudioLockedCount: 0,
    sourceAudioLockedCount: 0,
    dawprojectAvailable: true,
    dawprojectClipCount: 0,
    dawprojectExternalCount: 0,
  });
  assert.equal(emptyNonBlank.verified, false);
  assert.equal(emptyNonBlank.identity_status, 'empty_clips');

  // 8. Blank project with zero clips IS valid via dedicated blank-project path
  const blankOk = evaluateProjectIdentity({
    expectedCprPath: 'G:\\work\\runs\\blank_1\\BlankTest.cpr',
    expectedWorkDir: 'G:\\work\\runs\\blank_1',
    windowTitle: 'Cubase LE 工程 - BlankTest',
    isBlankProject: true,
    nativeActiveCprPath: 'G:\\work\\runs\\blank_1\\BlankTest.cpr',
    nativeActiveWorkDir: 'G:\\work\\runs\\blank_1',
    poolOcrOk: true,
    poolOcrTopText: 'G:\\work\\runs\\blank_1',
    poolOcrBotText: '外部文件: 0',
    dawprojectAvailable: true,
    dawprojectClipCount: 0,
    dawprojectExternalCount: 0,
  });
  assert.equal(blankOk.verified, true);
  assert.equal(blankOk.identity_status, 'verified');
  assert.equal(blankOk.media_state, 'blank_project_empty');

  // 8b. Exact real-world blank project Pool OCR with dropped underscore & trailing "媒 体 \"
  assert.equal(
    checkPoolOcrPathStrict(
      'G:\\work\\cubase-mcp\\runs\\codex blank_1798116326168 媒 体 \\',
      'G:\\work\\cubase-mcp\\runs\\codex_blank_1798116326168',
    ).matches,
    true,
  );
  // Still refuses suffix collision even with optional underscore!
  assert.equal(
    checkPoolOcrPathStrict(
      'G:\\work\\cubase-mcp\\runs\\codex blank_1798116326168_other',
      'G:\\work\\cubase-mcp\\runs\\codex_blank_1798116326168',
    ).matches,
    false,
  );
});

test('P1-4 cross-process lock serializes two independent Node child processes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbmcp-lock-'));
  const lockFile = path.join(tmp, 'test.lock');
  const logFile = path.join(tmp, 'events.jsonl');

  const workerCode = `
    import fs from 'node:fs';
    import { withCrossProcessLock } from ${JSON.stringify(new URL('../src/lock.mjs', import.meta.url).href)};
    const id = process.argv[1];
    await withCrossProcessLock(${JSON.stringify(lockFile)}, async () => {
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ id, ev: 'enter', ts: Date.now() }) + '\\n');
      await new Promise((r) => setTimeout(r, 180));
      fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ id, ev: 'exit', ts: Date.now() }) + '\\n');
    });
  `;
  const runChild = (id) => new Promise((resolve, reject) => {
    const ch = spawn(process.execPath, ['--input-type=module', '-e', workerCode, id], { stdio: 'inherit' });
    ch.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child ${id} exit ${code}`))));
  });

  await Promise.all([runChild('A'), runChild('B')]);
  const events = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.length, 4);
  // First holder must exit BEFORE second holder enters!
  assert.equal(events[0].ev, 'enter');
  assert.equal(events[1].ev, 'exit');
  assert.equal(events[0].id, events[1].id);
  assert.equal(events[2].ev, 'enter');
  assert.equal(events[3].ev, 'exit');
  assert.equal(events[2].id, events[3].id);
  assert.notEqual(events[0].id, events[2].id);

  // Verify direct call also works & leaves no stale lock
  const val = await withCrossProcessLock(lockFile, async () => 42);
  assert.equal(val, 42);
  assert.equal(fs.existsSync(lockFile), false);
});
