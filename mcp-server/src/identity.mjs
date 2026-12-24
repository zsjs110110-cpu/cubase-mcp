import path from 'node:path';

/**
 * Normalize a Windows path for strict equality checks without prefix truncation.
 */
export function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  let s = p.trim();
  if (!s) return '';
  // Remove leading/trailing quotes
  s = s.replace(/^"+|"+$/g, '');
  // Resolve via win32 semantics on Windows (or current platform)
  let norm = path.win32.normalize(s);
  // Strip trailing backslash except drive root (e.g. G:\)
  if (norm.length > 3 && norm.endsWith('\\')) {
    norm = norm.slice(0, -1);
  }
  return norm.toLowerCase();
}

export function winPathsEqual(a, b) {
  const na = normalizeWinPath(a);
  const nb = normalizeWinPath(b);
  return Boolean(na && nb && na === nb);
}

/**
 * Strictly extract the exact project stem name from a Cubase main window title.
 * Examples:
 *   "Cubase LE 工程 - codex_review_20261224122323"   -> "codex_review_20261224122323"
 *   "Cubase LE 工程 - 长中文路径测试*"               -> "长中文路径测试"
 *   "Cubase LE Project - MySong"                    -> "MySong"
 *   "Cubase LE Hub"                                 -> null
 */
export function extractProjectTitleName(windowTitle) {
  if (!windowTitle || typeof windowTitle !== 'string') return null;
  const t = windowTitle.trim();
  if (!t || /Hub/i.test(t)) return null;
  const m = t.match(/^Cubase(?:\s+(?:LE|AI|Elements|Artist|Pro))?\s*(?:工程|Project)\s*-\s*(.+?)\s*\*?$/i);
  if (!m) return null;
  const name = m[1].trim();
  return name || null;
}

/**
 * Return true if the Pool OCR path appears ellipsized/truncated.
 * Includes OCR artifacts for "..." (e.g. "…", "··", "， “", "“ ．", illegal quotes inside a Windows path).
 */
export function isPoolPathTruncated(ocrTopText) {
  if (!ocrTopText || typeof ocrTopText !== 'string') return false;
  return (
    ocrTopText.includes('...') ||
    ocrTopText.includes('…') ||
    /\.{2,}|·{2,}|[，,．.]\s*[“”"']|[“”"']\s*[，,．.]|[“”]/.test(ocrTopText)
  );
}

/**
 * Parse a Pool OCR path string to check strict containment/equality with expectedWorkDir
 * ONLY when untruncated. Never uses basename.slice(0, 12)!
 */
export function checkPoolOcrPathStrict(ocrTopText, expectedWorkDir) {
  if (!ocrTopText || typeof ocrTopText !== 'string' || !ocrTopText.trim()) {
    return { matches: null, truncated: false, unreadable: true };
  }
  const truncated = isPoolPathTruncated(ocrTopText);
  if (truncated) {
    return { matches: false, truncated: true, unreadable: false };
  }
  const compactExpected = normalizeWinPath(expectedWorkDir).replace(/\s+/g, '');
  const compactObserved = ocrTopText
    .replace(/[／]/g, '\\')
    .replace(/\//g, '\\')
    .replace(/\s+/g, '')
    .replace(/(?:媒体|media)\\?$/i, '')
    .toLowerCase();
  if (!compactExpected) {
    return { matches: false, truncated: false, unreadable: false };
  }
  // Require full normalized work_dir with strict boundary (so dir_20261224 never matches dir_20261224_b!)
  // Allow WinRT OCR to drop underscores (e.g. "codex blank_123" -> "codexblank_123") while keeping exact boundary.
  const expectedBase = path.win32.basename(compactExpected);
  const escWithOptUnderscore = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '_?');
  const escapedFull = escWithOptUnderscore(compactExpected);
  const fullBoundaryRe = new RegExp(`(?:^|[^a-z0-9_\\-\\u4e00-\\u9fff])${escapedFull}(?:\\\\|$|[^a-z0-9_\\-\\u4e00-\\u9fff])`);
  if (fullBoundaryRe.test(compactObserved)) {
    return { matches: true, truncated: false, unreadable: false };
  }
  // If only basename appears with strict boundary (not a longer directory name), still require exact boundary
  const escapedBase = escWithOptUnderscore(expectedBase);
  const boundaryRe = new RegExp(`(?:^|\\\\)${escapedBase}(?:\\\\|$)`);
  const baseMatch = boundaryRe.test(compactObserved);
  return { matches: baseMatch, truncated: false, unreadable: false };
}

/**
 * Parse Pool bottom-bar OCR for "外部文件: N".
 * Returns { parsed: boolean, count: number|null, externalZero: boolean|null }.
 */
export function parsePoolExternalFilesCount(ocrBotText) {
  if (!ocrBotText || typeof ocrBotText !== 'string') {
    return { parsed: false, count: null, externalZero: null };
  }
  const compact = ocrBotText.replace(/\s+/g, '');
  const patterns = [
    /外部文件[:：](\d+)/,
    /外[部郜郭]文件[:：](\d+)/,
    /外部文.{0,2}[:：](\d+)/,
    /ExternalFiles[:：](\d+)/i,
  ];
  for (const re of patterns) {
    const m = compact.match(re);
    if (m) {
      const cnt = Number(m[1]);
      return { parsed: true, count: cnt, externalZero: cnt === 0 };
    }
  }
  return { parsed: false, count: null, externalZero: null };
}

/**
 * Extract directory from native Windows #32770 ToolbarWindow32 address text.
 * Supports "地址: G:\foo\bar" and "Address: G:\foo\bar".
 */
export function parseDialogAddressBar(texts) {
  for (const raw of texts || []) {
    if (!raw || typeof raw !== 'string') continue;
    const s = raw.trim();
    const m = s.match(/^(?:地址|Address)\s*[:：]\s*(.+)$/i);
    if (m && m[1].trim()) {
      return m[1].trim();
    }
  }
  return null;
}

/**
 * Strictly evaluate copied/blank project identity from all orthogonal evidence sources.
 * Never falls back to 12-char prefix matching or empty-array `.every()`.
 */
export function evaluateProjectIdentity({
  expectedCprPath,
  expectedWorkDir = null,
  windowTitle = null,
  isBlankProject = false,
  nativeActiveCprPath = null,
  nativeActiveWorkDir = null,
  recentProject1Path = null,
  poolOcrOk = true,
  poolOcrError = null,
  poolOcrTopText = '',
  poolOcrBotText = '',
  poolExternalCount = undefined,
  copyAudioFilesCount = null,
  copyAudioLockedCount = null,
  sourceAudioLockedCount = null,
  dawprojectAvailable = false,
  dawprojectClipCount = null,
  dawprojectExternalCount = null,
} = {}) {
  const expCpr = normalizeWinPath(expectedCprPath);
  const expDir = normalizeWinPath(expectedWorkDir || (expectedCprPath ? path.win32.dirname(expectedCprPath) : ''));
  const expStem = expectedCprPath ? path.win32.basename(expectedCprPath, path.win32.extname(expectedCprPath)) : '';

  const titleStem = extractProjectTitleName(windowTitle);
  const titleExactMatch = Boolean(titleStem && expStem && titleStem.toLowerCase() === expStem.toLowerCase());

  const activeCprPath = nativeActiveCprPath || null;
  const activeWorkDir = nativeActiveWorkDir || (nativeActiveCprPath ? path.win32.dirname(nativeActiveCprPath) : null);

  const activeCprMatches = activeCprPath ? winPathsEqual(activeCprPath, expCpr) : null;
  const activeWorkDirMatches = activeWorkDir ? winPathsEqual(activeWorkDir, expDir) : null;

  const recent1Matches = recentProject1Path ? winPathsEqual(recentProject1Path, expCpr) : null;

  const poolPath = poolOcrOk
    ? checkPoolOcrPathStrict(poolOcrTopText, expDir)
    : { matches: null, truncated: false, unreadable: true };

  let extParsed;
  if (typeof poolExternalCount === 'number' && Number.isFinite(poolExternalCount)) {
    extParsed = { parsed: true, count: poolExternalCount, externalZero: poolExternalCount === 0 };
  } else if (poolOcrOk) {
    extParsed = parsePoolExternalFilesCount(poolOcrBotText);
  } else {
    extParsed = { parsed: false, count: null, externalZero: null };
  }

  const dpClipCnt = dawprojectAvailable && typeof dawprojectClipCount === 'number' ? dawprojectClipCount : null;
  const dpExtCnt = dawprojectAvailable && typeof dawprojectExternalCount === 'number' ? dawprojectExternalCount : null;
  const dpAllInternal = dpClipCnt !== null && dpClipCnt > 0 ? dpExtCnt === 0 : null;

  const issues = [];
  const notes = [];

  // 1. Check hard conflicts first!
  if (windowTitle !== null && !titleExactMatch) {
    issues.push(`TITLE_MISMATCH: expected='${expStem}' observed='${titleStem ?? windowTitle}'`);
  }
  if (activeCprMatches === false) {
    issues.push(`ACTIVE_CPR_MISMATCH: expected='${expectedCprPath}' observed='${activeCprPath}'`);
  }
  if (activeWorkDirMatches === false) {
    issues.push(`ACTIVE_WORK_DIR_MISMATCH: expected='${expDir}' observed='${activeWorkDir}'`);
  }
  if (poolPath.matches === false && !poolPath.truncated && !poolPath.unreadable) {
    issues.push(`POOL_PATH_MISMATCH: ocr='${poolOcrTopText}'`);
  }
  if (activeCprMatches === true && recent1Matches === false) {
    // Not always fatal if another project was opened recently, so record as note unless native path missing
    notes.push(`recent_project_1_differs:${recentProject1Path}`);
  }
  if (activeCprMatches === null && recent1Matches === false) {
    issues.push(`RECENT_PROJECT_1_MISMATCH: expected='${expectedCprPath}' observed='${recentProject1Path}'`);
  }

  const hasConflict = issues.some((i) =>
    i.startsWith('TITLE_MISMATCH') ||
    i.startsWith('ACTIVE_CPR_MISMATCH') ||
    i.startsWith('ACTIVE_WORK_DIR_MISMATCH') ||
    i.startsWith('POOL_PATH_MISMATCH') ||
    i.startsWith('RECENT_PROJECT_1_MISMATCH'),
  );

  // 2. Check external references!
  const poolHasExternal = extParsed.parsed && extParsed.count > 0;
  const dpHasExternal = dpExtCnt !== null && dpExtCnt > 0;
  const sourceAudioLocked = typeof sourceAudioLockedCount === 'number' && sourceAudioLockedCount > 0;
  const hasExternalRefs = poolHasExternal || dpHasExternal || sourceAudioLocked;
  if (poolHasExternal) issues.push(`POOL_EXTERNAL_FILES_NONZERO:${extParsed.count}`);
  if (dpHasExternal) issues.push(`DAWPROJECT_EXTERNAL_CLIPS_NONZERO:${dpExtCnt}`);
  if (sourceAudioLocked) issues.push(`SOURCE_AUDIO_HANDLES_LOCKED:${sourceAudioLockedCount}`);

  // 3. Determine media state (never treat empty clips as proof of internal media!)
  const copyLocked = typeof copyAudioLockedCount === 'number' ? copyAudioLockedCount : null;
  let mediaState = 'unverified';
  if (hasExternalRefs) {
    mediaState = 'external_references';
  } else if (isBlankProject) {
    if (dpClipCnt === 0 && (extParsed.externalZero === true || !poolOcrOk === false)) {
      mediaState = extParsed.externalZero === true ? 'blank_project_empty' : 'unverified';
    } else if (dpClipCnt !== null && dpClipCnt > 0 && dpExtCnt === 0) {
      mediaState = 'copy_audio_verified';
    }
  } else {
    if (dpClipCnt === 0) {
      // Non-blank project with zero DAWproject clips!
      // Only accept if open OS handles genuinely lock copy Audio files and zero source files.
      if (copyLocked !== null && copyLocked > 0 && (sourceAudioLockedCount === 0 || sourceAudioLockedCount === null)) {
        mediaState = 'copy_audio_verified';
        notes.push('dawproject_empty_but_copy_audio_locked');
      } else {
        mediaState = 'empty_clips_unexpected';
        issues.push('EMPTY_CLIPS_UNEXPECTED');
      }
    } else if (dpClipCnt !== null && dpClipCnt > 0 && dpExtCnt === 0) {
      if (copyLocked === 0 && typeof copyAudioFilesCount === 'number' && copyAudioFilesCount > 0) {
        issues.push('COPY_AUDIO_NOT_LOCKED_BY_CUBASE');
        mediaState = 'unverified';
      } else {
        mediaState = 'copy_audio_verified';
      }
    } else if (copyLocked !== null && copyLocked > 0 && sourceAudioLockedCount === 0) {
      mediaState = 'copy_audio_verified';
      notes.push('verified_via_copy_audio_file_handles');
    }
  }

  // 4. OCR / path truncation notes & errors
  if (!poolOcrOk || (!extParsed.parsed && poolPath.unreadable)) {
    issues.push(`POOL_OCR_FAILED${poolOcrError ? `:${poolOcrError}` : ''}`);
  } else if (!extParsed.parsed) {
    issues.push('POOL_EXTERNAL_COUNT_UNREADABLE');
  }
  if (poolPath.truncated) {
    if (activeCprMatches === true && activeWorkDirMatches === true) {
      notes.push('pool_path_truncated_resolved_by_native_path');
    } else {
      issues.push('POOL_PATH_TRUNCATED_NO_FULL_PATH');
    }
  }

  // 5. Compute final strict identity_status & verified
  let identityStatus = 'verified';
  let verified = false;

  if (hasConflict) {
    identityStatus = 'evidence_conflict';
    verified = false;
  } else if (hasExternalRefs) {
    identityStatus = 'external_references_present';
    verified = false;
  } else if (mediaState === 'empty_clips_unexpected') {
    identityStatus = 'empty_clips';
    verified = false;
  } else if (!poolOcrOk || !extParsed.parsed) {
    // Do NOT silently let DAWproject override unreadable Pool OCR!
    identityStatus = 'ocr_failed';
    verified = false;
  } else if (activeCprMatches !== true || activeWorkDirMatches !== true) {
    if (poolPath.truncated) {
      identityStatus = 'path_truncated';
    } else {
      identityStatus = 'evidence_conflict';
    }
    verified = false;
  } else if (!titleExactMatch) {
    identityStatus = 'evidence_conflict';
    verified = false;
  } else if (extParsed.externalZero !== true) {
    identityStatus = 'external_references_present';
    verified = false;
  } else if (isBlankProject) {
    if (mediaState === 'blank_project_empty' || mediaState === 'copy_audio_verified') {
      identityStatus = 'verified';
      verified = true;
    } else {
      identityStatus = 'empty_clips';
      verified = false;
    }
  } else {
    // Non-blank copy: require BOTH native full path match + Pool external=0 + actual media proof
    const hasAudioProof =
      mediaState === 'copy_audio_verified' &&
      (dpAllInternal === true || (copyLocked !== null && copyLocked > 0)) &&
      (sourceAudioLockedCount === null || sourceAudioLockedCount === 0);
    if (hasAudioProof) {
      identityStatus = 'verified';
      verified = true;
    } else if (dpClipCnt === 0) {
      identityStatus = 'empty_clips';
      verified = false;
    } else {
      identityStatus = 'evidence_conflict';
      verified = false;
    }
  }

  return {
    verified,
    identity_status: identityStatus,
    media_state: mediaState,
    active_cpr_path: activeCprPath,
    active_work_dir: activeWorkDir,
    recent_project_1_path: recentProject1Path || null,
    active_cpr_matches: activeCprMatches,
    active_work_dir_matches: activeWorkDirMatches,
    title_exact_match: titleExactMatch,
    pool_ocr_ok: poolOcrOk,
    pool_ocr_error: poolOcrError,
    pool_path_matches_copy: poolPath.matches,
    pool_path_truncated: poolPath.truncated,
    external_files_zero: extParsed.externalZero,
    external_files_count: extParsed.count,
    copy_audio_files_count: copyAudioFilesCount,
    copy_audio_locked_count: copyLocked,
    source_audio_locked_count: sourceAudioLockedCount,
    dawproject_available: dawprojectAvailable,
    dawproject_clip_count: dpClipCnt,
    dawproject_external_count: dpExtCnt,
    dawproject_all_internal: dpAllInternal,
    issues,
    notes,
  };
}
