import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { CONFIG, logLine } from './config.mjs';

export class MidiRemoteBridge {
  constructor() {
    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.outPort = CONFIG.midiOutPort || 'CubaseMCP_To_Cubase';
    this.inPort = CONFIG.midiInPort || 'CubaseMCP_From_Cubase';
    this.lastStatus = null;
  }

  _ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }
    logLine('INFO', 'Starting persistent WinMM MIDI Remote worker', { script: CONFIG.midiWorkerPs1 });
    this.proc = spawn(
      process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', CONFIG.midiWorkerPs1],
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
        logLine('WARN', 'Non-JSON line from midi_worker stdout', { line: s.slice(0, 200) });
        return;
      }
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error || 'MIDI worker error'));
      }
    });
    this.proc.stderr.on('data', (chunk) => {
      logLine('WARN', 'midi_worker stderr', { text: chunk.toString('utf8').trim().slice(0, 300) });
    });
    this.proc.on('exit', (code, signal) => {
      logLine('INFO', 'WinMM MIDI worker exited', { code, signal });
      for (const [id, p] of this.pending.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error(`MIDI worker exited (code=${code}) on request ${id}`));
      }
      this.pending.clear();
      this.connected = false;
      this.proc = null;
    });
  }

  _send(cmd, params = {}, timeoutMs = 8000) {
    this._ensureStarted();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MIDI worker timeout (${timeoutMs}ms) on cmd=${cmd}`));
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

  async ensureConnected({ forcePing = false } = {}) {
    if (this.connected && !forcePing) {
      return true;
    }
    try {
      const ports = await this._send('list_ports', {}, 4000);
      const hasOut = (ports.outputs || []).some((n) => n.toLowerCase().includes(this.outPort.toLowerCase()));
      const hasIn = (ports.inputs || []).some((n) => n.toLowerCase().includes(this.inPort.toLowerCase()));
      if (!hasOut || !hasIn) {
        this.connected = false;
        return false;
      }
      if (!this.connected) {
        await this._send('connect', { out_port: this.outPort, in_port: this.inPort }, 4000);
      }
      const ping = await this._send('rpc', { op: 'ping', args: {}, timeout_ms: 2000 }, 3500);
      if (ping.data && ping.data.pong) {
        this.connected = true;
        this.lastStatus = ping.data;
        return true;
      }
      this.connected = false;
      return false;
    } catch (e) {
      this.connected = false;
      return false;
    }
  }

  async rpc(op, args = {}, timeoutMs = 6000) {
    const ok = await this.ensureConnected();
    if (!ok) {
      throw new Error('MIDI_REMOTE_UNAVAILABLE');
    }
    try {
      const res = await this._send('rpc', { op, args, timeout_ms: timeoutMs }, timeoutMs + 1500);
      return res.data;
    } catch (e) {
      if (String(e.message || '').includes('MIDI_RPC_TIMEOUT')) {
        this.connected = false;
      }
      throw e;
    }
  }

  async getStatusSnapshot() {
    try {
      const ok = await this.ensureConnected({ forcePing: true });
      if (!ok) {
        return { connected: false, ports: { out_port: this.outPort, in_port: this.inPort } };
      }
      const st = await this.rpc('status', {}, 2500);
      this.lastStatus = st;
      return {
        connected: true,
        ports: { out_port: this.outPort, in_port: this.inPort },
        ...st,
      };
    } catch (e) {
      return { connected: false, error: e.message, ports: { out_port: this.outPort, in_port: this.inPort } };
    }
  }

  async close() {
    if (!this.proc) return;
    try { await this._send('disconnect', {}, 1500); } catch { /* ignore */ }
    try { await this._send('quit', {}, 1500); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
    this.connected = false;
    this.proc = null;
  }
}
