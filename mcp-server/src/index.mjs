import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CONFIG, logLine } from './config.mjs';
import { CubaseOps } from './cubase_ops.mjs';
import { MidiRemoteBridge } from './midi_bridge.mjs';
import { SessionStore } from './state.mjs';
import { Win32Worker } from './worker.mjs';

const worker = new Win32Worker();
const midiBridge = new MidiRemoteBridge();
const store = new SessionStore();
const ops = new CubaseOps(worker, store, midiBridge);

const server = new McpServer({
  name: 'cubase-le16-mcp',
  version: '0.1.0',
});

function jsonReply(obj) {
  return {
    content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
    isError: obj?.ok === false && obj?.status === 'failed',
  };
}

function wrapSerial(name, fn) {
  return async (args) => {
    try {
      const res = await worker.runExclusive(() => fn(args || {}));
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
  'List Cubase LE 16 process, version, active project window, modal dialogs, integrity level, and project-switch status.',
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
  'Create a new blank Cubase LE 16 project in an isolated directory (44.1 kHz / 24 bit default) and save the initial CPR.',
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
  'Copy a CPR and its Audio/ folder to an isolated run directory, open the copy in Cubase LE 16, confirm its new working directory, and inspect Pool ownership.',
  {
    source_cpr: z.string().describe('Absolute path to source .cpr file (opened read-only for copying)'),
    run_label: z.string().optional().default('copy').describe('Label for isolated run directory under runs/'),
  },
  wrapSerial('project_open_copy', (a) => ops.projectOpenCopy(a)),
);

server.tool(
  'project_inspect',
  'Inspect active project working directory, Pool external-file count, window binding, and revision.',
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
  'Save, close, and reopen the active project copy, rebinding to the new window handle and bumping revision.',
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
  'Set track fader volume_db, pan_pct, mute, solo, auto_read, or auto_write by stable track_id (or unambiguous name). Uses silent zero-focus MIDI Remote DirectAccess when connected, with Win32 Edit fallback.',
  {
    project_id: z.string().optional(),
    track_id: z.string().describe('Stable track_id from tracks_list'),
    volume_db: z.number().min(-120).max(6.02).optional(),
    pan_pct: z.number().min(-100).max(100).optional(),
    mute: z.boolean().optional(),
    solo: z.boolean().optional(),
    auto_read: z.boolean().optional(),
    auto_write: z.boolean().optional(),
  },
  wrapSerial('track_set', (a) => ops.trackSet(a)),
);

// 4. Channel EQ
server.tool(
  'channel_eq_get',
  'Read all 4 Channel EQ bands (1 LO, 2 LMF, 3 HMF, 4 HI) gain_db, freq_hz, and q_factor via native Edit readback.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
  },
  wrapSerial('channel_eq_get', (a) => ops.channelEqGet(a)),
);

server.tool(
  'channel_eq_set',
  'Update specific Channel EQ bands while preserving untouched bands; creates pre-edit snapshot and verifies via Edit readback.',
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
  },
  wrapSerial('channel_eq_set', (a) => ops.channelEqSet(a)),
);

// 5. FX Inspection & Control
server.tool(
  'fx_list',
  'List Insert slots and Channel Strip modules on a track with exact DAWproject readback, distinguishing slot_kind insert vs channel_strip vs channel_eq.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
  },
  wrapSerial('fx_list', (a) => ops.fxList(a)),
);

server.tool(
  'fx_add',
  'Activate Channel Strip Standard Compressor or insert RoomWorks SE into an empty Insert slot (refuses silent overwrite if occupied).',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert']),
    plugin_name: z.string(),
    slot_index: z.number().int().min(1).max(4).optional().default(1),
  },
  wrapSerial('fx_add', (a) => ops.fxAdd(a)),
);

server.tool(
  'fx_set',
  'Update parameters on Channel Strip Standard Compressor (threshold_db, ratio, attack_ms, hold_ms, release_ms, analysis_pct, makeup_db, dry_mix_pct, auto_makeup) or Insert RoomWorks SE (predelay_ms, reverb_time_sec, diffusion_pct, low_level_pct, high_level_pct, mix_pct) with readback verification.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert']),
    plugin_name: z.string(),
    params: z.record(z.union([z.number(), z.boolean(), z.string()])),
  },
  wrapSerial('fx_set', (a) => ops.fxSet(a)),
);

server.tool(
  'fx_bypass',
  'Set bypass state on Channel EQ, Channel Strip Standard Compressor, or Insert RoomWorks SE and verify via DAWproject XML.',
  {
    project_id: z.string().optional(),
    track_id: z.string(),
    slot_kind: z.enum(['channel_strip', 'insert', 'channel_eq']),
    plugin_name: z.string(),
    bypassed: z.boolean(),
  },
  wrapSerial('fx_bypass', (a) => ops.fxBypass(a)),
);

// 6. Automation Read & Preview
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
  'Apply volume automation edits (relative_db preserving existing curve, absolute_db, or explicit set_points) through native Cubase UI + Info Line Edit, guarded by revision, operation_id idempotency, snapshot backup, and DAWproject XML verification.',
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
    dry_run: z.boolean().optional().default(false),
    ensure_read_on: z.boolean().optional().default(true),
  },
  wrapSerial('automation_apply', (a) => ops.automationApply(a)),
);

server.tool(
  'automation_preview',
  'Preview a relative_db or absolute_db volume automation edit with fade ramps, boundary interpolation, revision check, and operation_id idempotency.',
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
server.tool(
  'mixdown_export',
  'Export Stereo Out WAV (44.1 kHz / 24 bit default) via Export Audio Mixdown with overwrite protection, stability wait, and full audio verification.',
  {
    project_id: z.string().optional(),
    out_dir: z.string(),
    name: z.string(),
    allow_overwrite: z.boolean().optional().default(false),
    sample_rate_hz: z.number().int().optional().default(44100),
    bit_depth: z.number().int().optional().default(24),
    timeout_sec: z.number().int().optional().default(180),
  },
  wrapSerial('mixdown_export', (a) => ops.mixdownExport(a)),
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
  wrapSerial('audio_verify', (a) => ops.audioVerify(a)),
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
  wrapSerial('audio_compare_ab', (a) => ops.audioCompareAb(a)),
);

// 8. Jobs & Safety Verification
server.tool(
  'job_status',
  'Query status and progress of a long-running export job.',
  { job_id: z.string() },
  wrapSerial('job_status', ({ job_id }) => {
    const j = store.getJob(job_id);
    return j ? { ok: true, job: j } : { ok: false, status: 'failed', error: { error_code: 'JOB_NOT_FOUND', message: `Unknown job_id: ${job_id}` } };
  }),
);

server.tool(
  'job_cancel',
  'Request cancellation of a running long job.',
  { job_id: z.string() },
  wrapSerial('job_cancel', ({ job_id }) => store.requestCancel(job_id)),
);

server.tool(
  'source_hashes_verify',
  'Verify SHA-256 hashes of read-only source CPR and stems match the pre-test baseline.',
  {},
  wrapSerial('source_hashes_verify', () => ops.verifySourceHashes()),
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
logLine('INFO', 'cubase-le16-mcp stdio server ready', { rootDir: CONFIG.rootDir });
