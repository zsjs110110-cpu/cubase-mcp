import { execFile, spawn } from 'node:child_process';
import readline from 'node:readline';
import { CONFIG, logLine } from './config.mjs';

export class Win32Worker {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.queue = Promise.resolve();
  }

  _ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    logLine('INFO', 'Starting persistent PowerShell Win32 worker', { script: CONFIG.workerPs1 });
    this.proc = spawn(
      process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CONFIG.workerPs1],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: process.env },
    );
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      let msg;
      try {
        msg = JSON.parse(s);
      } catch {
        logLine('WARN', 'Non-JSON line from worker stdout', { line: s.slice(0, 200) });
        return;
      }
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error || 'Win32 worker error'));
      }
    });
    this.proc.stderr.on('data', (chunk) => {
      logLine('WARN', 'worker stderr', { text: chunk.toString('utf8').trim().slice(0, 300) });
    });
    this.proc.on('exit', (code, signal) => {
      logLine('INFO', 'Win32 worker exited', { code, signal });
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(`Win32 worker exited (code=${code}) while executing request ${id}`));
      }
      this.pending.clear();
      this.proc = null;
    });
  }

  call(cmd, params = {}, timeoutMs = 30000) {
    this._ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Win32 worker timeout (${timeoutMs}ms) on cmd=${cmd}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n', 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  runExclusive(fn) {
    const next = this.queue.then(() => fn(), () => fn());
    this.queue = next.catch(() => {});
    return next;
  }

  async close() {
    if (!this.proc) return;
    try {
      await this.call('quit', {}, 2500);
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
    this.proc = null;
  }
}

export function runPythonCli(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(
      CONFIG.pythonExe,
      ['-m', 'cubase_mcp.cli', ...args],
      {
        cwd: CONFIG.rootDir,
        timeout: timeoutMs,
        maxBuffer: 20 * 1024 * 1024,
        env: {
          ...process.env,
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
          PYTHONPATH: `${CONFIG.rootDir}\\src`,
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          logLine('ERROR', 'Python CLI failed', { args, err: err.message, stderr: stderr?.slice(0, 500) });
          return reject(new Error(`Python CLI failed: ${stderr || err.message}`));
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          resolve(parsed);
        } catch (parseErr) {
          reject(new Error(`Python CLI returned invalid JSON: ${parseErr.message}; raw=${stdout.slice(0, 300)}`));
        }
      },
    );
  });
}
