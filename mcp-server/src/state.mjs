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

export function copyProjectBundle(srcCpr, destDir, newCprName = null) {
  fs.mkdirSync(destDir, { recursive: true });
  const dstName = newCprName ? (newCprName.endsWith('.cpr') ? newCprName : `${newCprName}.cpr`) : path.basename(srcCpr);
  const dstCpr = path.join(destDir, dstName);
  fs.copyFileSync(srcCpr, dstCpr);
  const srcRoot = path.dirname(srcCpr);
  for (const sub of ['Audio', 'Images', 'Track Pictures']) {
    const srcSub = path.join(srcRoot, sub);
    if (fs.existsSync(srcSub) && fs.statSync(srcSub).isDirectory()) {
      fs.cpSync(srcSub, path.join(destDir, sub), { recursive: true, force: true });
    }
  }
  return dstCpr;
}

export class SessionStore {
  constructor(stateFile = CONFIG.stateFile) {
    ensureDirs();
    this.stateFile = stateFile;
    this.cancelFlags = new Map();
    this.data = {
      projects: {},
      active_project_id: null,
      operations: {},
      snapshots: {},
      jobs: {},
    };
    this._load();
  }

  _load() {
    if (fs.existsSync(this.stateFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        if (raw && typeof raw === 'object') {
          this.data = { ...this.data, ...raw };
        }
      } catch {
        // start fresh if corrupted
      }
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  registerProject({ cprPath, projectId, sourceCpr = null, sampleRateHz = null, bitDepth = null, hwnd = null, pid = null, tracks = null }) {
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
      tracks: tracks || {},
      automation_cache: {},
      created_at: utcNow(),
      updated_at: utcNow(),
    };
    this.data.projects[id] = rec;
    this.data.active_project_id = id;
    this._save();
    return rec;
  }

  getProject(projectId = null) {
    const id = projectId || this.data.active_project_id;
    if (!id) return null;
    return this.data.projects[id] || null;
  }

  updateProject(projectId, patch) {
    const rec = this.data.projects[projectId];
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    Object.assign(rec, patch, { updated_at: utcNow() });
    this._save();
    return rec;
  }

  setActiveProject(projectId) {
    if (!this.data.projects[projectId]) throw new Error(`Unknown project_id: ${projectId}`);
    this.data.active_project_id = projectId;
    this._save();
  }

  bumpRevision(projectId) {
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
    const rec = this.data.projects[projectId];
    if (!rec) return;
    if (!rec.automation_cache) rec.automation_cache = {};
    rec.automation_cache[trackId] = points;
    rec.updated_at = utcNow();
    this._save();
  }

  getCachedAutomationPoints(projectId, trackId) {
    const rec = this.data.projects[projectId];
    if (!rec?.automation_cache) return null;
    return rec.automation_cache[trackId] || null;
  }

  createSnapshot(projectId, label = 'auto') {
    const rec = this.getProject(projectId);
    if (!rec) throw new Error(`Unknown project_id: ${projectId}`);
    if (!fs.existsSync(rec.cpr_path)) throw new Error(`CPR not found for snapshot: ${rec.cpr_path}`);
    const snapId = shortId('snap');
    const dir = path.join(CONFIG.runsDir, 'snapshots', `${projectId}_${timestampSlug()}_${label}_${snapId}`);
    const snapCpr = copyProjectBundle(rec.cpr_path, dir);
    const entry = {
      snapshot_id: snapId,
      project_id: projectId,
      label,
      revision: rec.revision,
      snapshot_dir: dir,
      cpr_path: snapCpr,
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
    const snap = this.data.snapshots?.[snapshotId];
    if (!snap) throw new Error(`Unknown snapshot_id: ${snapshotId}`);
    if (!fs.existsSync(snap.cpr_path)) throw new Error(`Snapshot CPR missing: ${snap.cpr_path}`);
    const dstDir = path.join(CONFIG.runsDir, `${label}_${snap.project_id}_${timestampSlug()}`);
    const dstCpr = copyProjectBundle(snap.cpr_path, dstDir);
    return {
      snapshot_id: snapshotId,
      source_project_id: snap.project_id,
      restored_from_revision: snap.revision,
      restored_dir: dstDir,
      restored_cpr: dstCpr,
    };
  }

  getOperation(operationId) {
    return this.data.operations?.[operationId] || null;
  }

  recordOperation(operationId, payload) {
    this.data.operations[operationId] = {
      ...payload,
      operation_id: operationId,
      recorded_at: utcNow(),
    };
    this._save();
  }

  createJob(kind, description) {
    const jobId = shortId('job');
    this.cancelFlags.set(jobId, false);
    this.data.jobs[jobId] = {
      job_id: jobId,
      kind,
      description,
      status: 'running',
      progress_pct: 0,
      message: 'started',
      created_at: utcNow(),
      updated_at: utcNow(),
    };
    this._save();
    return jobId;
  }

  updateJob(jobId, patch) {
    const j = this.data.jobs?.[jobId];
    if (!j) return;
    Object.assign(j, patch, { updated_at: utcNow() });
    this._save();
  }

  getJob(jobId) {
    return this.data.jobs?.[jobId] || null;
  }

  requestCancel(jobId) {
    const j = this.data.jobs?.[jobId];
    if (!j) return { ok: false, error: `Unknown job_id: ${jobId}` };
    this.cancelFlags.set(jobId, true);
    if (j.status === 'running') {
      j.status = 'cancel_requested';
      j.updated_at = utcNow();
      this._save();
    }
    return { ok: true, job: j };
  }

  isCancelled(jobId) {
    if (!jobId) return false;
    return Boolean(this.cancelFlags.get(jobId));
  }
}
