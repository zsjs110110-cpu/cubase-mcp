import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isProtectedPath } from '../src/config.mjs';
import { SessionStore } from '../src/state.mjs';

test('protected read-only paths guard refuses original song dirs', () => {
  assert.equal(isProtectedPath('G:\\术力口\\星が瞬くこんな夜に_v15_Cubase_LE实验\\Native\\Hoshi_Native.cpr'), true);
  assert.equal(isProtectedPath('G:\\术力口\\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\\混音分轨\\01_主唱含效果.wav'), true);
  assert.equal(isProtectedPath('G:\\work\\cubase-mcp\\runs\\test_copy\\Hoshi.cpr'), false);
});

test('SessionStore disambiguates duplicate track names and enforces revision/idempotency', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbmcp-test-'));
  const store = new SessionStore(path.join(tmp, 'state.json'));
  const cpr = path.join(tmp, 'proj.cpr');
  fs.writeFileSync(cpr, 'v1');
  const rec = store.registerProject({ cprPath: cpr, projectId: 'copy-001' });
  assert.equal(rec.revision, 'r1');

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
});
