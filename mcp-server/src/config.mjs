import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const MCP_SERVER_DIR = path.resolve(__dirname, '..');
export const ROOT_DIR = path.resolve(MCP_SERVER_DIR, '..');

export const CONFIG = {
  rootDir: ROOT_DIR,
  workerPs1: path.join(ROOT_DIR, 'win32', 'cubase_worker.ps1'),
  midiWorkerPs1: path.join(ROOT_DIR, 'win32', 'midi_worker.ps1'),
  midiOutPort: process.env.CUBASE_MIDI_OUT || 'CubaseMCP_To_Cubase',
  midiInPort: process.env.CUBASE_MIDI_IN || 'CubaseMCP_From_Cubase',
  pythonExe: path.join(ROOT_DIR, '.venv', 'Scripts', 'python.exe'),
  cubaseExe: process.env.CUBASE_EXE || 'C:\\Program Files\\Steinberg\\Cubase 16\\Cubase 16.exe',
  runsDir: path.join(ROOT_DIR, 'runs'),
  logsDir: path.join(ROOT_DIR, 'logs'),
  screenshotsDir: path.join(ROOT_DIR, 'screenshots'),
  stateFile: path.join(ROOT_DIR, 'runs', 'state.json'),
  lockFile: path.join(ROOT_DIR, 'runs', 'cubase_mcp.lock'),
  serverLogFile: path.join(ROOT_DIR, 'logs', 'server.log'),
  sourceHashBaseline: path.join(ROOT_DIR, 'runs', 'source_hashes_before.json'),
  defaultSampleRateHz: 44100,
  defaultBitDepth: 24,
  // Strictly read-only reference directories (mutations are always refused)
  protectedPaths: [
    'G:\\术力口\\星が瞬くこんな夜に_v15_Cubase_LE实验\\Native',
    'G:\\术力口\\星が瞬くこんな夜に_游戏版_v15_呼吸与颤音\\混音分轨',
  ],
};

export function ensureDirs() {
  for (const d of [CONFIG.runsDir, CONFIG.logsDir, CONFIG.screenshotsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function logLine(level, msg, extra = undefined) {
  ensureDirs();
  const ts = new Date().toISOString();
  const line = extra !== undefined
    ? `[${ts}] [${level}] ${msg} ${JSON.stringify(extra)}`
    : `[${ts}] [${level}] ${msg}`;
  try {
    fs.appendFileSync(CONFIG.serverLogFile, line + '\n', 'utf8');
  } catch {
    // ignore log write errors
  }
  // Never write diagnostics to stdout (MCP stdio transport reserves stdout strictly for JSON-RPC)
  process.stderr.write(line + '\n');
}

export function isProtectedPath(targetPath) {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath).toLowerCase();
  for (const prot of CONFIG.protectedPaths) {
    const p = path.resolve(prot).toLowerCase();
    if (resolved === p || resolved.startsWith(p + path.sep)) {
      return true;
    }
  }
  return false;
}
