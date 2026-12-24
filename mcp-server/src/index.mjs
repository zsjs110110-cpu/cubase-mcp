import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CONFIG, logLine } from './config.mjs';
import { CubaseOps } from './cubase_ops.mjs';
import { withCrossProcessLock } from './lock.mjs';
import { MidiRemoteBridge } from './midi_bridge.mjs';
import { SessionStore } from './state.mjs';
import { Win32Worker } from './worker.mjs';

const worker = new Win32Worker();
const midiBridge = new MidiRemoteBridge();
const store = new SessionStore();
const ops = new CubaseOps(worker, store, midiBridge);

const server = new McpServer({
  name: 'cubase-le16-mcp',
  version: '0.2.0',
});

function jsonReply(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    isError: obj?.ok === false && obj?.status === 'failed',
  };
}

/**
 * Serializes all Cubase-touching tools both inside this process (worker.runExclusive)
 * and across multiple MCP server processes (cross-process atomic lock file).
 */
function wrapSerial(name, fn) {
  return async (args) => {
    try {
      const res = await worker.runExclusive(() =>
        withCrossProcessLock(
          CONFIG.lockFile,
          () => {
            store.reload();
            return fn(args || {});
          },
          { owner: { tool: name } },
        ),
      );
      return jsonReply(res);
    } catch (err) {
      logLine('ERROR', `Tool ${name} threw`, { message: err.message });
      return jsonReply({
        ok: false,
        status: 'failed',
        error: {
          error_code: err.error_code || 'TOOL_ERROR',
          message: err.message,
        },
      });
    }
  };
}

/**
 * Executes non-blocking tools immediately outside the long Cubase mutex queue
 * (used for job_status, job_cancel, mixdown_export async submission, audio files, source hashes).
 */
function wrapImmediate(name, fn) {
  return async (args) => {
    try {
      store.reload();
      const res = await fn(args || {});
      return jsonReply(res);
    } catch (err) {
      logLine('ERROR', `Tool ${name} threw`, { message: err.message });
      return jsonReply({
        ok: false,
        status: 'failed',
        error: {
          error_code: err.error_code || 'TOOL_ERROR',
          message: err.message,
        },
      });
    }
  };
}

// 1. Status & Capabilities
server.tool(
  'cubase_status',
  'List Cubase LE 16 process, version, active project window, binding_state, active_project (null unless strictly bound), last_project, modal dialogs, integrity level, and live MIDI Remote state.',
  {},
  wrapSerial('cubase_status', () => ops.cubaseStatus()),
);

server.tool(
  'cubase_capabilities',
  'Report verified read/write capabilities and LE 16 limitations across Win32 menus, Edit readback, OCR, and MIDI Remote.',
  {},
  wrapSerial('cubase_capabilities', () => ops.cubaseCapabilities()),
);

// 2. Project Lifecycle
server.tool(
  'project_create_blank',
  'Create a new blank Cubase LE 16 project in an isolated directory (44.1 kHz / 24 bit default), save the initial CPR, and verify identity via the blank-project path.',
  {
    project_dir: z.string(),
    project_name: z.string(),
    sample_rate_hz: z.number().int().optional().default(44100),
    bit_depth: z.number().int().optional().default(24),
  },
  wrapSerial('project_create_blank', (a) => ops.projectCreateBlank(a)),
);

server.tool(
  'import_stems',
  'Import multiple aligned WAV stems starting from 0:00:00.000 onto separate tracks, copy audio into the project Audio folder, set locators to selection, and audit order/length/ownership via DAWproject XML.',
  {
    project_id: z.string().optional(),
    stem_paths: z.array(z.string()).min(1),
    disable_musical_mode: z.boolean().optional().default(true),
  },
  wrapSerial('import_stems', (a) => ops.importStems(a)),
);

server.tool(
  'project_open_copy',
  'Copy a CPR and its Audio/ folder to an isolated run directory, open the copy in Cubase LE 16, confirm its new working directory, and strictly verify full active path, kernel Audio handles, Pool OCR, and DAWproject clips.',
  {
    source_cpr: z.string().describe('Absolute path to source .cpr file (opened read-only for copying)'),
    run_label: z.string().optional().default('copy').describe('Label for isolated run directory under runs/'),
  },
  wrapSerial('project_open_copy', (a) => ops.projectOpenCopy(a)),
);

server.tool(
  'project_inspect',
  'Strictly inspect active project full native path, OS file locks, Pool external-file count, DAWproject clips, window binding, and identity_status.',
  {
    project_id: z.string().optional().describe('Registered project_id (defaults to active project)'),
  },
  wrapSerial('project_inspect', (a) => ops.projectInspect(a)),
);

server.tool(
  'project_save',
  'Save the active isolated project copy via Win32 menu command and verify updated CPR mtime.',
  {
    project_id: z.string().optional(),
  },
  wrapSerial('project_save', (a) => ops.projectSave(a)),
);

server.tool(
  'project_reopen',
  'Save, close, and reopen the active project copy, strictly rebinding to the new window handle/path and bumping revision.',
  {
    project_id: z.string().optional(),
  },
  wrapSerial('project_reopen', (a) => ops.projectReopen(a)),
);

server.tool(
  'project_restore',
  'Restore a saved snapshot bundle (CPR + Audio/) into a new isolated directory without deleting existing files.',
  {
    snapshot_id: z.string(),
    open_now: z.boolean().optional().default(false),
  },
  wrapSerial('project_restore', (a) => ops.projectRestore(a)),
);

// 3. Tracks
server.tool(
  'tracks_list',
  'List tracks with stable track_id, index, name, duplicate disambiguation, fader volume_db, and pan_pct.',
  {
    project_id: z.string().optional(),
    max_tracks: z.number().int().min(1).max(32).optional().default(16),
  },
  wrapSerial('tracks_list', (a) => ops.tracksList(a)),
);

server.tool(
  'track_set',
  'Set track fader volume_db, pan_pct, mute, solo, auto_read, or auto_write with unified identity guard, pre-edit snapshot, optional revision check, and optional operation_id idempotency. Uses silent MIDI Remote DirectAccess when connected.',
  {
    project_id: z.string().optional(),
    track_id: z.string().describe('Stable track_id from tracks_list'),
    volume_db: z.number().min(-120).max(6.02).optional(),
    pan_pct: z.number().min(-100).max(100).optional(),
    mute: z.boolean().optional(),
    solo: z.boolean().optional(),
    auto_read: z.boolean().optional(),
    auto_write: z.boolean().optional(),
    revision: z.string().optional(),
    operation_id: z.string().optional(),
  },
  wrapSerial('track_set', (a) => ops.trackSet(a)),
);

// 4. Channel EQ
server.tool(
  'channel_eq_get',
  'Read all 4 Channel EQ bands (1 LO, 2 LMF, 3 HMF, 4 HI) gain_db, freq_hz, and q_factor via MIDI Remote DirectAccess or DAWproject.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
  },
  wrapSerial('channel_eq_get', (a) => ops.channelEqGet(a)),
);

server.tool(
  'channel_eq_set',
  'Update specific Channel EQ bands while preserving untouched bands; enforces identity guard, pre-edit snapshot, optional revision check, optional operation_id idempotency, and readback verification.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    bands: z.array(z.object({
      band: z.number().int().min(1).max(4),
      enabled: z.boolean().optional(),
      gain_db: z.number().min(-24).max(24).optional(),
      freq_hz: z.number().min(20).max(20000).optional(),
      q_factor: z.number().min(0.1).max(16).optional(),
    })).min(1),
    revision: z.string().optional(),
    operation_id: z.string().optional(),
  },
  wrapSerial('channel_eq_set', (a) => ops.channelEqSet(a)),
);

// 5. FX Inspection & Control
server.tool(
  'fx_list',
  'List Insert slots and Channel Strip modules on a track, distinguishing slot_kind insert vs channel_strip vs channel_eq.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
  },
  wrapSerial('fx_list', (a) => ops.fxList(a)),
);

server.tool(
  'fx_add',
  'Activate Channel Strip Standard Compressor or insert RoomWorks SE into an empty Insert slot (with identity guard, pre-edit snapshot, optional revision/operation_id).',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert']),
    plugin_name: z.string(),
    slot_index: z.number().int().min(1).max(4).optional().default(1),
    revision: z.string().optional(),
    operation_id: z.string().optional(),
  },
  wrapSerial('fx_add', (a) => ops.fxAdd(a)),
);

server.tool(
  'fx_set',
  'Update parameters on Channel Strip Standard Compressor or Insert RoomWorks SE with unified identity guard, pre-edit snapshot, optional revision/operation_id, and readback verification.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert']),
    plugin_name: z.string(),
    params: z.record(z.union([z.number(), z.boolean(), z.string()])),
    revision: z.string().optional(),
    operation_id: z.string().optional(),
  },
  wrapSerial('fx_set', (a) => ops.fxSet(a)),
);

server.tool(
  'fx_bypass',
  'Set bypass state on Channel EQ, Channel Strip Standard Compressor, or Insert RoomWorks SE with unified identity guard, pre-edit snapshot, optional revision/operation_id, and readback verification.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert', 'channel_eq']),
    plugin_name: z.string(),
    bypassed: z.boolean(),
    revision: z.string().optional(),
    operation_id: z.string().optional(),
  },
  wrapSerial('fx_bypass', (a) => ops.fxBypass(a)),
);

// 6. Automation Read, Preview & Apply
server.tool(
  'automation_get',
  'Read exact volume automation points (time_sec, value_db, interpolation) for a track via Steinberg DAWproject XML export (zero pixel/zoom/DPI error).',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    lane: z.literal('volume').optional().default('volume'),
  },
  wrapSerial('automation_get', (a) => ops.automationGet(a)),
);

server.tool(
  'automation_apply',
  'Apply volume automation edits guarded by verified identity, revision, operation_id idempotency, live curve-hash conflict detection (AUTOMATION_CURVE_CONFLICT), snapshot backup, and DAWproject XML verification.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    revision: z.string(),
    lane: z.literal('volume').optional().default('volume'),
    mode: z.enum(['relative_db', 'absolute_db', 'set_points']).default('relative_db'),
    start_sec: z.number().min(0).optional(),
    end_sec: z.number().positive().optional(),
    delta_db: z.number().optional(),
    target_db: z.number().optional(),
    fade_in_sec: z.number().min(0).optional().default(0),
    fade_out_sec: z.number().min(0).optional().default(0),
    preserve_existing: z.boolean().optional().default(true),
    points: z.array(z.object({ time_sec: z.number().min(0), value_db: z.number().min(-120).max(6.02) })).optional(),
    operation_id: z.string(),
    preview_id: z.string().optional(),
    expected_curve_hash: z.string().optional(),
    dry_run: z.boolean().optional().default(false),
    ensure_read_on: z.boolean().optional().default(true),
  },
  wrapSerial('automation_apply', (a) => ops.automationApply(a)),
);

server.tool(
  'automation_preview',
  'Preview a relative_db or absolute_db volume automation edit against live DAWproject curve readback, returning preview_id and base_curve_hash for conflict detection.',
  {
    project_id: z.string(),
    track_id: z.string(),
    revision: z.string(),
    lane: z.literal('volume').optional().default('volume'),
    mode: z.enum(['relative_db', 'absolute_db']).default('relative_db'),
    start_sec: z.number().min(0),
    end_sec: z.number().positive(),
    delta_db: z.number().optional(),
    target_db: z.number().optional(),
    fade_in_sec: z.number().min(0).optional().default(0),
    fade_out_sec: z.number().min(0).optional().default(0),
    preserve_existing: z.boolean().optional().default(true),
    operation_id: z.string(),
    dry_run: z.boolean().optional().default(true),
  },
  wrapSerial('automation_preview', (a) => ops.automationPreview(a)),
);

// 7. Export & Audio Verify
// mixdown_export returns job_id immediately when wait=false (default) while the background export still holds the Cubase mutex.
server.tool(
  'mixdown_export',
  'Export Stereo Out WAV (44.1 kHz / 24 bit default) via Export Audio Mixdown. Defaults to async (wait=false): returns job_id immediately so callers can poll job_status or cancel via job_cancel while Cubase exports.',
  {
    project_id: z.string().optional(),
    out_dir: z.string(),
    name: z.string(),
    allow_overwrite: z.boolean().optional().default(false),
    sample_rate_hz: z.number().int().optional().default(44100),
    bit_depth: z.number().int().optional().default(24),
    timeout_sec: z.number().int().optional().default(180),
    wait: z.boolean().optional().default(false),
  },
  wrapImmediate('mixdown_export', (a) => ops.mixdownExport(a)),
);

server.tool(
  'audio_verify',
  'Analyze a WAV file for sample rate, bit depth, frames, duration, LUFS, true peak dBTP, clipping, lag, or bit-exact 24-bit integer PCM stem sum.',
  {
    path: z.string(),
    reference_path: z.string().optional(),
    stem_paths: z.array(z.string()).optional(),
    lag_timestamps_sec: z.array(z.number()).optional(),
  },
  wrapImmediate('audio_verify', (a) => ops.audioVerify(a)),
);

server.tool(
  'audio_compare_ab',
  'Build LUFS-matched A/B comparison WAV clips and a stitched full comparison file with logged order and match gains.',
  {
    reference_wav: z.string(),
    candidate_wav: z.string(),
    out_dir: z.string(),
    segments: z.array(z.tuple([z.number(), z.number()])),
    label_a: z.string().optional().default('A_reference'),
    label_b: z.string().optional().default('B_candidate'),
  },
  wrapImmediate('audio_compare_ab', (a) => ops.audioCompareAb(a)),
);

// 8. Jobs & Safety Verification (NOT blocked behind the long Cubase mutex!)
server.tool(
  'job_status',
  'Immediately query status, progress, cancel_state, and residual_file of a running/completed/cancelled export job (never blocked by the export queue).',
  { job_id: z.string() },
  wrapImmediate('job_status', ({ job_id }) => {
    const j = store.getJob(job_id);
    return j ? { ok: true, job: j } : { ok: false, status: 'failed', error: { error_code: 'JOB_NOT_FOUND', message: `Unknown job_id: ${job_id}` } };
  }),
);

server.tool(
  'job_cancel',
  'Immediately request cancellation of a running export job (never blocked by the export queue). Distinguishes cancel_requested, wait_stopped_cubase_unconfirmed, and cancelled_confirmed.',
  { job_id: z.string() },
  wrapImmediate('job_cancel', ({ job_id }) => store.requestCancel(job_id)),
);

server.tool(
  'source_hashes_verify',
  'Verify SHA-256 hashes of read-only source CPR and stems match the pre-test baseline.',
  {},
  wrapImmediate('source_hashes_verify', () => ops.verifySourceHashes()),
);

async function shutdown() {
  await midiBridge.close();
  await worker.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
logLine('INFO', 'cubase-le16-mcp stdio server ready', { rootDir: CONFIG.rootDir, version: '0.2.0' });
