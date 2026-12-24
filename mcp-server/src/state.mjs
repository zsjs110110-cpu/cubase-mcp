import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, ensureDirs } from './config.mjs';

function utcNow() {
  return new Date().toISOString();
}

function shortId(prefix) {
  return `${prefix}-${crypto.randomBytes(4).toString('hex')}`;
}

function timestampSlug() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function copyOrHardlinkDir(srcDir, dstDir, { linkAudio = false } = {}) {
  fs.mkdirSync(dstDir, { recursive: true });
  if (!linkAudio) {
    fs.cpSync(srcDir, dstDir, { recursive: true, force: true });
    return;
  }
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      copyOrHardlinkDir(srcPath, dstPath, { linkAudio: true });
    } else if (ent.isFile()) {
      try {
        if (fs.existsSync(dstPath)) fs.unlinkSync(dstPath);
        fs.linkSync(srcPath, dstPath);
      } catch {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }
}

export function copyProjectBundle(srcCpr, destDir, newCprName = null, { linkAudio = false } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const dstName = newCprName ? (newCprName.endsWith('.cpr') ? newCprName : `${newCprName}.cpr`) : path.basename(srcCpr);
  const dstCpr = path.join(destDir, dstName);
  fs.copyFileSync(srcCpr, dstCpr);
  const srcRoot = path.dirname(srcCpr);
  for (const sub of ['Audio', 'Images', 'Track Pictures']) {
    const srcSub = path.join(srcRoot, sub);
    if (fs.existsSync(srcSub) && fs.statSync(srcSub).isDirectory()) {
      copyOrHardlinkDir(srcSub, path.join(destDir, sub), { linkAudio });
    }
  }
  return dstCpr;
}

/**
 * Deterministic SHA-256 fingerprint of a volume automation point list.
 * Used to detect manual edits between automation_preview and automation_apply.
 */
export function computeCurveHash(points) {
  const norm = (Array.isArray(points) ? points : [])
    .map((p) => [
      Number(p.time_sec ?? 0).toFixed(4),
      Number(p.value_db ?? -120).toFixed(3),
    ])
    .sort((a, b) => {
      const dt = Number(a[0]) - Number(b[0]);
      if (Math.abs(dt) > 1e-9) return dt;
      return Number(a[1]) - Number(b[1]);
    });
  return crypto.createHash('sha256').update(JSON.stringify(norm), 'utf8').digest('hex').slice(0, 16);
}

export class SessionStore {
  constructor(stateFile = CONFIG.stateFile) {
    ensureDirs();
    this.stateFile = stateFile;
    this.cancelFlags = new Map();
    this.data = this._defaultData();
    this._load();
  }

  _defaultData() {
    return {
      projects: {},
      active_project_id: null,
      last_project_id: null,
      operations: {},
      previews: {},
      snapshots: {},
      jobs: {},
    };
  }

  _load() {
    if (fs.existsSync(this.stateFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (raw && typeof raw === 'object') {
          const merged = { ...this._defaultData(), ...raw };
          if (!merged.last_project_id && merged.active_project_id) {
            merged.last_project_id = merged.active_project_id;
          }
          if (!merged.previews || typeof merged.previews !== 'object') merged.previews = {};
          if (!merged.projects || typeof merged.projects !== 'object') merged.projects = {};
          if (!merged.operations || typeof merged.operations !== 'object') merged.operations = {};
          if (!merged.snapshots || typeof merged.snapshots !== 'object') merged.snapshots = {};
          if (!merged.jobs || typeof merged.jobs !== 'object') merged.jobs = {};
          this.data = merged;
        }
      } catch {
        // leave current data intact if mid-write/corrupted
      }
    }
  }

  reload() {
    this._load();
    return this.data;
  }

  _save() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  registerProject({
    cprPath,
    projectId,
    sourceCpr = null,
    sampleRateHz = null,
    bitDepth = null,
    hwnd = null,
    pid = null,
    tracks = null,
    isBlankProject = false,
    identityVerified = false,
    identityStatus = 'unverified',
    identityEvidence = null,
  }) {
    this.reload();
    const id = projectId || shortId('proj');
    const resolved = path.resolve(cprPath);
    const rec = {
      project_id: id,
      cpr_path: resolved,
      work_dir: path.dirname(resolved),
      source_cpr: sourceCpr ? path.resolve(sourceCpr) : null,
      revision_num: 1,
      revision: 'r1',
      sample_rate_hz: sampleRateHz,
      bit_depth: bitDepth,
      hwnd,
      pid,
      is_blank_project: Boolean(isBlankProject),
      identity_verified: Boolean(identityVerified),
      identity_status: identityStatus,
      identity_evidence: identityEvidence,
      tracks: tracks || {},
      automation_cache: {},
      automation_curve_hashes: {},
      created_at: utcNow(),
      updated_at: utcNow(),
    };
    this.data.projects[id] = rec;
    this.data.active_project_id = id;
    this.data.last_project_id = id;
    this._save();
    return rec;
  }

  getProject(projectId = null) {
    const id = projectId || this.data.active_project_id;
    if (!id) return null;
    return this.data.projects[id] || null;
  }

  getLastProject() {
    const id = this.data.last_project_id || this.data.active_project_id;
    if (!id) return null;
    return this.data.projects[id] || null;
  }

  updateProject(projectId, patch) {
    this.reload();
    const rec = this.data.projects[projectId];
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    Object.assign(rec, patch, { updated_at: utcNow() });
    this._save();
    return rec;
  }

  setActiveProject(projectId) {
    this.reload();
    if (projectId === null) {
      this.data.active_project_id = null;
      this._save();
      return;
    }
    if (!this.data.projects[projectId]) throw new Error(`Unknown project_id: ${projectId}`);
    this.data.active_project_id = projectId;
    this.data.last_project_id = projectId;
    this._save();
  }

  clearActiveProject() {
    this.reload();
    if (this.data.active_project_id) {
      this.data.last_project_id = this.data.active_project_id;
      this.data.active_project_id = null;
      this._save();
    }
  }

  bumpRevision(projectId) {
    this.reload();
    const rec = this.data.projects[projectId];
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    rec.revision_num = (rec.revision_num || 1) + 1;
    rec.revision = `r${rec.revision_num}`;
    rec.updated_at = utcNow();
    this._save();
    return rec.revision;
  }

  checkRevision(projectId, expectedRevision) {
    const rec = this.getProject(projectId);
    if (!rec) return { ok: false, current: null };
    return { ok: rec.revision === expectedRevision, current: rec.revision };
  }

  syncTrackIds(projectId, rawTracks) {
    this.reload();
    const rec = this.data.projects[projectId];
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    const existing = rec.tracks || {};
    const counts = {};
    for (const t of rawTracks) {
      counts[t.name] = (counts[t.name] || 0) + 1;
    }
    const seen = {};
    const out = [];
    const updatedMap = {};
    for (const t of rawTracks) {
      const nm = t.name;
      const dupIdx = seen[nm] || 0;
      seen[nm] = dupIdx + 1;
      const sig = `${nm}#${dupIdx}`;
      let tid = null;
      for (const [k, meta] of Object.entries(existing)) {
        if (meta.sig === sig && !updatedMap[k]) {
          tid = k;
          break;
        }
      }
      if (!tid) {
        tid = `track-${String(t.index).padStart(2, '0')}`;
        if (updatedMap[tid]) tid = shortId(`track-${String(t.index).padStart(2, '0')}`);
      }
      updatedMap[tid] = {
        track_id: tid,
        sig,
        name: nm,
        index: t.index,
        duplicate_index: dupIdx,
        duplicate_count: counts[nm],
        track_type: t.track_type || 'audio',
      };
      out.push({
        ...t,
        track_id: tid,
        duplicate_index: dupIdx,
        duplicate_count: counts[nm],
      });
    }
    rec.tracks = updatedMap;
    rec.updated_at = utcNow();
    this._save();
    return out;
  }

  resolveTrack(projectId, trackIdOrName) {
    const rec = this.getProject(projectId);
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    const tracks = Object.values(rec.tracks || {});
    if (rec.tracks?.[trackIdOrName]) {
      return rec.tracks[trackIdOrName];
    }
    const matches = tracks.filter((t) => t.name === trackIdOrName);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const err = new Error(`AMBIGUOUS_TRACK_NAME: '${trackIdOrName}' matches ${matches.length} tracks; specify track_id from: ${matches.map((m) => m.track_id).join(', ')}`);
      err.code = 'AMBIGUOUS_TRACK_NAME';
      err.matches = matches;
      throw err;
    }
    const err = new Error(`TRACK_NOT_FOUND: '${trackIdOrName}' not found in project ${projectId}`);
    err.code = 'TRACK_NOT_FOUND';
    throw err;
  }

  cacheAutomationPoints(projectId, trackId, points) {
    this.reload();
    const rec = this.data.projects[projectId];
    if (!rec) return null;
    if (!rec.automation_cache) rec.automation_cache = {};
    if (!rec.automation_curve_hashes) rec.automation_curve_hashes = {};
    const hash = computeCurveHash(points);
    rec.automation_cache[trackId] = points;
    rec.automation_curve_hashes[trackId] = hash;
    rec.updated_at = utcNow();
    this._save();
    return hash;
  }

  getCachedAutomationPoints(projectId, trackId) {
    const rec = this.getProject(projectId);
    if (!rec?.automation_cache) return null;
    return rec.automation_cache[trackId] ?? null;
  }

  getCachedAutomationCurveHash(projectId, trackId) {
    const rec = this.getProject(projectId);
    if (!rec?.automation_curve_hashes) return null;
    return rec.automation_curve_hashes[trackId] ?? null;
  }

  savePreview({ projectId, trackId, operationId, revision, baseCurveHash, basePointCount, mode, plan }) {
    this.reload();
    const previewId = shortId('prev');
    const entry = {
      preview_id: previewId,
      project_id: projectId,
      track_id: trackId,
      operation_id: operationId,
      revision,
      base_curve_hash: baseCurveHash,
      base_point_count: basePointCount,
      mode,
      plan_summary: {
        added_count: plan?.added_count,
        modified_count: plan?.modified_count,
        preserved_count: plan?.preserved_count,
      },
      created_at: utcNow(),
    };
    this.data.previews[previewId] = entry;
    this._save();
    return entry;
  }

  getPreview(previewId) {
    if (!previewId) return null;
    return this.data.previews?.[previewId] || null;
  }

  getPreviewByOperationId(operationId) {
    if (!operationId) return null;
    const matches = Object.values(this.data.previews || {}).filter((p) => p.operation_id === operationId);
    if (matches.length === 0) return null;
    matches.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    return matches[0];
  }

  createSnapshot(projectId, label = 'auto', { linkAudio = true } = {}) {
    this.reload();
    const rec = this.getProject(projectId);
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    if (!fs.existsSync(rec.cpr_path)) throw new Error(`CPR not found for snapshot: ${rec.cpr_path}`);
    const snapId = shortId('snap');
    const dir = path.join(CONFIG.runsDir, 'snapshots', `${projectId}_${timestampSlug()}_${label}_${snapId}`);
    const snapCpr = copyProjectBundle(rec.cpr_path, dir, null, { linkAudio });
    const entry = {
      snapshot_id: snapId,
      project_id: projectId,
      label,
      revision: rec.revision,
      snapshot_dir: dir,
      cpr_path: snapCpr,
      audio_linked: Boolean(linkAudio),
      created_at: utcNow(),
    };
    this.data.snapshots[snapId] = entry;
    this._save();
    return entry;
  }

  listSnapshots(projectId = null) {
    const all = Object.values(this.data.snapshots || {});
    const filtered = projectId ? all.filter((s) => s.project_id === projectId) : all;
    return filtered.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  }

  restoreSnapshotToNewCopy(snapshotId, label = 'restored') {
    this.reload();
    const snap = this.data.snapshots?.[snapshotId];
    if (!snap) throw new Error(`Unknown snapshot_id: ${snapshotId}`);
    if (!fs.existsSync(snap.cpr_path)) throw new Error(`Snapshot CPR missing: ${snap.cpr_path}`);
    const dstDir = path.join(CONFIG.runsDir, `${label}_${snap.project_id}_${timestampSlug()}`);
    // Always perform a full independent copy when restoring!
    const dstCpr = copyProjectBundle(snap.cpr_path, dstDir, null, { linkAudio: false });
    return {
      snapshot_id: snapshotId,
      source_project_id: snap.project_id,
      restored_from_revision: snap.revision,
      restored_dir: dstDir,
      restored_cpr: dstCpr,
    };
  }

  getOperation(operationId) {
    if (!operationId) return null;
    return this.data.operations?.[operationId] || null;
  }

  recordOperation(operationId, payload) {
    if (!operationId) return;
    this.reload();
    this.data.operations[operationId] = {
      ...payload,
      operation_id: operationId,
      recorded_at: utcNow(),
    };
    this._save();
  }

  createJob(kind, description, extra = {}) {
    this.reload();
    const jobId = shortId('job');
    this.cancelFlags.set(jobId, false);
    this.data.jobs[jobId] = {
      job_id: jobId,
      kind,
      description,
      status: 'running',
      cancel_requested: false,
      cancel_state: 'none',
      phase: 'queued',
      progress_pct: 0,
      bytes_written: 0,
      message: 'queued',
      residual_file: null,
      ...extra,
      created_at: utcNow(),
      updated_at: utcNow(),
    };
    this._save();
    return jobId;
  }

  updateJob(jobId, patch) {
    this.reload();
    const j = this.data.jobs?.[jobId];
    if (!j) return null;
    Object.assign(j, patch, { updated_at: utcNow() });
    this._save();
    return j;
  }

  getJob(jobId) {
    this.reload();
    return this.data.jobs?.[jobId] || null;
  }

  requestCancel(jobId) {
    this.reload();
    const j = this.data.jobs?.[jobId];
    if (!j) {
      return {
        ok: false,
        status: 'failed',
        error: { error_code: 'JOB_NOT_FOUND', message: `Unknown job_id: ${jobId}` },
      };
    }
    this.cancelFlags.set(jobId, true);
    if (j.status === 'running' || j.status === 'queued' || j.status === 'cancel_requested') {
      j.cancel_requested = true;
      j.cancel_state = 'cancel_requested';
      j.status = 'cancel_requested';
      j.message = 'cancellation requested; waiting for worker to stop Cubase export';
      j.updated_at = utcNow();
      this._save();
    }
    return {
      ok: true,
      cancel_state: j.cancel_state,
      job: j,
    };
  }

  isCancelled(jobId) {
    if (!jobId) return false;
    if (this.cancelFlags.get(jobId)) return true;
    this.reload();
    const j = this.data.jobs?.[jobId];
    return Boolean(j && j.cancel_requested);
  }
}
