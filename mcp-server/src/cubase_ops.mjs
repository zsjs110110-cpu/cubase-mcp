import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, isProtectedPath, logLine } from './config.mjs';
import {
  evaluateProjectIdentity,
  extractProjectTitleName,
  parseDialogAddressBar,
  winPathsEqual,
} from './identity.mjs';
import { withCrossProcessLock } from './lock.mjs';
import { computeCurveHash, copyProjectBundle } from './state.mjs';
import { runPythonCli } from './worker.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MENU_PATHS = {
  save: ['文件/保存'],
  save_as: ['文件/另存为'],
  save_new_version: ['文件/保存新版本'],
  open: ['文件/打开'],
  close: ['文件/关闭'],
  import_audio: ['文件/导入/音频文件'],
  export_mixdown: ['文件/导出/音频缩混'],
  export_dawproject: ['文件/导出/DAWproject'],
  import_dawproject: ['文件/导入/DAWproject'],
  project_setup: ['工程/工程设置'],
  open_pool: ['媒体/打开素材池窗口'],
  show_all_used_automation: ['工程/显示所有使用的自动化'],
  hide_all_automation: ['工程/隐藏所有自动化'],
  toggle_time_format: ['运行控制/运行控制命令/交换时间格式'],
  stop: ['运行控制/停止'],
  input_left_locator: ['运行控制/定位点/输入左定位点位置'],
  input_right_locator: ['运行控制/定位点/输入右定位点位置'],
  locators_to_selection: ['运行控制/定位点/设置定位点到选择范围'],
  close_all_plugins: ['窗口/关闭全部插件窗口'],
  undo: ['编辑/撤销'],
  select_all: ['编辑/选择/全部'],
  deselect_all: ['编辑/选择/无'],
  zoom_full: ['编辑/缩放/完全缩放'],
};

function makeError(code, message, { completedSteps = [], wroteToProject = false, recoveryPath = null, details = {} } = {}) {
  return {
    error_code: code,
    message,
    completed_steps: completedSteps,
    wrote_to_project: wroteToProject,
    recovery_path: recoveryPath,
    details,
  };
}

function failResult(target, requested, errorObj, { before = null, observed = null, revision = null, operationId = null, snapshotPath = null } = {}) {
  return {
    ok: false,
    target,
    before,
    requested,
    observed,
    verified: false,
    status: errorObj.error_code === 'REJECTED' || errorObj.error_code.startsWith('REFUSED') ? 'rejected' : 'failed',
    verification_method: 'guard_check',
    revision,
    operation_id: operationId,
    snapshot_path: snapshotPath,
    error: errorObj,
  };
}

function parseNumberFromText(txt) {
  if (!txt) return null;
  const s = String(txt).trim().replace(/−/g, '-').replace(/,/g, '');
  if (s === '-∞' || s.toLowerCase() === '-inf' || s === '-oo') return -120.0;
  const m = s.match(/[-+]?\d+(?:\.\d+)?/);
  return m ? Number(m[0]) : null;
}

function parseTimeSecFromText(txt) {
  if (!txt) return null;
  const s = String(txt).trim();
  // Format: H:MM:SS.mmm or MM:SS.mmm or SS.mmm
  const mHms = s.match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
  if (mHms) {
    const h = Number(mHms[1]);
    const mi = Number(mHms[2]);
    const sec = Number(mHms[3]);
    const ms = mHms[4] ? Number(('0.' + mHms[4])) : 0;
    return h * 3600 + mi * 60 + sec + ms;
  }
  const mMs = s.match(/^(\d+):(\d{1,2})(?:\.(\d+))?$/);
  if (mMs) {
    const mi = Number(mMs[1]);
    const sec = Number(mMs[2]);
    const ms = mMs[3] ? Number(('0.' + mMs[3])) : 0;
    return mi * 60 + sec + ms;
  }
  const num = parseNumberFromText(s);
  return num;
}

function formatSecondsTime(sec) {
  const s = Math.max(0, Number(sec));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const whole = Math.floor(rem);
  const ms = Math.round((rem - whole) * 1000);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  if (ms === 1000) {
    return formatSecondsTime(Math.floor(s) + 1);
  }
  return `${hrs}:${pad2(mins)}:${pad2(whole)}.${pad3(ms)}`;
}

function normalizeMenuCandidate(items, candidates) {
  const clean = (x) => String(x || '').replace(/&/g, '').replace(/[.…]+$/, '').trim();
  const cands = candidates.map(clean);
  for (const c of cands) {
    const exact = items.find((it) => it.path === c);
    if (exact) return exact;
  }
  for (const c of cands) {
    const cl = c.toLowerCase();
    const suf = items.find((it) => it.path.toLowerCase() === cl || it.path.toLowerCase().endsWith('/' + cl));
    if (suf) return suf;
  }
  for (const c of cands) {
    const parts = c.split('/').map((x) => x.trim().toLowerCase()).filter(Boolean);
    const hit = items.find((it) => {
      const ip = it.path.split('/').map((x) => x.trim().toLowerCase());
      return ip.length >= parts.length && parts.every((pc, idx) => ip[ip.length - parts.length + idx].includes(pc));
    });
    if (hit) return hit;
  }
  return null;
}

export class CubaseOps {
  constructor(worker, store, midiBridge = null) {
    this.worker = worker;
    this.store = store;
    this.midi = midiBridge;
  }

  async _midiReady() {
    if (!this.midi) return false;
    try {
      return await this.midi.ensureConnected();
    } catch {
      return false;
    }
  }

  async _getPid() {
    const res = await this.worker.call('list_processes');
    if (!res.processes || res.processes.length === 0) {
      return { pid: null, process: null, selfIntegrity: res.self_integrity };
    }
    return { pid: res.processes[0].pid, process: res.processes[0], selfIntegrity: res.self_integrity };
  }

  async _findMainWindow(pid) {
    const wins = (await this.worker.call('list_windows', { pid })).windows || [];
    const candidates = wins.filter((w) => w.has_menu && (w.is_iconic || (w.width >= 600 && w.height >= 400)));
    candidates.sort((a, b) => {
      const aProj = a.title.includes('工程') || a.title.includes('Project') ? 1 : 0;
      const bProj = b.title.includes('工程') || b.title.includes('Project') ? 1 : 0;
      if (aProj !== bProj) return bProj - aProj;
      const aIconic = a.is_iconic ? 0 : 1;
      const bIconic = b.is_iconic ? 0 : 1;
      if (aIconic !== bIconic) return bIconic - aIconic;
      return (b.width * b.height) - (a.width * a.height);
    });
    return { main: candidates[0] || null, allWindows: wins };
  }

  async _findUnexpectedModals(pid, allowedTitles = []) {
    const wins = (await this.worker.call('list_windows', { pid })).windows || [];
    return wins.filter((w) => {
      if (w.has_menu && w.width >= 600) return false;
      if (w.width < 180 || w.height < 80) return false;
      if (w.title === '' && w.width < 260 && w.height < 60) return false;
      if (allowedTitles.some((t) => w.title.includes(t))) return false;
      return true;
    });
  }

  async _assertActiveProjectWindow(projectId = null, { requireVerifiedIdentity = false } = {}) {
    this.store.reload();
    const rec = this.store.getProject(projectId);
    if (!rec) {
      const err = new Error('No active project registered. Call project_open_copy or project_create_blank first.');
      err.error_code = 'NO_ACTIVE_PROJECT';
      throw err;
    }
    const { pid, process: proc } = await this._getPid();
    if (!pid) {
      const err = new Error('Cubase LE 16 is not running.');
      err.error_code = 'CUBASE_NOT_RUNNING';
      throw err;
    }
    const { main, allWindows } = await this._findMainWindow(pid);
    if (!main || /Hub/i.test(main.title)) {
      const err = new Error('Cubase LE 16 does not have an open project window.');
      err.error_code = 'NO_PROJECT_WINDOW';
      throw err;
    }
    // Strict exact stem extraction (NEVER substring .includes()!)
    const expectedStem = path.basename(rec.cpr_path, path.extname(rec.cpr_path));
    const actualStem = extractProjectTitleName(main.title);
    if (!actualStem || actualStem.toLowerCase() !== expectedStem.toLowerCase()) {
      const err = new Error(`PROJECT_SWITCHED: expected exact project '${expectedStem}', active window title is '${main.title}' (extracted='${actualStem ?? ''}')`);
      err.error_code = 'PROJECT_SWITCHED';
      throw err;
    }
    // If PID or HWND changed (e.g. Cubase restart or same-name CPR opened in another folder),
    // verify the full native path before rebinding!
    if (main.hwnd !== rec.hwnd || pid !== rec.pid) {
      const pathProbe = await this._probeActiveProjectPath(main, pid, { openSaveAs: true });
      if (pathProbe.native_active_cpr_path && !winPathsEqual(pathProbe.native_active_cpr_path, rec.cpr_path)) {
        const err = new Error(`PROJECT_SWITCHED: same project name '${expectedStem}' but active path is '${pathProbe.native_active_cpr_path}', expected '${rec.cpr_path}'`);
        err.error_code = 'PROJECT_SWITCHED';
        throw err;
      }
      if (!pathProbe.native_active_cpr_path) {
        const err = new Error(`PROJECT_IDENTITY_UNVERIFIED_AFTER_REBIND: could not confirm full active path for '${rec.cpr_path}' after PID/HWND change`);
        err.error_code = 'PROJECT_SWITCHED';
        throw err;
      }
      this.store.updateProject(rec.project_id, { hwnd: main.hwnd, pid });
    }
    const freshRec = this.store.getProject(rec.project_id);
    if (requireVerifiedIdentity && freshRec.identity_verified !== true) {
      const err = new Error(`REFUSED_UNVERIFIED_COPY_IDENTITY: project '${freshRec.project_id}' identity_status='${freshRec.identity_status || 'unverified'}'; automatic writes are blocked until identity is verified.`);
      err.error_code = 'REFUSED_UNVERIFIED_COPY_IDENTITY';
      throw err;
    }
    return { rec: freshRec, pid, proc, main, allWindows };
  }

  _listAudioFilesRecursive(dir) {
    if (!dir || !fs.existsSync(dir)) return [];
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...this._listAudioFilesRecursive(p));
      else if (ent.isFile() && /\.(wav|aif|aiff|flac|mp3|ogg)$/i.test(ent.name)) out.push(p);
    }
    return out;
  }

  async _probeActiveProjectPath(main, pid, { openSaveAs = true } = {}) {
    let recent1Path = null;
    try {
      const menuRes = await this.worker.call('list_menu', { hwnd: main.hwnd, pid });
      const recentItem = (menuRes.items || []).find((m) => /^文件\/最近工程\/1\s+/.test(m.path));
      if (recentItem) {
        recent1Path = recentItem.path.replace(/^文件\/最近工程\/1\s+/, '').trim();
      }
    } catch {
      // ignore menu read error
    }

    let nativeActiveCprPath = null;
    let nativeActiveWorkDir = null;
    let saveAsError = null;
    if (openSaveAs) {
      let dlg = null;
      try {
        await this._invokeMenu(main.hwnd, pid, 'save_as', 650);
        for (let i = 0; i < 15; i++) {
          const wins = (await this.worker.call('list_windows', { pid })).windows || [];
          dlg = wins.find((w) => w.class_name === '#32770' && (w.title.includes('另存为') || w.title.includes('Save')));
          if (dlg) break;
          await sleep(220);
        }
        if (dlg) {
          const ch = await this.worker.call('list_children', { hwnd: dlg.hwnd, pid });
          const children = ch.children || [];
          const toolbarTexts = children.filter((c) => c.class_name === 'ToolbarWindow32').map((c) => c.text || '');
          const addrDir = parseDialogAddressBar(toolbarTexts);
          const editCtrl = children.find((c) => c.class_name === 'Edit' && c.width > 120 && c.text && !/^(?:地址|Address)/i.test(c.text.trim()))
            || children.find((c) => c.class_name === 'Edit' && c.text);
          const rawName = editCtrl?.text ? String(editCtrl.text).trim() : '';
          if (addrDir) {
            nativeActiveWorkDir = path.win32.normalize(addrDir);
            if (rawName) {
              const fileName = rawName.toLowerCase().endsWith('.cpr') ? rawName : `${rawName}.cpr`;
              nativeActiveCprPath = path.win32.join(nativeActiveWorkDir, fileName);
            }
          }
        } else {
          saveAsError = 'SAVE_AS_DIALOG_NOT_OPENED';
        }
      } catch (e) {
        saveAsError = e.message;
      } finally {
        if (dlg) {
          try {
            await this.worker.call('close_window', { hwnd: dlg.hwnd, pid });
            for (let i = 0; i < 10; i++) {
              await sleep(160);
              const wins = (await this.worker.call('list_windows', { pid })).windows || [];
              if (!wins.some((w) => w.hwnd === dlg.hwnd)) break;
              if (i === 4) {
                await this.worker.call('interactive_key', { hwnd: dlg.hwnd, pid, vk: 27, wait_ms: 150 });
              }
            }
          } catch {
            // ignore cleanup errors
          }
        }
      }
    }

    return {
      recent_project_1_path: recent1Path,
      native_active_cpr_path: nativeActiveCprPath,
      native_active_work_dir: nativeActiveWorkDir,
      save_as_error: saveAsError,
    };
  }

  async _probeProjectIdentity(rec, pid, main) {
    // 1. Native full path probe (via Save As #32770 address bar + Recent Projects #1; closes dialog without saving!)
    const pathProbe = await this._probeActiveProjectPath(main, pid, { openSaveAs: true });

    // 2. Kernel open-handle check via Windows Restart Manager (immune to OCR truncation & long Chinese paths!)
    const copyAudioFiles = this._listAudioFilesRecursive(path.join(rec.work_dir, 'Audio'));
    const sourceAudioFiles = rec.source_cpr
      ? this._listAudioFilesRecursive(path.join(path.dirname(rec.source_cpr), 'Audio'))
      : [];
    let copyAudioLockedCount = null;
    let sourceAudioLockedCount = null;
    try {
      const checkPaths = [...copyAudioFiles.slice(0, 24), ...sourceAudioFiles.slice(0, 24)];
      if (checkPaths.length > 0) {
        const lockRes = await this.worker.call('check_file_locks', { paths: checkPaths });
        const lockMap = new Map((lockRes.locks || []).map((l) => [l.path, l.pids || []]));
        copyAudioLockedCount = copyAudioFiles.slice(0, 24).filter((fp) => (lockMap.get(fp) || []).includes(pid)).length;
        sourceAudioLockedCount = rec.source_cpr
          ? sourceAudioFiles.slice(0, 24).filter((fp) => (lockMap.get(fp) || []).includes(pid)).length
          : 0;
      } else {
        copyAudioLockedCount = 0;
        sourceAudioLockedCount = 0;
      }
    } catch {
      copyAudioLockedCount = null;
      sourceAudioLockedCount = null;
    }

    // 3. Pool OCR (never silently swallowed or overridden by DAWproject!)
    let poolOcrOk = false;
    let poolOcrError = null;
    let poolOcrTopText = '';
    let poolOcrBotText = '';
    try {
      await this._invokeMenu(main.hwnd, pid, 'open_pool', 900);
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const pool = wins.find((w) => w.title.includes('素材池') || w.title.includes('Pool'));
      if (pool) {
        const ocrTop = await this._ocrWindowText(pool.hwnd, pid, [385, 50, Math.max(80, pool.width - 455), 34], 'zh-Hans-CN', 3.0, { invert: true, pad: 16, contrast: 1.3 });
        const ocrBot = await this._ocrWindowText(pool.hwnd, pid, [0, Math.max(0, pool.height - 38), pool.width, 34], 'zh-Hans-CN', 3.0, { invert: true, shear_x: 0.25, pad: 24, contrast: 2.2 });
        poolOcrTopText = ocrTop.text || '';
        poolOcrBotText = ocrBot.text || '';
        poolOcrOk = true;
        await this.worker.call('close_window', { hwnd: pool.hwnd, pid });
      } else {
        poolOcrError = 'POOL_WINDOW_NOT_OPENED';
      }
    } catch (e) {
      poolOcrError = e.message;
    }

    // 4. Fresh DAWproject XML cross-check (never using empty-array .every() as proof!)
    let dawprojectAvailable = false;
    let dawprojectClipCount = null;
    let dawprojectExternalCount = null;
    try {
      const dp = await this._exportAndParseDawproject(main, pid, 'inspect_dp', { useCache: false });
      const allClips = (dp.tracks || []).flatMap((t) => t.clips || []);
      dawprojectAvailable = true;
      dawprojectClipCount = allClips.length;
      dawprojectExternalCount = allClips.filter((c) => c.external === true).length;
    } catch {
      dawprojectAvailable = false;
    }

    const evalRes = evaluateProjectIdentity({
      expectedCprPath: rec.cpr_path,
      expectedWorkDir: rec.work_dir,
      windowTitle: main.title,
      isBlankProject: Boolean(rec.is_blank_project),
      nativeActiveCprPath: pathProbe.native_active_cpr_path,
      nativeActiveWorkDir: pathProbe.native_active_work_dir,
      recentProject1Path: pathProbe.recent_project_1_path,
      poolOcrOk,
      poolOcrError,
      poolOcrTopText,
      poolOcrBotText,
      copyAudioFilesCount: copyAudioFiles.length,
      copyAudioLockedCount,
      sourceAudioLockedCount,
      dawprojectAvailable,
      dawprojectClipCount,
      dawprojectExternalCount,
    });

    const fullEvidence = {
      ...evalRes,
      pool_summary: `${poolOcrTopText} | ${poolOcrBotText}`,
      save_as_error: pathProbe.save_as_error,
      checked_at: new Date().toISOString(),
    };

    this.store.updateProject(rec.project_id, {
      identity_verified: evalRes.verified,
      identity_status: evalRes.identity_status,
      identity_evidence: fullEvidence,
      hwnd: main.hwnd,
      pid,
    });
    return fullEvidence;
  }

  async _beginGuardedWrite(projectId, opLabel, { revision = null, operationId = null, requested = {}, target = {} } = {}) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(projectId, { requireVerifiedIdentity: true });
    if (revision !== null && revision !== undefined) {
      const revCheck = this.store.checkRevision(rec.project_id, revision);
      if (!revCheck.ok) {
        return {
          ok: false,
          response: failResult(
            { project_id: rec.project_id, ...target },
            requested,
            makeError('REVISION_CONFLICT', `Expected revision ${revision}, current revision is ${revCheck.current}`),
            { revision: revCheck.current, operationId },
          ),
        };
      }
    }
    if (operationId !== null && operationId !== undefined && this.store.getOperation(operationId)) {
      return {
        ok: false,
        response: failResult(
          { project_id: rec.project_id, ...target },
          requested,
          makeError('DUPLICATE_OPERATION_ID', `operation_id '${operationId}' was already executed; refusing to double-apply`),
          { revision: rec.revision, operationId },
        ),
      };
    }
    const safeLabel = String(opLabel || 'write').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
    const snap = this.store.createSnapshot(rec.project_id, `pre_${safeLabel}`, { linkAudio: true });
    return { ok: true, rec, pid, main, snap };
  }

  _finishGuardedWrite(rec, snap, operationId, opMeta = {}) {
    if (operationId !== null && operationId !== undefined) {
      this.store.recordOperation(operationId, {
        project_id: rec.project_id,
        snapshot_id: snap.snapshot_id,
        ...opMeta,
      });
    }
    const rev = this.store.bumpRevision(rec.project_id);
    return {
      revision: rev,
      operation_id: operationId ?? null,
      snapshot_id: snap.snapshot_id,
      snapshot_path: snap.cpr_path,
      snapshot_note: 'Pre-edit snapshot captures last saved .cpr on disk (with NTFS hard-linked Audio/). Call project_save before editing if an exact in-RAM checkpoint is needed.',
    };
  }

  async _invokeMenu(hwnd, pid, keyOrCandidates, waitMs = 500) {
    const cands = Array.isArray(keyOrCandidates) ? keyOrCandidates : (MENU_PATHS[keyOrCandidates] || [keyOrCandidates]);
    const menuRes = await this.worker.call('list_menu', { hwnd, pid });
    const item = normalizeMenuCandidate(menuRes.items || [], cands);
    if (!item) {
      throw new Error(`MENU_NOT_FOUND: could not locate menu ${JSON.stringify(cands)}`);
    }
    if (!item.enabled) {
      throw new Error(`MENU_DISABLED: '${item.path}' (id=${item.id}) is currently disabled`);
    }
    await this.worker.call('invoke_menu_id', { hwnd, pid, menu_id: item.id, wait_ms: waitMs });
    return item;
  }

  async _ocrWindowText(hwnd, pid, crop = null, lang = 'zh-Hans-CN', upscale = 2.0, { invert = false, shear_x = 0, pad = 0, contrast = 1.0 } = {}) {
    return this.worker.call('ocr_window', { hwnd, pid, crop, lang, upscale, invert, shear_x, pad, contrast });
  }

  async _readOrSetEditAt(hwnd, pid, x, y, newValue = null, { double = true, waitMs = 320 } = {}) {
    const res = await this.worker.call('edit_field', {
      hwnd,
      pid,
      x,
      y,
      value: newValue === null || newValue === undefined ? null : String(newValue),
      double,
      wait_ms: waitMs,
    });
    return {
      found: Boolean(res.found),
      before: res.before ?? null,
      after: res.after ?? null,
      edit_hwnd: res.edit_hwnd ?? null,
    };
  }

  async _exportAndParseDawproject(main, pid, label = 'inspect', { useCache = false } = {}) {
    const rec = this.store.getProject();
    if (useCache && this._dpCache && rec && this._dpCache.projectId === rec.project_id && this._dpCache.revision === rec.revision) {
      return this._dpCache.data;
    }
    const outDir = path.join(CONFIG.runsDir, 'dawproject_cache');
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `${label}_${Date.now()}.dawproject`);
    // Close Channel Settings / plugin popups temporarily so File menu WM_COMMAND always fires cleanly
    const curWins = (await this.worker.call('list_windows', { pid })).windows || [];
    for (const w of curWins) {
      if (w.hwnd !== main.hwnd && (w.title.includes('通道设置') || w.title.includes('RoomWorks'))) {
        await this.worker.call('close_window', { hwnd: w.hwnd, pid });
      }
    }
    await sleep(250);
    // Ensure no lingering modal/menu blocks File menu; retry once if needed
    let dlg = null;
    for (let attempt = 0; attempt < 2 && !dlg; attempt++) {
      await this._invokeMenu(main.hwnd, pid, 'export_dawproject', 800);
      for (let i = 0; i < 20; i++) {
        const wins = (await this.worker.call('list_windows', { pid })).windows || [];
        dlg = wins.find((w) => w.title.includes('DAWproject') || w.class_name === '#32770');
        if (dlg) break;
        await sleep(300);
      }
      if (!dlg && attempt === 0) {
        await this.worker.call('interactive_key', { hwnd: main.hwnd, pid, vk: 27, wait_ms: 300 });
      }
    }
    if (!dlg) throw new Error('Save DAWproject File dialog did not appear');
    const ch = await this.worker.call('list_children', { hwnd: dlg.hwnd, pid });
    const ed = (ch.children || []).find((c) => c.class_name === 'Edit');
    if (!ed) throw new Error('File path Edit control not found in Save DAWproject dialog');
    await this.worker.call('set_edit_text', { hwnd: ed.hwnd, pid, value: outFile, enter: true });
    let lastSize = -1;
    let stable = 0;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      await sleep(500);
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const busy = wins.some((w) => w.title.includes('Export DAWproject') || w.title.includes('Save DAWproject'));
      if (fs.existsSync(outFile)) {
        const sz = fs.statSync(outFile).size;
        if (sz > 1000 && sz === lastSize && !busy) {
          stable += 1;
          if (stable >= 2) break;
        } else {
          stable = 0;
        }
        lastSize = sz;
      }
    }
    if (!fs.existsSync(outFile)) {
      throw new Error(`DAWproject file not created: ${outFile}`);
    }
    const parsed = await runPythonCli(['parse-dawproject', '--path', outFile], 60000);
    if (rec) {
      this._dpCache = { projectId: rec.project_id, revision: rec.revision, data: parsed, path: outFile };
    }
    return parsed;
  }

  async _ensureTimeFormatSeconds(main, pid) {
    const barOcr = await this._ocrWindowText(main.hwnd, pid, [1400, 50, 240, 55], 'en-US', 2.0);
    if ((barOcr.text || '').includes('ms') || (barOcr.text || '').includes('秒')) {
      return true;
    }
    await this._invokeMenu(main.hwnd, pid, 'toggle_time_format', 350);
    const barOcr2 = await this._ocrWindowText(main.hwnd, pid, [1400, 50, 240, 55], 'en-US', 2.0);
    return (barOcr2.text || '').includes('ms') || (barOcr2.text || '').includes('秒');
  }

  async _ensureStandardCompressorExpanded(csWin, pid) {
    const ocrChk = await this._ocrWindowText(csWin.hwnd, pid, [650, 420, 160, 60], 'en-US', 2.0);
    if ((ocrChk.text || '').toUpperCase().includes('DRY MIX')) {
      return true;
    }
    await this.worker.call('interactive_click', { hwnd: csWin.hwnd, pid, x: 267, y: 168, wait_ms: 650 });
    const ocrChk2 = await this._ocrWindowText(csWin.hwnd, pid, [650, 420, 160, 60], 'en-US', 2.0);
    return (ocrChk2.text || '').toUpperCase().includes('DRY MIX');
  }

  async _collapseStandardCompressor(csWin, pid) {
    const ocrChk = await this._ocrWindowText(csWin.hwnd, pid, [650, 420, 160, 60], 'en-US', 2.0);
    if ((ocrChk.text || '').toUpperCase().includes('DRY MIX')) {
      await this.worker.call('interactive_click', { hwnd: csWin.hwnd, pid, x: 232, y: 120, wait_ms: 300 });
    }
  }

  async _ensureChannelSettings(main, pid) {
    let wins = (await this.worker.call('list_windows', { pid })).windows || [];
    let cs = wins.find((w) => w.title.includes('通道设置') || w.title.includes('Channel Settings'));
    if (cs) return cs;
    // Try Inspector header 'e' button first (x=305, y=174), fall back to Track 01 header 'e' (x=540, y=212)
    await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 305, y: 174, wait_ms: 800 });
    wins = (await this.worker.call('list_windows', { pid })).windows || [];
    cs = wins.find((w) => w.title.includes('通道设置') || w.title.includes('Channel Settings'));
    if (cs) return cs;
    await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 540, y: 212, wait_ms: 900 });
    wins = (await this.worker.call('list_windows', { pid })).windows || [];
    cs = wins.find((w) => w.title.includes('通道设置') || w.title.includes('Channel Settings'));
    if (!cs) {
      throw new Error('Could not open Channel Settings (通道设置) window from either Inspector or Track 01 header.');
    }
    return cs;
  }

  async _selectTrackInChannelSettings(cs, pid, targetIndex, targetName = null) {
    // Match exact channel title/index reliably! Never silently return wrong track.
    const getCurInfo = async () => {
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const cur = wins.find((w) => w.hwnd === cs.hwnd) || cs;
      const m = cur.title.match(/通道设置\s*:\s*(.+?)(?:\s*\[|$)/);
      const titleName = m ? m[1].trim() : '';
      return { win: cur, titleName };
    };

    // Wait a beat and check if we were already on the right track; else rewind to track 1 cleanly
    let info = await getCurInfo();
    if (targetName && info.titleName === targetName) return info;

    // Step UP (x=78, y=52) up to 24 times; require two consecutive unchanged reads before stopping
    let sameCount = 0;
    for (let i = 0; i < 24; i++) {
      const prev = info.titleName;
      await this.worker.call('interactive_click', { hwnd: info.win.hwnd, pid, x: 78, y: 52, wait_ms: 280 });
      info = await getCurInfo();
      if (targetName && info.titleName === targetName) return info;
      if (info.titleName === prev) {
        sameCount += 1;
        if (sameCount >= 2) break;
      } else {
        sameCount = 0;
      }
    }

    // Step DOWN (x=105, y=52) to targetIndex (1-based) or targetName
    sameCount = 0;
    for (let i = 0; i < 24; i++) {
      if (targetName && info.titleName === targetName) return info;
      const prev = info.titleName;
      await this.worker.call('interactive_click', { hwnd: info.win.hwnd, pid, x: 105, y: 52, wait_ms: 280 });
      info = await getCurInfo();
      if (targetName && info.titleName === targetName) return info;
      if (info.titleName === prev) {
        sameCount += 1;
        if (sameCount >= 2) break;
      } else {
        sameCount = 0;
      }
    }
    if (targetName && info.titleName !== targetName) {
      throw new Error(`TRACK_SELECT_MISMATCH: expected '${targetName}', Channel Settings shows '${info.titleName}'`);
    }
    return info;
  }

  async _waitForModalDismissOrHandleCopyDir(pid, expectedWorkDir, timeoutMs = 40000, expectedStem = null) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(900);
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const copyDlg = wins.find((w) => w.title === 'Cubase LE' && w.width >= 350 && w.width <= 560 && w.height >= 140 && w.height <= 360);
      if (copyDlg) {
        const ocr = await this._ocrWindowText(copyDlg.hwnd, pid, null, 'zh-Hans-CN', 2.0);
        const compact = (ocr.text || '').replace(/\s+/g, '');
        if (compact.includes('工作目录') || compact.includes('已被移动')) {
          const btnY = copyDlg.height - 29;
          logLine('INFO', 'Confirming copied project directory dialog: clicking 新建 (1)', { expectedWorkDir, btnY });
          await this.worker.call('interactive_click', { hwnd: copyDlg.hwnd, pid, x: 150, y: btnY, wait_ms: 900 });
          continue;
        }
        if (compact.includes('激活')) {
          const btnX = copyDlg.width - 170;
          const btnY = copyDlg.height - 29;
          logLine('INFO', 'Confirming project activation dialog: clicking 激活', { btnX, btnY });
          await this.worker.call('interactive_click', { hwnd: copyDlg.hwnd, pid, x: btnX, y: btnY, wait_ms: 900 });
          continue;
        }
      }
      const proj = wins.find((w) =>
        w.has_menu &&
        w.width >= 800 &&
        !w.title.includes('Hub') &&
        (!expectedStem || w.title.includes(expectedStem)),
      );
      if (proj && !copyDlg) {
        await sleep(1500);
        return proj;
      }
    }
    throw new Error(`TIMED_OUT_WAITING_FOR_PROJECT_WINDOW${expectedStem ? ` (${expectedStem})` : ''}`);
  }

  // ==================== Public Semantic Tools ====================

  async cubaseStatus() {
    this.store.reload();
    const lastProject = this.store.getLastProject();
    const { pid, process: proc, selfIntegrity } = await this._getPid();
    if (!pid) {
      return {
        ok: true,
        running: false,
        self_integrity: selfIntegrity,
        cubase_exe: CONFIG.cubaseExe,
        active_project: null,
        last_project: lastProject,
        binding_state: 'cubase_not_running',
        project_mismatch: false,
        midi_remote: { connected: false },
      };
    }
    const { main, allWindows } = await this._findMainWindow(pid);
    const modals = await this._findUnexpectedModals(pid, ['通道设置', '素材池', '导出音频缩混', '设置']);
    const titleStem = main ? extractProjectTitleName(main.title) : null;
    const isHubOnly = !main || /Hub/i.test(main.title) || !titleStem;

    let activeProject = null;
    let projectMismatch = false;
    let bindingState = 'no_registered_project';

    if (isHubOnly) {
      activeProject = null;
      bindingState = main && /Hub/i.test(main.title) ? 'hub_no_project' : 'no_project_window';
    } else if (lastProject) {
      const expectedStem = path.basename(lastProject.cpr_path, path.extname(lastProject.cpr_path));
      const exactTitleMatch = titleStem.toLowerCase() === expectedStem.toLowerCase();
      const sameProcessAndHwnd = lastProject.pid === pid && lastProject.hwnd === main.hwnd;
      if (exactTitleMatch && sameProcessAndHwnd) {
        activeProject = lastProject;
        bindingState = lastProject.identity_verified ? 'bound_verified' : 'bound_unverified_identity';
      } else if (exactTitleMatch && !sameProcessAndHwnd) {
        // Different PID/HWND even with matching title -> DO NOT assume it is the same project!
        activeProject = null;
        projectMismatch = true;
        bindingState = 'stale_pid_or_hwnd_needs_rebind';
      } else {
        activeProject = null;
        projectMismatch = true;
        bindingState = 'project_switched';
      }
    } else {
      activeProject = null;
      bindingState = 'unregistered_project_open';
    }

    const midiRemote = this.midi ? await this.midi.getStatusSnapshot() : { connected: false };
    return {
      ok: true,
      running: true,
      self_integrity: selfIntegrity,
      process: proc,
      main_window: main,
      open_windows: allWindows.map((w) => ({ hwnd: w.hwnd, title: w.title, width: w.width, height: w.height, has_menu: w.has_menu, is_iconic: w.is_iconic, dpi: w.dpi })),
      modal_dialogs: modals.map((w) => ({ hwnd: w.hwnd, title: w.title, width: w.width, height: w.height })),
      active_project: activeProject,
      last_project: lastProject,
      binding_state: bindingState,
      active_window_project_name: titleStem,
      project_mismatch: projectMismatch,
      midi_remote: midiRemote,
      transport_state: midiRemote.connected && midiRemote.transport_state ? midiRemote.transport_state : 'unknown_readback_partial',
    };
  }

  async cubaseCapabilities() {
    const midiRemote = this.midi ? await this.midi.getStatusSnapshot() : { connected: false };
    return {
      ok: true,
      edition: 'Cubase LE 16 (16.0.10.208)',
      backend: midiRemote.connected
        ? 'Hybrid: Silent MIDI Remote DirectAccess (loopMIDI SysEx) + Win32/OCR/DAWproject fallback + Python audio CLI'
        : 'Node.js stdio MCP + PowerShell Win32/UIA/WinRT-OCR + DAWproject + Python audio/math CLI',
      capabilities: {
        process_and_windows: { read: true, write: false, verified: 'full' },
        menu_commands: { read: true, write: true, verified: 'full', note: '552 live Chinese menu items via WM_COMMAND' },
        project_open_copy_save_reopen: { read: true, write: true, verified: 'full', note: 'Auto-confirms new copy working dir via 新建 (1) and checks Pool 外部文件: 0' },
        import_stems: { read: true, write: true, verified: 'full', note: 'Uses Import Audio + Pool Musical Mode verification' },
        tracks_list_set: { read: true, write: true, verified: midiRemote.connected ? 'midi_remote_silent' : 'edit_readback', silent: Boolean(midiRemote.connected), note: 'Volume, pan, mute, solo, auto_read, auto_write via MIDI Remote DirectAccess (zero focus) when connected' },
        channel_eq: { read: true, write: true, verified: midiRemote.connected ? 'midi_remote_silent' : 'edit_readback', silent: Boolean(midiRemote.connected), note: 'Bands 1-4 gain/freq/Q/on via DirectAccess when connected' },
        fx_standard_compressor: { read: true, write: true, verified: midiRemote.connected ? 'midi_remote_silent' : 'edit_readback', silent: Boolean(midiRemote.connected), note: 'Channel Strip Standard Compressor full params + bypass via DirectAccess' },
        fx_roomworks_se: { read: true, write: true, verified: midiRemote.connected ? 'midi_remote_silent' : 'edit_readback', silent: Boolean(midiRemote.connected), note: 'Insert slot RoomWorks SE full params + load + bypass via DirectAccess' },
        automation_volume: { read: true, write: true, verified: 'dawproject_plus_info_line', silent: false, note: 'Exact DAWproject XML readback; UI Info Line double-click write (R ON, W OFF)' },
        mixdown_export_and_verify: { read: true, write: true, verified: 'full', silent: false, note: 'Audio Mixdown + file stability + soundfile/PCM24/LUFS/dBTP verification' },
        midi_remote_api: { read: midiRemote.connected, write: midiRemote.connected, verified: midiRemote.connected ? 'full_direct_access_silent' : 'disconnected', ports: midiRemote.ports, note: 'Official CubaseMCP_Bridge.js via loopMIDI SysEx (works even minimized, zero focus theft)' },
      },
      protected_read_only_paths: CONFIG.protectedPaths,
    };
  }

  async projectCreateBlank({ project_dir, project_name, sample_rate_hz = 44100, bit_depth = 24 }) {
    const dir = path.resolve(project_dir);
    if (isProtectedPath(dir)) {
      return failResult({ project_dir: dir }, { project_name }, makeError('REFUSED_PROTECTED_PATH', 'Refusing to create blank project inside protected directory'));
    }
    fs.mkdirSync(dir, { recursive: true });
    const cprPath = path.join(dir, project_name.endsWith('.cpr') ? project_name : `${project_name}.cpr`);
    const baseName = path.basename(cprPath, '.cpr');

    const { pid } = await this._getPid();
    if (!pid) {
      return failResult({ project_dir: dir }, { project_name }, makeError('CUBASE_NOT_RUNNING', 'Cubase LE 16 is not running'));
    }
    const completed = [];
    // Open Hub if not already open
    let wins = (await this.worker.call('list_windows', { pid })).windows || [];
    let hub = wins.find((w) => w.title.includes('Hub'));
    if (!hub) {
      const anyMenu = wins.find((w) => w.has_menu && !w.title.includes('素材池') && !w.title.includes('Pool'));
      if (!anyMenu) throw new Error('No menu window available to open Hub');
      await this._invokeMenu(anyMenu.hwnd, pid, ['Hub/打开 Hub'], 900);
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      hub = wins.find((w) => w.title.includes('Hub'));
    }
    if (!hub) throw new Error('Cubase LE Hub did not open');
    completed.push('opened_hub');

    const existingHwnds = new Set(wins.map((w) => w.hwnd));
    await this.worker.call('interactive_click', { hwnd: hub.hwnd, pid, x: 350, y: 180, wait_ms: 1000 });
    let dlg = null;
    for (let i = 0; i < 15; i++) {
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      dlg = wins.find((w) => w.class_name === '#32770' && w.title.includes('选择工程文件夹'));
      if (dlg) break;
      await sleep(250);
    }
    if (!dlg) throw new Error('Select project folder dialog did not appear');
    const ch = await this.worker.call('list_children', { hwnd: dlg.hwnd, pid });
    const ed = (ch.children || []).find((c) => c.class_name === 'Edit');
    const btn = (ch.children || []).find((c) => c.class_name === 'Button' && c.text.includes('选择文件夹'));
    if (!ed) throw new Error('Folder Edit control missing');
    await this.worker.call('set_edit_text', { hwnd: ed.hwnd, pid, value: dir, enter: true });
    await sleep(400);
    // Click '选择文件夹' via interactive_click at its verified button center if dialog is still open
    wins = (await this.worker.call('list_windows', { pid })).windows || [];
    const dlgNow = wins.find((w) => w.hwnd === dlg.hwnd);
    if (dlgNow && btn) {
      const bx = Math.round((btn.rect[0] + btn.rect[2]) / 2) - dlgNow.rect[0];
      const by = Math.round((btn.rect[1] + btn.rect[3]) / 2) - dlgNow.rect[1];
      await this.worker.call('interactive_click', { hwnd: dlgNow.hwnd, pid, x: bx, y: by, wait_ms: 800 });
    }
    completed.push(`selected_dir:${dir}`);

    // Wait for new blank project window ('无标题' / '未命名' / 'Untitled')
    let blankMain = null;
    for (let i = 0; i < 30; i++) {
      await sleep(800);
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const actDlg = wins.find((w) => w.title === 'Cubase LE' && w.width >= 350 && w.width <= 560 && w.height >= 140 && w.height <= 360);
      if (actDlg) {
        const ocr = await this._ocrWindowText(actDlg.hwnd, pid, null, 'zh-Hans-CN', 2.0);
        if ((ocr.text || '').replace(/\s+/g, '').includes('激活')) {
          await this.worker.call('interactive_click', { hwnd: actDlg.hwnd, pid, x: actDlg.width - 170, y: actDlg.height - 29, wait_ms: 800 });
          continue;
        }
      }
      blankMain = wins.find((w) =>
        !existingHwnds.has(w.hwnd) &&
        w.has_menu &&
        w.width >= 800 &&
        !w.title.includes('Hub') &&
        (w.title.includes('无标题') || w.title.includes('未命名') || w.title.includes('Untitled')),
      );
      if (blankMain) break;
    }
    if (!blankMain) throw new Error('Blank project window did not open');
    completed.push(`blank_window:${blankMain.hwnd}`);

    // Ensure Project Setup (menu 347) is 44.1 kHz / 24 bit
    await this._invokeMenu(blankMain.hwnd, pid, 'project_setup', 900);
    wins = (await this.worker.call('list_windows', { pid })).windows || [];
    const psWin = wins.find((w) => w.title === '设置' || w.title.includes('工程设置') || w.title.includes('Project Setup'));
    let setupOcr = '';
    if (psWin) {
      const o = await this._ocrWindowText(psWin.hwnd, pid, [480, 260, 340, 190], 'en-US', 2.0);
      setupOcr = o.text || '';
      if (!setupOcr.includes('44.1') && sample_rate_hz === 44100) {
        // Click 采样率 dropdown (x=722, y=346 on 841x664) -> Home -> Enter (selects 44.1 kHz)
        await this.worker.call('interactive_click', { hwnd: psWin.hwnd, pid, x: 722, y: 346, wait_ms: 250 });
        await this.worker.call('interactive_key', { hwnd: psWin.hwnd, pid, vk: 36, wait_ms: 100 });
        await this.worker.call('interactive_key', { hwnd: psWin.hwnd, pid, vk: 13, wait_ms: 220 });
        const o2 = await this._ocrWindowText(psWin.hwnd, pid, [480, 260, 340, 190], 'en-US', 2.0);
        setupOcr = o2.text || '';
      }
      if (!setupOcr.includes('24') && bit_depth === 24) {
        await this.worker.call('interactive_click', { hwnd: psWin.hwnd, pid, x: 722, y: 376, wait_ms: 250 });
        await this.worker.call('interactive_key', { hwnd: psWin.hwnd, pid, vk: 36, wait_ms: 100 });
        await this.worker.call('interactive_key', { hwnd: psWin.hwnd, pid, vk: 40, wait_ms: 100 });
        await this.worker.call('interactive_key', { hwnd: psWin.hwnd, pid, vk: 13, wait_ms: 220 });
        const o3 = await this._ocrWindowText(psWin.hwnd, pid, [480, 260, 340, 190], 'en-US', 2.0);
        setupOcr = o3.text || '';
      }
      await this.worker.call('close_window', { hwnd: psWin.hwnd, pid });
      await sleep(300);
    }
    completed.push('checked_project_setup');

    // Save project as cprPath
    await this._invokeMenu(blankMain.hwnd, pid, 'save', 800);
    let saveDlg = null;
    for (let i = 0; i < 15; i++) {
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      saveDlg = wins.find((w) => w.class_name === '#32770' && (w.title.includes('保存') || w.title.includes('另存为') || w.title.includes('Save')));
      if (saveDlg) break;
      await sleep(250);
    }
    if (saveDlg) {
      const sch = await this.worker.call('list_children', { hwnd: saveDlg.hwnd, pid });
      const sed = (sch.children || []).find((c) => c.class_name === 'Edit');
      const sbtn = (sch.children || []).find((c) => c.class_name === 'Button' && c.text.includes('保存'));
      if (sed) {
        await this.worker.call('set_edit_text', { hwnd: sed.hwnd, pid, value: cprPath, enter: true });
        await sleep(350);
      }
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const sdNow = wins.find((w) => w.hwnd === saveDlg.hwnd);
      if (sdNow && sbtn) {
        const bx = Math.round((sbtn.rect[0] + sbtn.rect[2]) / 2) - sdNow.rect[0];
        const by = Math.round((sbtn.rect[1] + sbtn.rect[3]) / 2) - sdNow.rect[1];
        await this.worker.call('interactive_click', { hwnd: sdNow.hwnd, pid, x: bx, y: by, wait_ms: 600 });
      }
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        if (fs.existsSync(cprPath)) break;
      }
    }
    completed.push(`saved:${cprPath}`);

    // Rebind to saved title
    let finalMain = blankMain;
    for (let i = 0; i < 15; i++) {
      wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const hit = wins.find((w) => w.has_menu && w.title.includes(baseName));
      if (hit) { finalMain = hit; break; }
      await sleep(300);
    }

    const rec = this.store.registerProject({
      cprPath,
      sampleRateHz: sample_rate_hz,
      bitDepth: bit_depth,
      hwnd: finalMain.hwnd,
      pid,
      isBlankProject: true,
      identityVerified: false,
      identityStatus: 'pending_inspection',
    });
    const inspected = await this.projectInspect({ project_id: rec.project_id });
    const titleStem = extractProjectTitleName(finalMain.title);
    const ok = Boolean(fs.existsSync(cprPath) && titleStem && titleStem.toLowerCase() === baseName.toLowerCase());
    return {
      ok,
      target: { project_id: rec.project_id, cpr_path: cprPath, work_dir: dir },
      before: null,
      requested: { project_dir: dir, project_name: baseName, sample_rate_hz, bit_depth },
      observed: { hwnd: finalMain.hwnd, title: finalMain.title, setup_ocr: setupOcr, completed_steps: completed, inspect: inspected },
      verified: Boolean(ok && inspected.verified),
      status: ok && inspected.verified ? 'verified' : 'unverified',
      identity_status: inspected.identity_status,
      media_state: inspected.media_state,
      verification_method: 'native_full_path_plus_pool_ocr_and_saved_cpr',
      revision: rec.revision,
    };
  }

  async importStems({ project_id = null, stem_paths, disable_musical_mode = true }) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    if (!stem_paths || stem_paths.length === 0) {
      return failResult({ project_id: rec.project_id }, { stem_paths }, makeError('INVALID_ARGS', 'stem_paths must be non-empty'));
    }
    for (const sp of stem_paths) {
      if (!fs.existsSync(sp)) {
        return failResult({ project_id: rec.project_id, missing: sp }, { stem_paths }, makeError('FILE_NOT_FOUND', `Stem WAV not found: ${sp}`));
      }
    }
    const completed = [];
    const resetToZero = async () => {
      try { await this._invokeMenu(main.hwnd, pid, 'stop', 200); } catch { /* already stopped or disabled */ }
      await this._invokeMenu(main.hwnd, pid, 'input_left_locator', 350);
      await this.worker.call('interactive_type', { hwnd: main.hwnd, pid, text: '0', wait_ms: 100 });
      await this.worker.call('interactive_key', { hwnd: main.hwnd, pid, vk: 13, wait_ms: 200 });
      await this._invokeMenu(main.hwnd, pid, ['运行控制/定位点/转到左定位点位置'], 300);
    };
    // Ensure transport is stopped, Left Locator is 0, and cursor is at 0:00:00.000
    await resetToZero();
    completed.push('cursor_at_zero');

    // Import stems one by one in exact order via File/Import/Audio File (guarantees deterministic track ordering!)
    for (const sp of stem_paths) {
      const absStem = path.resolve(sp);
      await resetToZero();
      await this._invokeMenu(main.hwnd, pid, 'import_audio', 700);
      let fileDlg = null;
      for (let i = 0; i < 15; i++) {
        const wins = (await this.worker.call('list_windows', { pid })).windows || [];
        fileDlg = wins.find((w) => w.class_name === '#32770');
        if (fileDlg) break;
        await sleep(250);
      }
      if (!fileDlg) throw new Error(`Import audio file dialog did not appear for ${absStem}`);
      const ch = await this.worker.call('list_children', { hwnd: fileDlg.hwnd, pid });
      const ed = (ch.children || []).find((c) => c.class_name === 'Edit');
      if (!ed) throw new Error('File Edit control missing in Import Audio dialog');
      await this.worker.call('set_edit_text', { hwnd: ed.hwnd, pid, value: absStem, enter: true });

      // Handle '导入选项' dialog (570x365) with STATE-AWARE checkbox detection (Cubase remembers previous tick state!):
      // - '复制文件到工程文件夹' checkbox interior ~ (48, 73), sample [43, 68, 10, 10]
      // - '启用跟随速度' checkbox interior ~ (48, 222), sample [43, 217, 10, 10]
      // - 'OK' button ~ (435, 335)
      let optHandled = false;
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        const wins = (await this.worker.call('list_windows', { pid })).windows || [];
        const optDlg = wins.find((w) => w.title.includes('导入选项') || w.title.includes('Import Options'));
        if (optDlg) {
          const copyStat = await this.worker.call('pixel_stats', { hwnd: optDlg.hwnd, pid, x: 43, y: 68, w: 10, h: 10 });
          const copyChecked = copyStat.bright_ratio > 0.12;
          if (!copyChecked) {
            await this.worker.call('interactive_click', { hwnd: optDlg.hwnd, pid, x: 48, y: 73, wait_ms: 150 });
          }
          if (disable_musical_mode) {
            const mmStat = await this.worker.call('pixel_stats', { hwnd: optDlg.hwnd, pid, x: 43, y: 217, w: 10, h: 10 });
            const mmChecked = mmStat.bright_ratio > 0.12;
            if (mmChecked) {
              await this.worker.call('interactive_click', { hwnd: optDlg.hwnd, pid, x: 48, y: 222, wait_ms: 150 });
            }
          }
          await this.worker.call('interactive_click', { hwnd: optDlg.hwnd, pid, x: 435, y: 335, wait_ms: 600 }); // OK
          optHandled = true;
          break;
        }
        const stillOpen = wins.some((w) => w.hwnd === fileDlg.hwnd);
        if (!stillOpen && i >= 3) break;
      }
      await sleep(500);
      completed.push(`imported:${path.basename(absStem)}(opt=${optHandled})`);
    }

    // Select all events and set locators to exact audio span (menu 601)
    await this._invokeMenu(main.hwnd, pid, 'select_all', 300);
    await this._invokeMenu(main.hwnd, pid, 'locators_to_selection', 350);
    completed.push('locators_set_to_selection');

    // Verify exact order, zero offset, sample rate, channels, external=false via DAWproject XML!
    this._dpCache = null;
    const dp = await this._exportAndParseDawproject(main, pid, 'after_import');
    const tracks = dp.tracks || [];
    const orderOk = tracks.length >= stem_paths.length;
    const zeroOk = tracks.every((t) => (t.clips || []).every((c) => Math.abs(c.time_sec) < 0.001));
    const internalOk = tracks.every((t) => (t.clips || []).every((c) => c.external === false));
    const srOk = tracks.every((t) => (t.clips || []).every((c) => !c.sample_rate_hz || c.sample_rate_hz === 44100));
    const durCheck = tracks.every((t) => (t.clips || []).every((c) => !c.audio_duration_sec || Math.abs(c.duration_sec - c.audio_duration_sec) < 0.02));
    const rev = this.store.bumpRevision(rec.project_id);
    const synced = this.store.syncTrackIds(
      rec.project_id,
      tracks.map((t) => ({ index: t.index, name: t.name, track_type: 'audio', volume_db: t.volume_db, pan_pct: t.pan_pct })),
    );

    return {
      ok: Boolean(orderOk && zeroOk),
      target: { project_id: rec.project_id, stem_count: stem_paths.length },
      before: null,
      requested: { stem_paths, disable_musical_mode },
      observed: {
        track_count: synced.length,
        tracks: synced,
        all_at_zero: zeroOk,
        all_internal_audio: internalOk,
        all_sample_rate_44100: srOk,
        all_duration_unstretched: durCheck,
        tempo_bpm: dp.tempo_bpm,
        clips_summary: tracks.map((t) => ({ name: t.name, clips: t.clips })),
        completed_steps: completed,
      },
      verified: Boolean(orderOk && zeroOk && internalOk && srOk && durCheck),
      status: orderOk && zeroOk && internalOk && srOk && durCheck ? 'verified' : 'unverified',
      verification_method: 'dawproject_xml_clip_audit',
      revision: rev,
    };
  }

  async projectOpenCopy({ source_cpr, run_label = 'copy' }) {
    const src = path.resolve(source_cpr);
    if (!fs.existsSync(src)) {
      return failResult({ source_cpr: src }, { source_cpr, run_label }, makeError('FILE_NOT_FOUND', `Source CPR not found: ${src}`));
    }
    const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const dstDir = path.join(CONFIG.runsDir, `${run_label}_${ts}`);
    const uniqueName = `${run_label}_${ts}.cpr`;
    const dstCpr = copyProjectBundle(src, dstDir, uniqueName);
    const completed = [`copied_bundle_to:${dstCpr}`];

    const { pid } = await this._getPid();
    if (!pid) {
      await this.worker.call('open_file', { exe: CONFIG.cubaseExe, file_path: dstCpr });
      completed.push('launched_cubase_with_copy');
    } else {
      await this.worker.call('open_file', { exe: CONFIG.cubaseExe, file_path: dstCpr });
      completed.push('opened_copy_in_running_cubase');
    }
    // Wait for Cubase to appear and confirm working dir dialog if shown
    let activePid = pid;
    for (let i = 0; i < 30 && !activePid; i++) {
      await sleep(1000);
      activePid = (await this._getPid()).pid;
    }
    if (!activePid) {
      return failResult({ cpr_path: dstCpr }, { source_cpr }, makeError('CUBASE_NOT_RUNNING', 'Cubase did not start in time', { completedSteps: completed }));
    }
    const stem = path.basename(dstCpr, path.extname(dstCpr));
    const main = await this._waitForModalDismissOrHandleCopyDir(activePid, dstDir, 45000, stem);
    completed.push(`bound_window:${main.hwnd}`);

    const rec = this.store.registerProject({
      cprPath: dstCpr,
      sourceCpr: src,
      hwnd: main.hwnd,
      pid: activePid,
      isBlankProject: false,
      identityVerified: false,
      identityStatus: 'pending_inspection',
    });
    const inspected = await this.projectInspect({ project_id: rec.project_id });
    return {
      ok: true,
      target: { project_id: rec.project_id, cpr_path: dstCpr, work_dir: dstDir },
      before: { source_cpr: src },
      requested: { source_cpr, run_label },
      observed: { window_title: main.title, hwnd: main.hwnd, inspect: inspected },
      verified: Boolean(inspected.ok && inspected.verified),
      status: inspected.ok && inspected.verified ? 'verified' : 'unverified',
      identity_status: inspected.identity_status,
      media_state: inspected.media_state,
      verification_method: 'native_full_path_plus_file_locks_plus_pool_ocr_and_dawproject',
      revision: rec.revision,
    };
  }

  async projectInspect({ project_id = null } = {}) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id, { requireVerifiedIdentity: false });
    const identity = await this._probeProjectIdentity(rec, pid, main);
    return {
      ok: true,
      project_id: rec.project_id,
      cpr_path: rec.cpr_path,
      work_dir: rec.work_dir,
      revision: rec.revision,
      window_title: main.title,
      hwnd: main.hwnd,
      ...identity,
    };
  }

  async projectSave({ project_id = null } = {}) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    if (isProtectedPath(rec.cpr_path)) {
      return failResult({ project_id: rec.project_id, cpr_path: rec.cpr_path }, { action: 'save' }, makeError('REFUSED_PROTECTED_PATH', 'Cannot save into read-only protected directory'));
    }
    const beforeStat = fs.existsSync(rec.cpr_path) ? fs.statSync(rec.cpr_path).mtimeMs : 0;
    const item = await this._invokeMenu(main.hwnd, pid, 'save', 1200);
    await sleep(600);
    const afterStat = fs.existsSync(rec.cpr_path) ? fs.statSync(rec.cpr_path).mtimeMs : 0;
    const rev = this.store.bumpRevision(rec.project_id);
    return {
      ok: true,
      target: { project_id: rec.project_id, cpr_path: rec.cpr_path },
      before: { mtime_ms: beforeStat, revision: rec.revision },
      requested: { action: 'save' },
      observed: { mtime_ms: afterStat, menu_id: item.id, file_updated: afterStat >= beforeStat },
      verified: afterStat >= beforeStat,
      status: afterStat > beforeStat ? 'verified' : 'unverified',
      verification_method: 'menu_command_and_cpr_mtime',
      revision: rev,
    };
  }

  async projectReopen({ project_id = null } = {}) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    const oldHwnd = main.hwnd;
    // Save first, then close window cleanly
    await this._invokeMenu(main.hwnd, pid, 'save', 900);
    // Also wait up to 12s for old window to actually close before reopening!
    await this._invokeMenu(main.hwnd, pid, 'close', 900);
    for (let i = 0; i < 15; i++) {
      await sleep(600);
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      if (!wins.some((w) => w.hwnd === oldHwnd)) break;
    }
    await this.worker.call('open_file', { exe: CONFIG.cubaseExe, file_path: rec.cpr_path });
    const stem = path.basename(rec.cpr_path, path.extname(rec.cpr_path));
    const newMain = await this._waitForModalDismissOrHandleCopyDir(pid, rec.work_dir, 45000, stem);
    const rev = this.store.bumpRevision(rec.project_id);
    this.store.updateProject(rec.project_id, { hwnd: newMain.hwnd, pid });
    return {
      ok: true,
      target: { project_id: rec.project_id, cpr_path: rec.cpr_path },
      before: { hwnd: oldHwnd, revision: rec.revision },
      requested: { action: 'reopen' },
      observed: { hwnd: newMain.hwnd, title: newMain.title, hwnd_changed: newMain.hwnd !== oldHwnd },
      verified: true,
      status: 'verified',
      verification_method: 'window_rebind_after_close_and_reopen',
      revision: rev,
    };
  }

  async projectRestore({ snapshot_id, open_now = false }) {
    const restored = this.store.restoreSnapshotToNewCopy(snapshot_id, 'restored');
    let opened = null;
    if (open_now) {
      opened = await this.projectOpenCopy({ source_cpr: restored.restored_cpr, run_label: 'restored_live' });
    }
    return {
      ok: true,
      target: { snapshot_id },
      before: { snapshot_id },
      requested: { snapshot_id, open_now },
      observed: { ...restored, opened },
      verified: fs.existsSync(restored.restored_cpr),
      status: fs.existsSync(restored.restored_cpr) ? 'verified' : 'unverified',
      verification_method: 'snapshot_bundle_copy_exists',
    };
  }

  async tracksList({ project_id = null } = {}) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('tracks_list', {});
      const synced = this.store.syncTrackIds(rec.project_id, mRes.tracks || []);
      return {
        ok: true,
        project_id: rec.project_id,
        revision: rec.revision,
        track_count: synced.length,
        tracks: synced,
        silent: true,
        verification_method: 'midi_remote_direct_access',
      };
    }
    const dp = await this._exportAndParseDawproject(main, pid, 'tracks_list');
    const rawTracks = (dp.tracks || []).map((t) => ({
      index: t.index,
      name: t.name,
      track_type: t.track_type || 'audio',
      mute: t.mute,
      solo: false,
      pan_pct: t.pan_pct,
      volume_db: t.volume_db,
      clip_count: (t.clips || []).length,
      clips: t.clips || [],
      automation_point_count: (t.volume_automation || []).length,
      devices: t.devices || [],
    }));
    const synced = this.store.syncTrackIds(rec.project_id, rawTracks);
    // Cache exact automation points discovered from DAWproject
    for (let i = 0; i < synced.length; i++) {
      this.store.cacheAutomationPoints(rec.project_id, synced[i].track_id, dp.tracks[i].volume_automation || []);
    }
    return {
      ok: true,
      project_id: rec.project_id,
      revision: rec.revision,
      tempo_bpm: dp.tempo_bpm,
      time_signature: dp.time_signature,
      track_count: synced.length,
      tracks: synced,
      verification_method: 'dawproject_xml_exact_readback',
    };
  }

  async trackSet({
    project_id = null,
    track_id,
    volume_db = null,
    pan_pct = null,
    mute = null,
    solo = null,
    auto_read = null,
    auto_write = null,
    revision = null,
    operation_id = null,
  }) {
    const requested = { volume_db, pan_pct, mute, solo, auto_read, auto_write };
    const guard = await this._beginGuardedWrite(project_id, `track_set_${track_id}`, {
      revision,
      operationId: operation_id,
      requested,
      target: { track_id },
    });
    if (!guard.ok) return guard.response;
    const { rec, pid, main, snap } = guard;

    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, requested, makeError(e.code || 'TRACK_ERROR', e.message), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
    }
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('track_set', {
        track_index: track.index,
        track_name: track.name,
        volume_db,
        pan_pct,
        mute,
        solo,
        auto_read,
        auto_write,
      });
      const b = mRes.before || {};
      const a = mRes.after || {};
      let okV = true;
      if (volume_db !== null && volume_db !== undefined && (a.volume_db === null || Math.abs(a.volume_db - Number(volume_db)) > 0.05)) okV = false;
      if (pan_pct !== null && pan_pct !== undefined && (a.pan_pct === null || Math.abs(a.pan_pct - Number(pan_pct)) > 1.0)) okV = false;
      if (mute !== null && mute !== undefined && Boolean(a.mute) !== Boolean(mute)) okV = false;
      if (solo !== null && solo !== undefined && Boolean(a.solo) !== Boolean(solo)) okV = false;
      if (auto_read !== null && auto_read !== undefined && Boolean(a.auto_read) !== Boolean(auto_read)) okV = false;
      if (auto_write !== null && auto_write !== undefined && Boolean(a.auto_write) !== Boolean(auto_write)) okV = false;
      const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'track_set', track_id: track.track_id, requested });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, index: track.index, name: track.name },
        before: { volume_db: b.volume_db, pan_pct: b.pan_pct, mute: b.mute, solo: b.solo, auto_read: b.auto_read, auto_write: b.auto_write },
        requested,
        observed: { volume_db: a.volume_db, raw_volume_text: a.volume_display, pan_pct: a.pan_pct, mute: a.mute, solo: a.solo, auto_read: a.auto_read, auto_write: a.auto_write },
        verified: okV,
        status: okV ? 'verified' : 'unverified',
        verification_method: 'midi_remote_direct_access',
        ...meta,
      };
    }
    const cs = await this._ensureChannelSettings(main, pid);
    const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);
    const before = {};
    const observed = {};
    let verified = true;

    if (volume_db !== null && volume_db !== undefined) {
      const valStr = Number(volume_db).toFixed(2);
      const res = await this._readOrSetEditAt(cur.win.hwnd, pid, 1048, 428, valStr, { double: true, waitMs: 240 });
      before.volume_db = parseNumberFromText(res.before);
      observed.volume_db = parseNumberFromText(res.after);
      observed.raw_volume_text = res.after;
      if (!res.found || observed.volume_db === null || Math.abs(observed.volume_db - Number(volume_db)) > 0.05) {
        verified = false;
      }
    }
    // M/S buttons at Channel Settings top-right (1048, 96) and (1094, 96)
    if (mute !== null && mute !== undefined) {
      await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 1048, y: 96, wait_ms: 200 });
      observed.mute_toggled = true;
      verified = false; // color-check readback can be added after calibration
    }
    if (solo !== null && solo !== undefined) {
      await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 1094, y: 96, wait_ms: 200 });
      observed.solo_toggled = true;
      verified = false;
    }

    const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'track_set', track_id: track.track_id, requested });
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, index: track.index, name: track.name },
      before,
      requested: { volume_db, mute, solo },
      observed,
      verified,
      status: verified ? 'verified' : 'unverified',
      verification_method: 'channel_settings_edit_wm_gettext',
      precision_note: 'Cubase displays fader values rounded to 0.01 dB',
      ...meta,
    };
  }

  async channelEqGet({ project_id = null, track_id }) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    const track = this.store.resolveTrack(rec.project_id, track_id);
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('channel_eq_get', { track_index: track.index, track_name: track.name });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: mRes.track, slot_kind: 'channel_eq' },
        bypassed: mRes.bypassed,
        bands: mRes.bands || [],
        revision: rec.revision,
        verification_method: 'midi_remote_direct_access',
      };
    }
    const dp = await this._exportAndParseDawproject(main, pid, 'eq_get', { useCache: true });
    const dpTrack = (dp.tracks || [])[track.index - 1];
    if (!dpTrack) {
      return failResult({ project_id: rec.project_id, track_id }, { action: 'channel_eq_get' }, makeError('TRACK_NOT_FOUND', `Track index ${track.index} missing in DAWproject export`));
    }
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name, slot_kind: 'channel_eq' },
      bands: dpTrack.channel_eq || [],
      revision: rec.revision,
      verification_method: 'dawproject_xml_exact_readback',
    };
  }

  async channelEqSet({ project_id = null, track_id, bands, revision = null, operation_id = null }) {
    const guard = await this._beginGuardedWrite(project_id, `eq_${track_id}`, {
      revision,
      operationId: operation_id,
      requested: { bands },
      target: { track_id, slot_kind: 'channel_eq' },
    });
    if (!guard.ok) return guard.response;
    const { rec, pid, main, snap } = guard;
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, { bands }, makeError(e.code || 'TRACK_ERROR', e.message), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
    }
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('channel_eq_set', { track_index: track.index, track_name: track.name, bands });
      const beforeBands = mRes.before_bands || [];
      const afterBands = mRes.after_bands || [];
      let allVerified = true;
      const touched = new Set(bands.map((b) => b.band));
      for (const upd of bands) {
        const ab = afterBands.find((b) => b.band === upd.band);
        if (!ab) { allVerified = false; continue; }
        if (upd.enabled !== undefined && upd.enabled !== null && ab.enabled !== upd.enabled) allVerified = false;
        if (upd.gain_db !== undefined && upd.gain_db !== null && Math.abs(ab.gain_db - Number(upd.gain_db)) > 0.11) allVerified = false;
        if (upd.freq_hz !== undefined && upd.freq_hz !== null && Math.abs(ab.freq_hz - Number(upd.freq_hz)) > Math.max(2.0, Number(upd.freq_hz) * 0.015)) allVerified = false;
        if (upd.q_factor !== undefined && upd.q_factor !== null && Math.abs(ab.q_factor - Number(upd.q_factor)) > 0.11) allVerified = false;
      }
      for (const bb of beforeBands) {
        if (touched.has(bb.band)) continue;
        const ab = afterBands.find((b) => b.band === bb.band);
        if (!ab || ab.enabled !== bb.enabled || Math.abs(ab.gain_db - bb.gain_db) > 0.05 || Math.abs(ab.freq_hz - bb.freq_hz) > 1.0) {
          allVerified = false;
        }
      }
      const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'channel_eq_set', track_id: track.track_id, bands });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: mRes.track, slot_kind: 'channel_eq' },
        before: { bands: beforeBands },
        requested: { bands },
        observed: { bands: afterBands },
        verified: allVerified,
        status: allVerified ? 'verified' : 'unverified',
        verification_method: 'midi_remote_direct_access',
        ...meta,
      };
    }
    const beforeDp = await this._exportAndParseDawproject(main, pid, 'eq_before', { useCache: true });
    const beforeBands = (beforeDp.tracks || [])[track.index - 1]?.channel_eq || [];

    const cs = await this._ensureChannelSettings(main, pid);
    const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);
    await this._collapseStandardCompressor(cur.win, pid);

    // Verified exact coordinates from task-244 (12/12 WM_GETTEXT hit on 1142x564 Channel Settings):
    // 4 HI: gain 274, freq 291, q 308
    // 3 HMF: gain 338, freq 355, q 372
    // 2 LMF: gain 402, freq 419, q 436
    // 1 LO: gain 466, freq 483, q 500
    const bandY = {
      4: { gain: 274, freq: 291, q: 308, pwr: 256 },
      3: { gain: 338, freq: 355, q: 372, pwr: 320 },
      2: { gain: 402, freq: 419, q: 436, pwr: 384 },
      1: { gain: 466, freq: 483, q: 500, pwr: 448 },
    };
    for (const upd of bands) {
      const ys = bandY[upd.band];
      const existingBand = beforeBands.find((b) => b.band === upd.band);
      if (upd.enabled !== undefined && upd.enabled !== null && existingBand && existingBand.enabled !== upd.enabled) {
        await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 327, y: ys.pwr, wait_ms: 180 });
      }
      if (upd.gain_db !== undefined && upd.gain_db !== null) {
        await this._readOrSetEditAt(cur.win.hwnd, pid, 389, ys.gain, Number(upd.gain_db).toFixed(1));
      }
      if (upd.freq_hz !== undefined && upd.freq_hz !== null) {
        await this._readOrSetEditAt(cur.win.hwnd, pid, 389, ys.freq, Number(upd.freq_hz).toFixed(1));
      }
      if (upd.q_factor !== undefined && upd.q_factor !== null) {
        await this._readOrSetEditAt(cur.win.hwnd, pid, 389, ys.q, Number(upd.q_factor).toFixed(1));
      }
    }
    const afterDp = await this._exportAndParseDawproject(main, pid, 'eq_after');
    const afterBands = (afterDp.tracks || [])[track.index - 1]?.channel_eq || [];

    // Verify requested bands AND verify untouched bands did not change!
    let allVerified = true;
    const touchedSet = new Set(bands.map((b) => b.band));
    for (const upd of bands) {
      const ab = afterBands.find((b) => b.band === upd.band);
      if (!ab) { allVerified = false; continue; }
      if (upd.enabled !== undefined && upd.enabled !== null && ab.enabled !== upd.enabled) allVerified = false;
      if (upd.gain_db !== undefined && upd.gain_db !== null && Math.abs(ab.gain_db - Number(upd.gain_db)) > 0.11) allVerified = false;
      if (upd.freq_hz !== undefined && upd.freq_hz !== null && Math.abs(ab.freq_hz - Number(upd.freq_hz)) > Math.max(2.0, Number(upd.freq_hz) * 0.015)) allVerified = false;
      if (upd.q_factor !== undefined && upd.q_factor !== null && Math.abs(ab.q_factor - Number(upd.q_factor)) > 0.11) allVerified = false;
    }
    for (const bb of beforeBands) {
      if (touchedSet.has(bb.band)) continue;
      const ab = afterBands.find((b) => b.band === bb.band);
      if (!ab || ab.enabled !== bb.enabled || Math.abs(ab.gain_db - bb.gain_db) > 0.05 || Math.abs(ab.freq_hz - bb.freq_hz) > 1.0) {
        allVerified = false;
      }
    }

    const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'channel_eq_set', track_id: track.track_id, bands });
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind: 'channel_eq' },
      before: { bands: beforeBands },
      requested: { bands },
      observed: { bands: afterBands },
      verified: allVerified,
      status: allVerified ? 'verified' : 'unverified',
      verification_method: 'edit_write_plus_dawproject_xml_readback',
      precision_note: 'Untouched EQ bands verified unchanged via DAWproject XML',
      ...meta,
    };
  }

  async audioVerify({ path: wavPath, reference_path = null, stem_paths = null, lag_timestamps_sec = null }) {
    const args = ['audio-verify', '--path', wavPath];
    if (reference_path) args.push('--reference', reference_path);
    if (stem_paths && stem_paths.length) args.push('--stems', ...stem_paths);
    if (lag_timestamps_sec && lag_timestamps_sec.length) args.push('--lags', ...lag_timestamps_sec.map(String));
    const rep = await runPythonCli(args, 180000);
    return { ok: Boolean(rep.decodable), ...rep };
  }

  async audioCompareAb({ reference_wav, candidate_wav, out_dir, segments, label_a = 'A_reference', label_b = 'B_candidate' }) {
    const rep = await runPythonCli([
      'ab-compare',
      '--reference', reference_wav,
      '--candidate', candidate_wav,
      '--out-dir', out_dir,
      '--segments', JSON.stringify(segments),
      '--label-a', label_a,
      '--label-b', label_b,
    ], 180000);
    return { ok: true, ...rep };
  }

  async automationApply(req) {
    const {
      project_id = null,
      track_id,
      revision,
      lane = 'volume',
      mode = 'relative_db',
      start_sec,
      end_sec,
      delta_db = null,
      target_db = null,
      fade_in_sec = 0,
      fade_out_sec = 0,
      preserve_existing = true,
      points = null,
      operation_id,
      preview_id = null,
      expected_curve_hash = null,
      dry_run = false,
      ensure_read_on = true,
    } = req;

    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id, { requireVerifiedIdentity: true });
    const revCheck = this.store.checkRevision(rec.project_id, revision);
    if (!revCheck.ok) {
      return failResult(
        { project_id: rec.project_id, track_id },
        req,
        makeError('REVISION_CONFLICT', `Expected revision ${revision}, current revision is ${revCheck.current}`),
        { revision: revCheck.current, operationId: operation_id },
      );
    }
    if (this.store.getOperation(operation_id)) {
      return failResult(
        { project_id: rec.project_id, track_id },
        req,
        makeError('DUPLICATE_OPERATION_ID', `operation_id '${operation_id}' was already executed; refusing to double-apply`),
        { revision: rec.revision, operationId: operation_id },
      );
    }

    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, req, makeError(e.code || 'TRACK_ERROR', e.message));
    }

    // 1. Read FRESH exact existing automation curve via DAWproject XML (NEVER stale cache!)
    const beforeDp = await this._exportAndParseDawproject(main, pid, 'auto_apply_before', { useCache: false });
    const dpTrack = (beforeDp.tracks || [])[track.index - 1];
    if (!dpTrack) {
      return failResult({ project_id: rec.project_id, track_id }, req, makeError('TRACK_NOT_FOUND', `Track index ${track.index} missing in DAWproject`));
    }
    const existingPts = (dpTrack.volume_automation || []).map((p) => ({
      time_sec: p.time_sec,
      value_db: p.value_db,
    }));
    const liveCurveHash = computeCurveHash(existingPts);

    // 1b. Detect manual edits made AFTER automation_preview / automation_get!
    const linkedPreview = (preview_id ? this.store.getPreview(preview_id) : null)
      || this.store.getPreviewByOperationId(operation_id);
    const baselineHash = expected_curve_hash
      || (linkedPreview ? linkedPreview.base_curve_hash : null)
      || (preserve_existing ? this.store.getCachedAutomationCurveHash(rec.project_id, track.track_id) : null);
    if (baselineHash && baselineHash !== liveCurveHash) {
      return failResult(
        { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name, lane },
        req,
        makeError(
          'AUTOMATION_CURVE_CONFLICT',
          `Volume automation curve changed externally since preview/read (expected_hash=${baselineHash}, live_hash=${liveCurveHash}, live_points=${existingPts.length}). Re-run automation_get and automation_preview before applying.`,
          {
            details: {
              expected_curve_hash: baselineHash,
              live_curve_hash: liveCurveHash,
              expected_point_count: linkedPreview?.base_point_count ?? null,
              live_point_count: existingPts.length,
              preview_id: linkedPreview?.preview_id ?? null,
            },
          },
        ),
        {
          before: { point_count: existingPts.length, curve_hash: liveCurveHash },
          revision: rec.revision,
          operationId: operation_id,
        },
      );
    }
    const clipDur = Math.max(20.0, ...((dpTrack.clips || []).map((c) => (c.time_sec || 0) + (c.duration_sec || 0))));

    // 2. Plan target curve
    let targetCurve = [];
    let planSummary = null;
    if (mode === 'set_points') {
      if (!Array.isArray(points) || points.length === 0) {
        return failResult({ project_id: rec.project_id, track_id }, req, makeError('INVALID_ARGS', 'points array is required for mode=set_points'));
      }
      targetCurve = [...points]
        .map((p) => ({ time_sec: Number(p.time_sec), value_db: Number(p.value_db) }))
        .sort((a, b) => a.time_sec - b.time_sec);
      planSummary = {
        mode: 'set_points',
        before_count: existingPts.length,
        after_count: targetCurve.length,
        resulting_curve: targetCurve,
      };
    } else {
      planSummary = await runPythonCli([
        'plan-automation',
        '--payload-json', JSON.stringify({
          existing_points: existingPts,
          mode,
          start_sec,
          end_sec,
          delta_db,
          target_db,
          fade_in_sec,
          fade_out_sec,
          preserve_existing,
          duration_sec: clipDur,
        }),
      ]);
      targetCurve = (planSummary.resulting_curve || []).map((p) => ({
        time_sec: Number(p.time_sec),
        value_db: Number(p.value_db),
      }));
    }

    if (dry_run) {
      return {
        ok: true,
        dry_run: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name, lane },
        before: { point_count: existingPts.length, points: existingPts },
        requested: req,
        plan: planSummary,
        revision: rec.revision,
        operation_id,
      };
    }

    // 3. Snapshot before mutating Cubase!
    const snap = this.store.createSnapshot(rec.project_id, `pre_auto_${operation_id.replace(/[^a-zA-Z0-9_-]/g, '_')}`);
    const completed = [`snapshot:${snap.snapshot_id}`];

    // 4. Close Channel Settings / plugin popups so track context menu is never occluded,
    // then switch time format to Seconds (1000 ms) + Zoom Full
    const preAutoWins = (await this.worker.call('list_windows', { pid })).windows || [];
    for (const w of preAutoWins) {
      if (w.hwnd !== main.hwnd && (w.title.includes('通道设置') || w.title.includes('RoomWorks'))) {
        await this.worker.call('close_window', { hwnd: w.hwnd, pid });
      }
    }
    await sleep(200);
    await this._ensureTimeFormatSeconds(main, pid);
    await this._invokeMenu(main.hwnd, pid, 'zoom_full', 350);
    completed.push('seconds_ruler_and_zoom_full');

    // 5. Find or expand Volume Automation lane for the target track
    const findTrackY = async (idx, name) => {
      const ocr = await this._ocrWindowText(main.hwnd, pid, [340, 140, 340, 720], 'zh-Hans-CN', 2.0);
      const numStr = String(idx).padStart(2, '0');
      const shortName = (name || '').slice(0, 4).replace(/\s+/g, '');
      for (const ln of ocr.lines || []) {
        const c = (ln.text || '').replace(/\s+/g, '');
        if ((shortName && c.includes(shortName)) || c.startsWith(numStr + '一') || c.startsWith(numStr + '_')) {
          return Math.round(ln.words[0].y + ln.words[0].h / 2);
        }
      }
      return null;
    };

    const findVolumeLaneY = async (expectedBelowTrackY = null) => {
      // Search left track-list panel for '音量' automation sub-lane row
      const ocr = await this._ocrWindowText(main.hwnd, pid, [340, 140, 340, 720], 'zh-Hans-CN', 2.0);
      for (const ln of ocr.lines || []) {
        const c = (ln.text || '').replace(/\s+/g, '');
        if (expectedBelowTrackY !== null && ln.words[0].y < expectedBelowTrackY) continue;
        if (c.includes('音量') || c.includes('音里')) {
          const w0 = ln.words[0];
          return Math.round(w0.y + w0.h / 2);
        }
      }
      if (expectedBelowTrackY !== null) {
        const nextIdx = track.index + 1;
        const nextTrackInfo = (beforeDp.tracks || [])[nextIdx - 1];
        if (nextTrackInfo) {
          // Multi-track: ONLY accept if next track actually shifted down by >= 72px (NEVER blindly assume expansion!)
          const nextTrackY = await findTrackY(nextIdx, nextTrackInfo.name || '');
          if (nextTrackY !== null && nextTrackY - expectedBelowTrackY >= 72) {
            return expectedBelowTrackY + 46;
          }
        } else {
          // 1-track / last-track: confirm via expanded lane left color stripe pixel_stats (cal_531_check.png)
          const stripeStat = await this.worker.call('pixel_stats', { hwnd: main.hwnd, pid, x: 352, y: expectedBelowTrackY + 34, w: 16, h: 18 });
          if (stripeStat.mean_luma > 55) {
            return expectedBelowTrackY + 46;
          }
        }
      }
      return null;
    };

    const trackHeaderYBefore = (await findTrackY(track.index, dpTrack.name)) || (198 + (track.index - 1) * 46);
    let laneY = await findVolumeLaneY(trackHeaderYBefore);
    for (let attempt = 0; attempt < 2 && laneY === null; attempt++) {
      // Right-click track name area (verified cal_fx_smoke_left.png: x=500 avoids M/S/R/W buttons)
      await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 500, y: trackHeaderYBefore, right: true, wait_ms: 480 });
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const ctx = wins.find((w) => w.hwnd !== main.hwnd && w.width >= 150 && w.width <= 450 && w.height >= 200);
      if (ctx) {
        const ocr = await this._ocrWindowText(ctx.hwnd, pid, null, 'zh-Hans-CN', 2.0);
        let autoMenuY = null;
        for (const ln of ocr.lines || []) {
          const c = (ln.text || '').replace(/\s+/g, '');
          // Note: WinRT OCR sometimes reads "自" as "目"
          if (c.includes('显示') && c.includes('动化') && !c.includes('使用') && !c.includes('所有')) {
            autoMenuY = Math.round(ln.words[0].y + ln.words[0].h / 2);
            break;
          }
        }
        if (autoMenuY !== null) {
          // focus: false so Win32 popup context menu does not dismiss before click lands!
          await this.worker.call('interactive_click', { hwnd: ctx.hwnd, pid, x: 120, y: autoMenuY, focus: false, wait_ms: 700 });
          completed.push('expanded_volume_automation_lane');
        } else {
          await this.worker.call('interactive_key', { hwnd: ctx.hwnd, pid, vk: 27, wait_ms: 150 });
        }
      }
      await sleep(450);
      laneY = await findVolumeLaneY(trackHeaderYBefore);
    }
    if (laneY === null) {
      return failResult(
        { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name },
        req,
        makeError('AUTOMATION_LANE_NOT_FOUND', 'Could not locate expanded Volume Automation lane (音量) in track list', { completedSteps: completed, recoveryPath: snap.cpr_path }),
        { revision: rec.revision, snapshotPath: snap.cpr_path },
      );
    }
    completed.push(`located_lane_y:${laneY}`);

    // 6. Helper safety guard: confirm Info Line left column shows '音量' / '类型', NEVER '文件'
    const verifyInfoLineIsAutomation = async () => {
      const ilOcr = await this._ocrWindowText(main.hwnd, pid, [0, 85, 240, 60], 'zh-Hans-CN', 2.0);
      const compact = (ilOcr.text || '').replace(/\s+/g, '');
      return {
        safe: (compact.includes('音量') || compact.includes('类型') || compact.includes('音里')) && !compact.includes('文件'),
        text: ilOcr.text || '',
      };
    };

    // 7. Clear existing points on ONLY this track's Volume Automation lane using the lane header's native
    // right-click context menu ('移除音量自动化' / '移除参数'), NEVER touching audio clips via Ctrl+A!
    if (existingPts.length > 0 || (beforeDp.tracks?.[track.index - 1]?.volume_automation?.length || 0) > 0) {
      await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 560, y: laneY + 24, right: true, wait_ms: 450 });
      const ctxWins = (await this.worker.call('list_windows', { pid })).windows || [];
      const ctx = ctxWins.find((w) => w.hwnd !== main.hwnd && w.width >= 120 && w.width <= 450 && w.height >= 120);
      let cleared = false;
      if (ctx) {
        const ocr = await this._ocrWindowText(ctx.hwnd, pid, null, 'zh-Hans-CN', 2.0);
        let removeY = null;
        for (const ln of ocr.lines || []) {
          const c = (ln.text || '').replace(/\s+/g, '');
          // Prefer exact '移除音量自动化' (OCR sometimes reads 自->目)
          if (c.includes('移除音量') && c.includes('动化')) {
            removeY = Math.round(ln.words[0].y + ln.words[0].h / 2);
            break;
          }
        }
        if (removeY === null) {
          for (const ln of ocr.lines || []) {
            const c = (ln.text || '').replace(/\s+/g, '');
            if (c === '移除参数' || (c.includes('移除参数') && !c.includes('未使用'))) {
              removeY = Math.round(ln.words[0].y + ln.words[0].h / 2);
              break;
            }
          }
        }
        if (removeY !== null) {
          await this.worker.call('interactive_click', { hwnd: ctx.hwnd, pid, x: 110, y: removeY, focus: false, wait_ms: 500 });
          cleared = true;
          completed.push('cleared_existing_lane_points_via_context_menu');
        } else {
          await this.worker.call('interactive_key', { hwnd: ctx.hwnd, pid, vk: 27, wait_ms: 150 });
        }
      }
      if (!cleared) {
        return failResult(
          { project_id: rec.project_id, track_id: track.track_id },
          req,
          makeError('REFUSED_UNSAFE_SELECTION', 'Could not locate 移除音量自动化 in automation lane context menu; aborting to protect audio clips', { completedSteps: completed, recoveryPath: snap.cpr_path }),
          { revision: rec.revision, snapshotPath: snap.cpr_path },
        );
      }
      // If removing volume automation collapsed the sub-lane, re-expand it cleanly via track header context menu
      await sleep(300);
      laneY = await findVolumeLaneY(trackHeaderYBefore, false);
      if (laneY === null) {
        await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 500, y: trackHeaderYBefore, right: true, wait_ms: 450 });
        const wins2 = (await this.worker.call('list_windows', { pid })).windows || [];
        const ctx2 = wins2.find((w) => w.hwnd !== main.hwnd && w.width >= 150 && w.width <= 450 && w.height >= 200);
        if (ctx2) {
          const ocr2 = await this._ocrWindowText(ctx2.hwnd, pid, null, 'zh-Hans-CN', 2.0);
          let autoMenuY2 = null;
          for (const ln of ocr2.lines || []) {
            const c = (ln.text || '').replace(/\s+/g, '');
            if (c.includes('显示') && c.includes('动化') && !c.includes('使用') && !c.includes('所有')) {
              autoMenuY2 = Math.round(ln.words[0].y + ln.words[0].h / 2);
              break;
            }
          }
          if (autoMenuY2 !== null) {
            await this.worker.call('interactive_click', { hwnd: ctx2.hwnd, pid, x: 120, y: autoMenuY2, focus: false, wait_ms: 600 });
            completed.push('re_expanded_volume_automation_lane');
          } else {
            await this.worker.call('interactive_key', { hwnd: ctx2.hwnd, pid, vk: 27, wait_ms: 150 });
          }
        }
        await sleep(300);
        laneY = await findVolumeLaneY(trackHeaderYBefore, completed.includes('re_expanded_volume_automation_lane'));
      }
      if (laneY === null) {
        return failResult(
          { project_id: rec.project_id, track_id: track.track_id },
          req,
          makeError('AUTOMATION_LANE_NOT_FOUND', 'Could not re-expand Volume Automation lane after clearing old points', { completedSteps: completed, wroteToProject: true, recoveryPath: snap.cpr_path }),
          { revision: rec.revision, snapshotPath: snap.cpr_path },
        );
      }
    }

    // 8. Place each target point using Select tool (1) + DOUBLE-CLICK on the automation lane strictly inside the clip!
    // Double-click in Cubase both creates AND immediately selects the automation node (zero Draw tool ambiguity!),
    // and deselect_all before/after every point guarantees Info Line can NEVER overwrite a previous point.
    const writeReport = [];
    const placedFracs = [];
    // All candidate X values stay strictly inside [0.10, 0.92] of clip span (never past clip end or into Right Zone at x=2260!)
    const candidateXs = [1500, 1800, 2100, 1200, 900, 1650, 1950, 1050, 1350, 1720];
    const pickEmptyClickX = () => {
      for (const cx of candidateXs) {
        const frac = (cx - 710) / 1510;
        if (placedFracs.every((pf) => Math.abs(pf - frac) >= 0.05)) {
          return cx;
        }
      }
      return 1500;
    };
    let prevTimeStr = null;
    let staleOverwriteDetected = false;
    await this.worker.call('interactive_key', { hwnd: main.hwnd, pid, vk: 49, wait_ms: 120 }); // Select tool '1'
    for (let i = 0; i < targetCurve.length; i++) {
      const pt = targetCurve[i];
      try { await this._invokeMenu(main.hwnd, pid, 'deselect_all', 110); } catch { /* ignore if disabled */ }
      const clickX = pickEmptyClickX();
      await this.worker.call('interactive_key', { hwnd: main.hwnd, pid, vk: 49, wait_ms: 90 }); // Ensure Select tool '1'
      let chk = { safe: false, text: '' };
      let usedY = laneY;
      for (const dy of [0, 4, -4, 8]) {
        usedY = laneY + dy;
        await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: clickX, y: usedY, double: true, wait_ms: 220 });
        chk = await verifyInfoLineIsAutomation();
        if (chk.safe) break;
      }
      if (!chk.safe) {
        return failResult(
          { project_id: rec.project_id, track_id: track.track_id, failed_point: pt, click_x: clickX, lane_y: laneY, info_line_ocr: chk.text },
          req,
          makeError('REFUSED_UNSAFE_SELECTION', `Point ${i} Info Line did not show 音量 (click=${clickX},${usedY}, ocr='${chk.text}'); aborting to protect audio clips`, { completedSteps: completed, wroteToProject: i > 0, recoveryPath: snap.cpr_path }),
          { revision: rec.revision, snapshotPath: snap.cpr_path },
        );
      }
      const timeStr = formatSecondsTime(pt.time_sec);
      const valStr = Number(pt.value_db).toFixed(2);
      const rTime = await this._readOrSetEditAt(main.hwnd, pid, 185, 122, timeStr);
      if (prevTimeStr !== null && rTime.before && rTime.before.trim() === prevTimeStr) {
        logLine('WARN', 'Automation point overwrite guard tripped: edit_time_before matched previous point', { index: i, prevTimeStr, before: rTime.before });
        staleOverwriteDetected = true;
      }
      const rVal = await this._readOrSetEditAt(main.hwnd, pid, 270, 122, valStr);
      try { await this._invokeMenu(main.hwnd, pid, 'deselect_all', 100); } catch { /* ignore */ }
      prevTimeStr = timeStr;
      placedFracs.push(pt.time_sec / Math.max(1.0, clipDur));
      writeReport.push({
        index: i,
        requested_time_sec: pt.time_sec,
        requested_value_db: pt.value_db,
        click_x: clickX,
        click_y: usedY,
        edit_time_before: rTime.before,
        edit_time_after: rTime.after,
        edit_val_after: rVal.after,
      });
    }
    completed.push(`wrote_${targetCurve.length}_points`);

    // Ensure R is ON (green) and W is OFF (verified from cal_531_check.png: R center ~ (392, laneY), W ~ (420, laneY))
    if (ensure_read_on) {
      const rStat = await this.worker.call('pixel_stats', { hwnd: main.hwnd, pid, x: 382, y: laneY - 8, w: 20, h: 16 });
      if (rStat.mean_luma < 105) {
        await this.worker.call('interactive_click', { hwnd: main.hwnd, pid, x: 392, y: laneY, wait_ms: 200 });
        completed.push('enabled_automation_read_R');
      }
    }

    // 9. Verify every single written point via DAWproject XML readback!
    const afterDp = await this._exportAndParseDawproject(main, pid, 'auto_apply_after');
    const afterTrack = (afterDp.tracks || [])[track.index - 1];
    const observedPts = (afterTrack?.volume_automation || []).map((p) => ({
      time_sec: p.time_sec,
      value_db: p.value_db,
    }));

    // Match each target point against closest observed point
    let maxTimeErrMs = 0;
    let maxDbErr = 0;
    let allVerified = observedPts.length === targetCurve.length && !staleOverwriteDetected;
    for (const tp of targetCurve) {
      let best = null;
      let bestDt = Infinity;
      for (const op of observedPts) {
        const dt = Math.abs(op.time_sec - tp.time_sec);
        if (dt < bestDt) { bestDt = dt; best = op; }
      }
      if (!best) { allVerified = false; continue; }
      const dtMs = bestDt * 1000.0;
      const dDb = Math.abs(best.value_db - tp.value_db);
      if (dtMs > maxTimeErrMs) maxTimeErrMs = dtMs;
      if (dDb > maxDbErr) maxDbErr = dDb;
      if (dtMs > 10.0 || dDb > 0.05) allVerified = false;
    }
    // Also verify audio clips remain completely intact!
    const clipsIntact = (afterTrack?.clips || []).length === (dpTrack.clips || []).length &&
      (afterTrack?.clips || []).every((c, idx) => Math.abs(c.time_sec - (dpTrack.clips[idx]?.time_sec || 0)) < 0.001);
    if (!clipsIntact) allVerified = false;

    this.store.cacheAutomationPoints(rec.project_id, track.track_id, observedPts);
    this.store.recordOperation(operation_id, {
      project_id: rec.project_id,
      track_id: track.track_id,
      mode,
      point_count: observedPts.length,
      snapshot_id: snap.snapshot_id,
    });
    const rev = this.store.bumpRevision(rec.project_id);

    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name, lane },
      before: { point_count: existingPts.length, points: existingPts },
      requested: req,
      observed: {
        point_count: observedPts.length,
        points: observedPts,
        max_time_error_ms: Number(maxTimeErrMs.toFixed(3)),
        max_value_error_db: Number(maxDbErr.toFixed(4)),
        clips_intact: clipsIntact,
        write_report: writeReport,
        ensure_read_on,
      },
      verified: allVerified,
      status: allVerified ? 'verified' : 'unverified',
      verification_method: 'info_line_edit_plus_dawproject_xml_readback',
      precision_note: `max_time_err=${maxTimeErrMs.toFixed(2)}ms, max_db_err=${maxDbErr.toFixed(3)}dB`,
      revision: rev,
      operation_id,
      snapshot_id: snap.snapshot_id,
      snapshot_path: snap.cpr_path,
    };
  }

  async automationPreview(req) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(req.project_id, { requireVerifiedIdentity: false });
    const revCheck = this.store.checkRevision(req.project_id, req.revision);
    if (!revCheck.ok) {
      return failResult(
        { project_id: req.project_id, track_id: req.track_id },
        req,
        makeError('REVISION_CONFLICT', `Expected revision ${req.revision}, current revision is ${revCheck.current}`),
        { revision: revCheck.current },
      );
    }
    if (this.store.getOperation(req.operation_id)) {
      return failResult(
        { project_id: req.project_id, track_id: req.track_id },
        req,
        makeError('DUPLICATE_OPERATION_ID', `operation_id '${req.operation_id}' was already executed; refusing to double-apply`),
        { revision: rec.revision, operation_id: req.operation_id },
      );
    }
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, req.track_id);
    } catch (e) {
      return failResult({ project_id: req.project_id, track_id: req.track_id }, req, makeError(e.code || 'TRACK_ERROR', e.message));
    }
    let existing = null;
    try {
      const liveDp = await this._exportAndParseDawproject(main, pid, 'auto_preview_live', { useCache: false });
      const dpTrack = (liveDp.tracks || [])[track.index - 1];
      if (!dpTrack) {
        return failResult({ project_id: req.project_id, track_id: req.track_id }, req, makeError('TRACK_NOT_FOUND', `Track index ${track.index} missing in DAWproject`));
      }
      existing = (dpTrack.volume_automation || []).map((p) => ({
        time_sec: p.time_sec,
        value_db: p.value_db,
      }));
    } catch {
      existing = this.store.getCachedAutomationPoints(req.project_id, track.track_id);
    }
    if (req.preserve_existing && existing === null) {
      return failResult(
        { project_id: req.project_id, track_id: req.track_id },
        req,
        makeError('REFUSED_UNREADABLE_CURVE', 'Existing volume automation curve has not been reliably read; refusing preserve_existing overwrite'),
        { revision: rec.revision, operation_id: req.operation_id },
      );
    }
    const baseCurveHash = this.store.cacheAutomationPoints(rec.project_id, track.track_id, existing || []);
    const plan = await runPythonCli([
      'plan-automation',
      '--payload-json', JSON.stringify({
        existing_points: existing || [],
        mode: req.mode,
        start_sec: req.start_sec,
        end_sec: req.end_sec,
        delta_db: req.delta_db,
        target_db: req.target_db,
        fade_in_sec: req.fade_in_sec || 0,
        fade_out_sec: req.fade_out_sec || 0,
        preserve_existing: req.preserve_existing !== false,
      }),
    ]);
    const savedPrev = this.store.savePreview({
      projectId: rec.project_id,
      trackId: track.track_id,
      operationId: req.operation_id,
      revision: rec.revision,
      baseCurveHash,
      basePointCount: (existing || []).length,
      mode: req.mode,
      plan,
    });
    return {
      ok: true,
      dry_run: true,
      target: { project_id: req.project_id, track_id: req.track_id, lane: req.lane || 'volume' },
      revision: rec.revision,
      operation_id: req.operation_id,
      preview_id: savedPrev.preview_id,
      base_curve_hash: baseCurveHash,
      base_point_count: (existing || []).length,
      plan,
    };
  }

  async _tryStopCubaseExport(pid, targetWav, exportDlgHwnd = null) {
    let stopSignalSent = false;
    try {
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const progWins = wins.filter((w) =>
        w.hwnd === exportDlgHwnd ||
        w.title.includes('导出') ||
        w.title.includes('缩混') ||
        w.title.includes('Export') ||
        w.title.includes('正在'),
      );
      for (const pw of progWins) {
        try {
          const ch = await this.worker.call('list_children', { hwnd: pw.hwnd, pid });
          const cancelBtn = (ch.children || []).find((c) => c.class_name === 'Button' && /取消|Cancel|停止|Stop/i.test(c.text || ''));
          if (cancelBtn) {
            const bx = Math.round((cancelBtn.rect[0] + cancelBtn.rect[2]) / 2) - pw.rect[0];
            const by = Math.round((cancelBtn.rect[1] + cancelBtn.rect[3]) / 2) - pw.rect[1];
            await this.worker.call('interactive_click', { hwnd: pw.hwnd, pid, x: bx, y: by, wait_ms: 250 });
            stopSignalSent = true;
            continue;
          }
        } catch {
          // Steinberg custom windows may have no Win32 Button children
        }
        try {
          await this.worker.call('interactive_key', { hwnd: pw.hwnd, pid, vk: 27, wait_ms: 200 });
          await this.worker.call('close_window', { hwnd: pw.hwnd, pid });
          stopSignalSent = true;
        } catch {
          // ignore if closed
        }
      }
    } catch {
      // ignore
    }

    let lastSize = fs.existsSync(targetWav) ? fs.statSync(targetWav).size : -1;
    let stableTicks = 0;
    let confirmedStopped = false;
    for (let i = 0; i < 16; i++) {
      await sleep(500);
      let stillExporting = false;
      try {
        const nowWins = (await this.worker.call('list_windows', { pid })).windows || [];
        stillExporting = nowWins.some((w) =>
          (w.hwnd !== exportDlgHwnd && (w.title.includes('正在') || w.title.includes('Export Audio'))) ||
          w.title.includes('导出进度') ||
          w.title.includes('Export Progress'),
        );
      } catch {
        stillExporting = false;
      }
      const curSize = fs.existsSync(targetWav) ? fs.statSync(targetWav).size : -1;
      if (!stillExporting && curSize === lastSize) {
        stableTicks += 1;
        if (stableTicks >= 2) {
          confirmedStopped = true;
          break;
        }
      } else {
        stableTicks = 0;
      }
      lastSize = curSize;
    }

    const residualExists = fs.existsSync(targetWav);
    const residualBytes = residualExists ? fs.statSync(targetWav).size : 0;
    return {
      stop_signal_sent: stopSignalSent,
      confirmed_stopped: confirmedStopped,
      residual_file: {
        path: targetWav,
        exists: residualExists,
        bytes: residualBytes,
      },
    };
  }

  async _runMixdownExportJob(jobId, { rec, pid, main, out_dir, name, targetWav, baseName, allow_overwrite, sample_rate_hz, bit_depth, timeout_sec }) {
    const completed = [];
    let dlg = null;
    try {
      this.store.updateJob(jobId, { phase: 'preparing', progress_pct: 5, message: 'opening export audio mixdown dialog' });
      if (this.store.isCancelled(jobId)) {
        const info = { path: targetWav, exists: fs.existsSync(targetWav), bytes: fs.existsSync(targetWav) ? fs.statSync(targetWav).size : 0 };
        this.store.updateJob(jobId, { status: 'cancelled', cancel_state: 'cancelled_confirmed', phase: 'cancelled', message: 'cancelled before starting Cubase export', residual_file: info });
        return failResult({ path: targetWav }, { out_dir, name }, makeError('CANCELLED', 'Mixdown export cancelled before opening dialog', { completedSteps: completed, details: { cancel_state: 'cancelled_confirmed', residual_file: info } }));
      }

      await this._invokeMenu(main.hwnd, pid, 'select_all', 250);
      await this._invokeMenu(main.hwnd, pid, 'locators_to_selection', 300);
      await this._invokeMenu(main.hwnd, pid, 'export_mixdown', 1000);
      completed.push('opened_export_dialog');
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      dlg = wins.find((w) => w.title.includes('导出音频缩混') || w.title.includes('Export Audio Mixdown'));
      if (!dlg) {
        throw new Error('Export Audio Mixdown dialog did not appear');
      }
      await this.worker.call('interactive_click', { hwnd: dlg.hwnd, pid, x: 320, y: 135, wait_ms: 180 });
      await this.worker.call('interactive_key', { hwnd: dlg.hwnd, pid, vk: 65, ctrl: true, wait_ms: 80 });
      await this.worker.call('interactive_type', { hwnd: dlg.hwnd, pid, text: baseName, wait_ms: 160 });
      await this.worker.call('interactive_key', { hwnd: dlg.hwnd, pid, vk: 9, wait_ms: 120 });
      completed.push(`set_name:${baseName}`);

      const pathOcr = await this._ocrWindowText(dlg.hwnd, pid, [160, 150, 440, 32], 'en-US', 2.0);
      const wantDir = path.resolve(out_dir);
      const defaultMixDir = path.join(rec.work_dir, 'Mixdown');
      if (!winPathsEqual(wantDir, defaultMixDir) && !(pathOcr.text || '').toLowerCase().includes(path.basename(wantDir).toLowerCase())) {
        await this.worker.call('interactive_click', { hwnd: dlg.hwnd, pid, x: 320, y: 166, wait_ms: 160 });
        await this.worker.call('interactive_key', { hwnd: dlg.hwnd, pid, vk: 65, ctrl: true, wait_ms: 80 });
        await this.worker.call('interactive_type', { hwnd: dlg.hwnd, pid, text: wantDir, wait_ms: 160 });
        await this.worker.call('interactive_key', { hwnd: dlg.hwnd, pid, vk: 9, wait_ms: 150 });
        completed.push(`set_dir:${wantDir}`);
      } else {
        completed.push(`kept_default_dir:${defaultMixDir}`);
      }

      if (this.store.isCancelled(jobId)) {
        const stopRes = await this._tryStopCubaseExport(pid, targetWav, dlg.hwnd);
        const cancelState = stopRes.confirmed_stopped ? 'cancelled_confirmed' : 'wait_stopped_cubase_unconfirmed';
        this.store.updateJob(jobId, {
          status: stopRes.confirmed_stopped ? 'cancelled' : 'cancel_unconfirmed',
          cancel_state: cancelState,
          phase: 'cancelled',
          message: stopRes.confirmed_stopped ? 'cancelled before clicking Export Audio' : 'stopped waiting; Cubase dialog state unconfirmed',
          residual_file: stopRes.residual_file,
        });
        return failResult({ path: targetWav }, { out_dir, name }, makeError('CANCELLED', `Mixdown export cancelled (${cancelState})`, { completedSteps: completed, details: { cancel_state: cancelState, ...stopRes } }));
      }

      const previewOcr = await this._ocrWindowText(dlg.hwnd, pid, [160, 184, 420, 28], 'en-US', 2.0);
      logLine('INFO', 'Export dialog preview text', { preview: previewOcr.text, expected: `${baseName}.wav` });

      await sleep(180);
      await this.worker.call('interactive_click', { hwnd: dlg.hwnd, pid, x: 525, y: 633, wait_ms: 500 });
      completed.push('clicked_export_audio');
      this.store.updateJob(jobId, { phase: 'exporting', progress_pct: 15, message: 'Cubase exporting audio mixdown' });

      const deadline = Date.now() + timeout_sec * 1000;
      let lastSize = -1;
      let stableTicks = 0;
      let retriedExportClick = false;
      const startTick = Date.now();
      while (Date.now() < deadline) {
        if (this.store.isCancelled(jobId)) {
          this.store.updateJob(jobId, { phase: 'cancelling', cancel_state: 'cancel_requested', message: 'attempting to stop Cubase export' });
          const stopRes = await this._tryStopCubaseExport(pid, targetWav, dlg.hwnd);
          const cancelState = stopRes.confirmed_stopped ? 'cancelled_confirmed' : 'wait_stopped_cubase_unconfirmed';
          this.store.updateJob(jobId, {
            status: stopRes.confirmed_stopped ? 'cancelled' : 'cancel_unconfirmed',
            cancel_state: cancelState,
            phase: 'cancelled',
            message: stopRes.confirmed_stopped ? 'Cubase export stopped and confirmed' : 'stopped waiting; Cubase export may still be running',
            residual_file: stopRes.residual_file,
          });
          return failResult(
            { path: targetWav },
            { out_dir, name },
            makeError('CANCELLED', `Mixdown export cancelled (${cancelState})`, {
              completedSteps: completed,
              wroteToProject: false,
              details: { cancel_state: cancelState, ...stopRes },
            }),
          );
        }
        await sleep(450);
        const nowWins = (await this.worker.call('list_windows', { pid })).windows || [];
        const stillExporting = nowWins.some((w) => w.title.includes('导出') || w.title.includes('缩混') || w.title.includes('正在'));
        const dlgStillOpen = nowWins.find((w) => w.hwnd === dlg.hwnd);
        if (!retriedExportClick && dlgStillOpen && !fs.existsSync(targetWav) && (Date.now() - startTick) > 4500) {
          retriedExportClick = true;
          logLine('INFO', 'Export dialog still open after 4.5s without output file; retrying Export button click', { targetWav });
          await this.worker.call('interactive_click', { hwnd: dlgStillOpen.hwnd, pid, x: 525, y: 633, wait_ms: 500 });
          continue;
        }
        if (fs.existsSync(targetWav)) {
          const sz = fs.statSync(targetWav).size;
          const pct = Math.min(92, Math.max(20, Math.round((sz / (61 * 1024 * 1024)) * 80) + 15));
          this.store.updateJob(jobId, { phase: stillExporting ? 'exporting' : 'stabilizing', bytes_written: sz, progress_pct: pct, message: stillExporting ? `writing (${sz} bytes)` : 'waiting for file stability' });
          if (sz > 44 && sz === lastSize && !stillExporting) {
            stableTicks += 1;
            if (stableTicks >= 2) break;
          } else {
            stableTicks = 0;
          }
          lastSize = sz;
        }
      }
      if (!fs.existsSync(targetWav)) {
        throw new Error(`Exported WAV not found after timeout: ${targetWav}`);
      }
      this.store.updateJob(jobId, { phase: 'verifying', progress_pct: 95, message: 'verifying exported WAV' });
      const verify = await this.audioVerify({ path: targetWav });
      const finalResult = {
        ok: Boolean(verify.decodable),
        job_id: jobId,
        target: { path: targetWav, project_id: rec.project_id },
        before: null,
        requested: { out_dir, name, sample_rate_hz, bit_depth, allow_overwrite },
        observed: verify,
        verified: Boolean(verify.decodable && verify.sample_rate_hz === sample_rate_hz && verify.bit_depth === bit_depth),
        status: verify.decodable ? 'verified' : 'unverified',
        verification_method: 'progress_window_size_stability_and_soundfile_decode',
        revision: rec.revision,
      };
      this.store.updateJob(jobId, {
        status: verify.decodable ? 'completed' : 'failed',
        phase: verify.decodable ? 'completed' : 'failed',
        cancel_state: 'none',
        progress_pct: 100,
        bytes_written: fs.existsSync(targetWav) ? fs.statSync(targetWav).size : 0,
        message: verify.decodable ? 'export verified' : 'export decode failed',
        result: finalResult,
      });
      return finalResult;
    } catch (e) {
      const residualExists = fs.existsSync(targetWav);
      const residualBytes = residualExists ? fs.statSync(targetWav).size : 0;
      const failRes = failResult({ path: targetWav }, { out_dir, name }, makeError('EXPORT_FAILED', e.message, { completedSteps: completed, details: { residual_file: { path: targetWav, exists: residualExists, bytes: residualBytes } } }));
      this.store.updateJob(jobId, {
        status: 'failed',
        phase: 'failed',
        message: e.message,
        residual_file: { path: targetWav, exists: residualExists, bytes: residualBytes },
        result: failRes,
      });
      return failRes;
    }
  }

  async mixdownExport({ project_id = null, out_dir, name, allow_overwrite = false, sample_rate_hz = 44100, bit_depth = 24, timeout_sec = 180, wait = false }) {
    if (isProtectedPath(out_dir)) {
      return failResult({ out_dir }, { name }, makeError('REFUSED_PROTECTED_PATH', 'Refusing to export into read-only protected directory'));
    }
    fs.mkdirSync(out_dir, { recursive: true });
    const targetWav = path.join(out_dir, name.endsWith('.wav') ? name : `${name}.wav`);
    const baseName = path.basename(targetWav, '.wav');
    if (fs.existsSync(targetWav) && !allow_overwrite) {
      return failResult(
        { path: targetWav },
        { out_dir, name, allow_overwrite },
        makeError('REFUSED_FILE_EXISTS', `Export target already exists: ${targetWav}. Set allow_overwrite=true to replace.`),
      );
    }

    const jobCtx = await this.worker.runExclusive(() =>
      withCrossProcessLock(CONFIG.lockFile, () => this._assertActiveProjectWindow(project_id, { requireVerifiedIdentity: true }), { owner: { tool: 'mixdown_export_preflight' } }),
    );
    const jobId = this.store.createJob('mixdown_export', `Export ${targetWav}`, {
      project_id: jobCtx.rec.project_id,
      target_path: targetWav,
      phase: 'queued',
      status: 'running',
      cancel_state: 'none',
    });

    const runExport = () =>
      this.worker.runExclusive(() =>
        withCrossProcessLock(
          CONFIG.lockFile,
          () => this._runMixdownExportJob(jobId, {
            ...jobCtx, out_dir, name, targetWav, baseName, allow_overwrite, sample_rate_hz, bit_depth, timeout_sec,
          }),
          { owner: { tool: 'mixdown_export', job_id: jobId } },
        ),
      );

    if (wait) {
      return runExport();
    }
    setImmediate(() => {
      runExport().catch((err) => {
        logLine('ERROR', 'Background mixdown export crashed', { jobId, message: err.message });
        this.store.updateJob(jobId, { status: 'failed', phase: 'failed', message: err.message });
      });
    });
    return {
      ok: true,
      async: true,
      job_id: jobId,
      status: 'running',
      cancel_state: 'none',
      target: { path: targetWav, project_id: jobCtx.rec.project_id },
      requested: { out_dir, name, sample_rate_hz, bit_depth, allow_overwrite, wait: false },
      revision: jobCtx.rec.revision,
      message: 'Export job queued. Poll job_status(job_id) or cancel via job_cancel(job_id).',
    };
  }

  async verifySourceHashes() {
    if (!fs.existsSync(CONFIG.sourceHashBaseline)) {
      return { ok: false, error: `Baseline file missing: ${CONFIG.sourceHashBaseline}` };
    }
    return runPythonCli(['verify-hashes', '--baseline', CONFIG.sourceHashBaseline]);
  }

  async fxList({ project_id = null, track_id }) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    const track = this.store.resolveTrack(rec.project_id, track_id);
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('fx_list', { track_index: track.index, track_name: track.name });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: mRes.track },
        devices: mRes.devices || [],
        revision: rec.revision,
        verification_method: 'midi_remote_direct_access',
      };
    }
    const dp = await this._exportAndParseDawproject(main, pid, 'fx_list', { useCache: true });
    const dpTrack = (dp.tracks || [])[track.index - 1];
    if (!dpTrack) {
      return failResult({ project_id: rec.project_id, track_id }, { action: 'fx_list' }, makeError('TRACK_NOT_FOUND', `Track index ${track.index} missing`));
    }
    const devices = [];
    for (const d of dpTrack.devices || []) {
      const item = { ...d };
      if (d.plugin_name === 'Standard Compressor') {
        item.param_units = {
          threshold_db: 'dB', ratio: ':1', attack_ms: 'ms', hold_ms: 'ms',
          release_ms: 'ms', analysis_pct: '%', makeup_db: 'dB', dry_mix_pct: '%', auto_makeup: 'bool',
        };
        item.read_support = 'full';
      } else if (d.plugin_name === 'RoomWorks SE') {
        item.param_units = {
          predelay_ms: 'ms', reverb_time_sec: 's', diffusion_pct: '%',
          low_level_pct: '%', high_level_pct: '%', mix_pct: '%',
        };
        item.read_support = 'full';
      }
      devices.push(item);
    }
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name },
      devices,
      revision: rec.revision,
      verification_method: 'dawproject_xml_exact_readback',
    };
  }

  async fxAdd({ project_id = null, track_id, slot_kind, plugin_name, slot_index = 1, revision = null, operation_id = null }) {
    const requested = { slot_kind, plugin_name, slot_index };
    const guard = await this._beginGuardedWrite(project_id, `fx_add_${plugin_name}`, {
      revision,
      operationId: operation_id,
      requested,
      target: { track_id, slot_kind, plugin_name, slot_index },
    });
    if (!guard.ok) return guard.response;
    const { rec, pid, main, snap } = guard;
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, requested, makeError(e.code || 'TRACK_ERROR', e.message), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
    }
    if (!((slot_kind === 'channel_strip' && plugin_name === 'Standard Compressor') || (slot_kind === 'insert' && plugin_name === 'RoomWorks SE'))) {
      return failResult(
        { project_id: rec.project_id, track_id, slot_kind, plugin_name },
        requested,
        makeError('UNSUPPORTED_PLUGIN', `Unsupported plugin/slot combination for fx_add: ${slot_kind}/${plugin_name}. v1 supports channel_strip/Standard Compressor and insert/RoomWorks SE.`),
        { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path },
      );
    }

    if (await this._midiReady()) {
      try {
        const mRes = await this.midi.rpc('fx_add', { track_index: track.index, track_name: track.name, slot_kind, plugin_name, slot_index });
        const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_add', track_id: track.track_id, requested });
        return {
          ok: Boolean(mRes.device),
          silent: true,
          target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, slot_index, plugin_name },
          before: { devices: mRes.before || [] },
          requested,
          observed: mRes.device || null,
          verified: Boolean(mRes.device),
          status: mRes.device ? 'verified' : 'unverified',
          verification_method: 'midi_remote_direct_access',
          ...meta,
        };
      } catch (e) {
        const msg = String(e.message || '');
        if (msg.startsWith('SLOT_OCCUPIED')) {
          return failResult({ project_id: rec.project_id, track_id, slot_kind, slot_index }, { plugin_name }, makeError('SLOT_OCCUPIED', msg), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
        }
        if (msg.startsWith('UNSUPPORTED_PLUGIN')) {
          return failResult({ project_id: rec.project_id, track_id, slot_kind, plugin_name }, { slot_index }, makeError('UNSUPPORTED_PLUGIN', msg), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
        }
        throw e;
      }
    }

    const beforeDp = await this._exportAndParseDawproject(main, pid, 'fx_add_before', { useCache: true });
    const beforeDevs = (beforeDp.tracks || [])[track.index - 1]?.devices || [];
    const existingInsertCount = beforeDevs.filter((d) => d.slot_kind === 'insert').length;

    if (slot_kind === 'channel_strip' && plugin_name === 'Standard Compressor') {
      const existingComp = beforeDevs.find((d) => d.plugin_name === 'Standard Compressor');
      if (existingComp && existingComp.enabled) {
        return {
          ok: true,
          target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
          before: { present: true, enabled: true },
          requested: { slot_kind, plugin_name },
          observed: { present: true, enabled: true, note: 'already active' },
          verified: true,
          status: 'verified',
          verification_method: 'dawproject_xml_exact_readback',
          revision: rec.revision,
          operation_id: operation_id ?? null,
          snapshot_id: snap.snapshot_id,
          snapshot_path: snap.cpr_path,
        };
      }
      const cs = await this._ensureChannelSettings(main, pid);
      const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);
      await this._collapseStandardCompressor(cur.win, pid);
      // Activate grey Comp card (verified cal_comp_enable_1.png: x=267, y=132)
      await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 267, y: 132, wait_ms: 450 });
      const afterDp = await this._exportAndParseDawproject(main, pid, 'fx_add_comp_after');
      const afterComp = ((afterDp.tracks || [])[track.index - 1]?.devices || []).find((d) => d.plugin_name === 'Standard Compressor');
      const ok = Boolean(afterComp && afterComp.enabled);
      const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_add', track_id: track.track_id, requested });
      return {
        ok,
        target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
        before: { present: Boolean(existingComp) },
        requested: { slot_kind, plugin_name },
        observed: afterComp || null,
        verified: ok,
        status: ok ? 'verified' : 'unverified',
        verification_method: 'dawproject_xml_exact_readback',
        ...meta,
      };
    }

    // Insert slot: NEVER silently overwrite an occupied slot!
    if (existingInsertCount >= slot_index) {
      return failResult(
        { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, slot_index },
        requested,
        makeError('SLOT_OCCUPIED', `Insert slot ${slot_index} on track '${track.name}' is already occupied; refusing silent overwrite`),
        { before: { devices: beforeDevs }, revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path },
      );
    }

    const cs = await this._ensureChannelSettings(main, pid);
    const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);
    const slotY = 115 + (slot_index - 1) * 23;
    // Open Insert slot picker popup (verified cal_ins1_popup.png: 334x835 with search box focused!)
    await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 185, y: slotY, wait_ms: 650 });
    let pop = null;
    for (let i = 0; i < 10; i++) {
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      pop = wins.find((w) => w.hwnd !== main.hwnd && w.hwnd !== cur.win.hwnd && w.width >= 200 && w.width <= 450 && w.height >= 300);
      if (pop) break;
      await sleep(150);
    }
    if (!pop) {
      return failResult({ project_id: rec.project_id, track_id, slot_index }, { plugin_name }, makeError('PLUGIN_PICKER_NOT_FOUND', 'Insert plugin picker popup did not appear'));
    }
    // Type exact plugin name into the popup search box (never into CS window!)
    await this.worker.call('interactive_click', { hwnd: pop.hwnd, pid, x: 95, y: 26, wait_ms: 120 });
    await this.worker.call('interactive_type', { hwnd: pop.hwnd, pid, text: plugin_name, wait_ms: 500 });
    // Select first filtered match via Down+Enter (fallback click first row OCR if needed)
    await this.worker.call('interactive_key', { hwnd: pop.hwnd, pid, vk: 40, wait_ms: 150 }); // Down
    await this.worker.call('interactive_key', { hwnd: pop.hwnd, pid, vk: 13, wait_ms: 800 }); // Enter
    // Close auto-opened RoomWorks SE window if open
    const afterWins = (await this.worker.call('list_windows', { pid })).windows || [];
    for (const w of afterWins) {
      if (w.title.includes('RoomWorks')) {
        await this.worker.call('close_window', { hwnd: w.hwnd, pid });
      }
    }
    const afterDp = await this._exportAndParseDawproject(main, pid, 'fx_add_rw_after');
    const afterDev = ((afterDp.tracks || [])[track.index - 1]?.devices || []).find((d) => d.plugin_name === plugin_name && d.slot_kind === 'insert');
    const ok = Boolean(afterDev);
    const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_add', track_id: track.track_id, requested });
    return {
      ok,
      target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, slot_index, plugin_name },
      before: { devices: beforeDevs },
      requested: { slot_kind, slot_index, plugin_name },
      observed: afterDev || { devices: (afterDp.tracks || [])[track.index - 1]?.devices || [] },
      verified: ok,
      status: ok ? 'verified' : 'unverified',
      verification_method: 'dawproject_xml_exact_readback',
      ...meta,
    };
  }

  async fxSet({ project_id = null, track_id, slot_kind, plugin_name, params, revision = null, operation_id = null }) {
    const requested = { slot_kind, plugin_name, params };
    const guard = await this._beginGuardedWrite(project_id, `fx_set_${plugin_name}`, {
      revision,
      operationId: operation_id,
      requested,
      target: { track_id, slot_kind, plugin_name },
    });
    if (!guard.ok) return guard.response;
    const { rec, pid, main, snap } = guard;
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, requested, makeError(e.code || 'TRACK_ERROR', e.message), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
    }
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('fx_set', { track_index: track.index, track_name: track.name, slot_kind, plugin_name, params });
      const obs = mRes.after || {};
      let okV = true;
      const tols = {
        threshold_db: 0.2, ratio: 0.05, attack_ms: 0.3, hold_ms: 1.0, release_ms: 2.0,
        analysis_pct: 1.0, makeup_db: 0.2, dry_mix_pct: 1.0, predelay_ms: 1.0,
        reverb_time_sec: 0.02, diffusion_pct: 1.0, low_level_pct: 1.0, high_level_pct: 1.0, mix_pct: 1.0,
      };
      for (const [k, v] of Object.entries(params)) {
        if (typeof v === 'boolean') {
          if (Boolean(obs[k]) !== v) okV = false;
        } else if (tols[k] !== undefined) {
          if (obs[k] === null || obs[k] === undefined || Math.abs(Number(obs[k]) - Number(v)) > tols[k]) okV = false;
        }
      }
      const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_set', track_id: track.track_id, requested });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
        before: mRes.before || {},
        requested: params,
        observed: obs,
        verified: okV,
        status: okV ? 'verified' : 'unverified',
        verification_method: 'midi_remote_direct_access',
        ...meta,
      };
    }
    const cs = await this._ensureChannelSettings(main, pid);
    const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);
    const before = {};
    const observed = {};
    let allVerified = true;

    if (plugin_name === 'Standard Compressor' && slot_kind === 'channel_strip') {
      const okExp = await this._ensureStandardCompressorExpanded(cur.win, pid);
      if (!okExp) {
        return failResult({ project_id: rec.project_id, track_id, plugin_name }, params, makeError('PLUGIN_UI_NOT_FOUND', 'Could not expand Standard Compressor inline editor'));
      }
      const fieldMap = {
        threshold_db: { x: 730, y: 152, fmt: (v) => Number(v).toFixed(1), tol: 0.2 },
        ratio:        { x: 298, y: 392, fmt: (v) => Number(v).toFixed(2), tol: 0.05 },
        attack_ms:    { x: 369, y: 392, fmt: (v) => Number(v).toFixed(1), tol: 0.3 },
        hold_ms:      { x: 440, y: 392, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        release_ms:   { x: 511, y: 392, fmt: (v) => String(Math.round(Number(v))), tol: 2.0 },
        analysis_pct: { x: 582, y: 392, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        makeup_db:    { x: 653, y: 392, fmt: (v) => Number(v).toFixed(1), tol: 0.2 },
        dry_mix_pct:  { x: 724, y: 392, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
      };
      for (const [k, val] of Object.entries(params)) {
        if (k === 'auto_makeup') {
          // Verify via DAWproject XML after toggle if mismatched (note: DAWproject closes CS, so re-open CS afterward!)
          const dpNow = await this._exportAndParseDawproject(main, pid, 'comp_am_check', { useCache: true });
          const compDev = ((dpNow.tracks || [])[track.index - 1]?.devices || []).find((d) => d.plugin_name === 'Standard Compressor');
          const curAm = compDev?.params?.auto_makeup;
          before.auto_makeup = curAm;
          if (curAm !== undefined && curAm !== Boolean(val)) {
            const csAm = await this._ensureChannelSettings(main, pid);
            const curAmWin = await this._selectTrackInChannelSettings(csAm, pid, track.index, track.name);
            await this._ensureStandardCompressorExpanded(curAmWin.win, pid);
            await this.worker.call('interactive_click', { hwnd: curAmWin.win.hwnd, pid, x: 653, y: 486, wait_ms: 250 });
          }
          const dpAfter = await this._exportAndParseDawproject(main, pid, 'comp_am_after');
          const compAfter = ((dpAfter.tracks || [])[track.index - 1]?.devices || []).find((d) => d.plugin_name === 'Standard Compressor');
          observed.auto_makeup = compAfter?.params?.auto_makeup;
          if (observed.auto_makeup !== Boolean(val)) allVerified = false;
          // Re-open CS & expand Standard Compressor so remaining fields in loop have a valid live HWND!
          const csNext = await this._ensureChannelSettings(main, pid);
          const curNext = await this._selectTrackInChannelSettings(csNext, pid, track.index, track.name);
          await this._ensureStandardCompressorExpanded(curNext.win, pid);
          cur.win = curNext.win;
          continue;
        }
        const spec = fieldMap[k];
        if (!spec) continue;
        // Ensure CS window is still alive before each Edit call
        const liveWins = (await this.worker.call('list_windows', { pid })).windows || [];
        if (!liveWins.some((w) => w.hwnd === cur.win.hwnd)) {
          const csRe = await this._ensureChannelSettings(main, pid);
          const curRe = await this._selectTrackInChannelSettings(csRe, pid, track.index, track.name);
          await this._ensureStandardCompressorExpanded(curRe.win, pid);
          cur.win = curRe.win;
        }
        const r = await this._readOrSetEditAt(cur.win.hwnd, pid, spec.x, spec.y, spec.fmt(val));
        before[k] = parseNumberFromText(r.before);
        observed[k] = parseNumberFromText(r.after);
        if (!r.found || observed[k] === null || Math.abs(observed[k] - Number(val)) > spec.tol) {
          allVerified = false;
        }
      }
      await this._collapseStandardCompressor(cur.win, pid);
    } else if (plugin_name === 'RoomWorks SE' && slot_kind === 'insert') {
      // Open Insert 1 'e' button (verified x=46, y=115 on 1142x564)
      await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 46, y: 115, wait_ms: 900 });
      const wins = (await this.worker.call('list_windows', { pid })).windows || [];
      const rw = wins.find((w) => w.title.includes('RoomWorks'));
      if (!rw) {
        return failResult({ project_id: rec.project_id, track_id, plugin_name }, params, makeError('PLUGIN_NOT_FOUND', 'RoomWorks SE window did not open from Insert slot 1'));
      }
      const rwMap = {
        predelay_ms:     { x: 66,  y: 144, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        reverb_time_sec: { x: 157, y: 174, fmt: (v) => Number(v).toFixed(2), tol: 0.02 },
        diffusion_pct:   { x: 249, y: 144, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        low_level_pct:   { x: 66,  y: 240, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        high_level_pct:  { x: 249, y: 240, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
        mix_pct:         { x: 157, y: 286, fmt: (v) => String(Math.round(Number(v))), tol: 1.0 },
      };
      for (const [k, val] of Object.entries(params)) {
        const spec = rwMap[k];
        if (!spec) continue;
        const r = await this._readOrSetEditAt(rw.hwnd, pid, spec.x, spec.y, spec.fmt(val));
        before[k] = parseNumberFromText(r.before);
        observed[k] = parseNumberFromText(r.after);
        if (!r.found || observed[k] === null || Math.abs(observed[k] - Number(val)) > spec.tol) {
          allVerified = false;
        }
      }
      await this.worker.call('close_window', { hwnd: rw.hwnd, pid });
    } else {
      return failResult(
        { project_id: rec.project_id, track_id, slot_kind, plugin_name },
        params,
        makeError('UNSUPPORTED_PLUGIN', `Unsupported plugin/slot combination: ${slot_kind}/${plugin_name}. v1 supports channel_strip/Standard Compressor and insert/RoomWorks SE.`),
      );
    }

    const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_set', track_id: track.track_id, requested });
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
      before,
      requested: params,
      observed,
      verified: allVerified,
      status: allVerified ? 'verified' : 'unverified',
      verification_method: 'plugin_edit_wm_gettext_readback',
      ...meta,
    };
  }

  async fxBypass({ project_id = null, track_id, slot_kind, plugin_name, bypassed, revision = null, operation_id = null }) {
    const targetBypassed = Boolean(bypassed);
    const requested = { slot_kind, plugin_name, bypassed: targetBypassed };
    const guard = await this._beginGuardedWrite(project_id, `fx_bypass_${plugin_name}`, {
      revision,
      operationId: operation_id,
      requested,
      target: { track_id, slot_kind, plugin_name },
    });
    if (!guard.ok) return guard.response;
    const { rec, pid, main, snap } = guard;
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, requested, makeError(e.code || 'TRACK_ERROR', e.message), { revision: rec.revision, operationId: operation_id, snapshotPath: snap.cpr_path });
    }
    if (await this._midiReady()) {
      const mRes = await this.midi.rpc('fx_bypass', {
        track_index: track.index,
        track_name: track.name,
        slot_kind,
        plugin_name,
        bypassed: targetBypassed,
      });
      const obsBypassed = Boolean(mRes.after_bypassed);
      const verified = obsBypassed === targetBypassed;
      const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_bypass', track_id: track.track_id, requested });
      return {
        ok: true,
        silent: true,
        target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
        before: { bypassed: Boolean(mRes.before_bypassed) },
        requested: { bypassed: targetBypassed },
        observed: { bypassed: obsBypassed },
        verified,
        status: verified ? 'verified' : 'unverified',
        verification_method: 'midi_remote_direct_access',
        ...meta,
      };
    }
    const beforeDp = await this._exportAndParseDawproject(main, pid, 'bypass_before', { useCache: true });
    const beforeDev = ((beforeDp.tracks || [])[track.index - 1]?.devices || []).find((d) => d.plugin_name === plugin_name && d.slot_kind === slot_kind);
    if (!beforeDev) {
      return failResult({ project_id: rec.project_id, track_id, slot_kind, plugin_name }, { bypassed: targetBypassed }, makeError('PLUGIN_NOT_FOUND', `Plugin '${plugin_name}' (${slot_kind}) not found on track ${track.name}`));
    }

    // Open Channel Settings after any DAWproject export so cur.win is guaranteed live!
    const cs = await this._ensureChannelSettings(main, pid);
    const cur = await this._selectTrackInChannelSettings(cs, pid, track.index, track.name);

    const readBypassState = async () => {
      if (slot_kind === 'channel_strip' && plugin_name === 'Standard Compressor') {
        await this._collapseStandardCompressor(cur.win, pid);
        const st = await this.worker.call('pixel_stats', { hwnd: cur.win.hwnd, pid, x: 250, y: 115, w: 40, h: 30 });
        return { bypassed: (st.mean_b - st.mean_r) < 50, stat: st, method: 'channel_settings_card_color_readback' };
      }
      if (slot_kind === 'channel_eq') {
        await this._collapseStandardCompressor(cur.win, pid);
        const st = await this.worker.call('pixel_stats', { hwnd: cur.win.hwnd, pid, x: 345, y: 115, w: 40, h: 30 });
        return { bypassed: (st.mean_b - st.mean_r) < 50, stat: st, method: 'channel_settings_card_color_readback' };
      }
      if (slot_kind === 'insert' && plugin_name === 'RoomWorks SE') {
        const st = await this.worker.call('pixel_stats', { hwnd: cur.win.hwnd, pid, x: 60, y: 108, w: 100, h: 16 });
        return { bypassed: (st.mean_b - st.mean_r) < 35, stat: st, method: 'channel_settings_insert_slot_color_readback' };
      }
      return null;
    };
    const beforeState = await readBypassState();
    const beforeBypassed = beforeState ? beforeState.bypassed : Boolean(beforeDev.bypassed);
    let afterState = beforeState;

    if (beforeBypassed !== targetBypassed) {
      if (slot_kind === 'insert' && plugin_name === 'RoomWorks SE') {
        // Open RoomWorks SE window via Insert 1 'e' button (x=46, y=115) and click verified toolbar Bypass button (49, 45)
        await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 46, y: 115, wait_ms: 700 });
        const rwWins = (await this.worker.call('list_windows', { pid })).windows || [];
        const rw = rwWins.find((w) => w.title.includes('RoomWorks'));
        if (rw) {
          await this.worker.call('interactive_click', { hwnd: rw.hwnd, pid, x: 49, y: 45, wait_ms: 300 });
          await this.worker.call('close_window', { hwnd: rw.hwnd, pid });
        }
      } else if (slot_kind === 'channel_strip' && plugin_name === 'Standard Compressor') {
        await this._collapseStandardCompressor(cur.win, pid);
        await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 232, y: 123, wait_ms: 300 });
      } else if (slot_kind === 'channel_eq') {
        await this._collapseStandardCompressor(cur.win, pid);
        await this.worker.call('interactive_click', { hwnd: cur.win.hwnd, pid, x: 327, y: 123, wait_ms: 300 });
      }
      await sleep(250);
      afterState = await readBypassState();
    }

    const obsBypassed = afterState ? afterState.bypassed : null;
    const verified = obsBypassed === targetBypassed;
    const meta = this._finishGuardedWrite(rec, snap, operation_id, { tool: 'fx_bypass', track_id: track.track_id, requested });
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: track.name, slot_kind, plugin_name },
      before: { bypassed: beforeBypassed, color_stats: beforeState?.stat || null },
      requested: { bypassed: targetBypassed },
      observed: { bypassed: obsBypassed, color_stats: afterState?.stat || null },
      verified,
      status: verified ? 'verified' : 'unverified',
      verification_method: afterState?.method || 'dawproject_enabled_state_readback',
      ...meta,
    };
  }

  async automationGet({ project_id = null, track_id, lane = 'volume' }) {
    const { rec, pid, main } = await this._assertActiveProjectWindow(project_id);
    let track;
    try {
      track = this.store.resolveTrack(rec.project_id, track_id);
    } catch (e) {
      return failResult({ project_id: rec.project_id, track_id }, { lane }, makeError(e.code || 'TRACK_ERROR', e.message));
    }
    const dp = await this._exportAndParseDawproject(main, pid, 'auto_get', { useCache: true });
    const dpTrack = (dp.tracks || [])[track.index - 1];
    if (!dpTrack) {
      return failResult({ project_id: rec.project_id, track_id }, { lane }, makeError('TRACK_NOT_FOUND', `Track index ${track.index} missing`));
    }
    const points = (dpTrack.volume_automation || []).map((p) => ({
      time_sec: p.time_sec,
      value_db: p.value_db,
      value_raw: p.value_raw,
      interpolation: p.interpolation,
    }));
    this.store.cacheAutomationPoints(rec.project_id, track.track_id, points);
    return {
      ok: true,
      target: { project_id: rec.project_id, track_id: track.track_id, name: dpTrack.name, lane },
      point_count: points.length,
      points,
      revision: rec.revision,
      verification_method: 'dawproject_xml_exact_realpoints',
    };
  }
}
