import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(import.meta.dirname, '..');
const WORKER_PS1 = path.join(ROOT, 'win32', 'cubase_worker.ps1');
const PROBE_CPR = path.join(ROOT, 'runs', 'probe_copy', 'Hoshi_Native_probe.cpr');
const CUBASE_EXE = 'C:\\Program Files\\Steinberg\\Cubase 16\\Cubase 16.exe';
const SHOTS = path.join(ROOT, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

class Worker {
  constructor() {
    this.proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WORKER_PS1], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      const s = line.trim();
      if (!s) return;
      try {
        const msg = JSON.parse(s);
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.ok) p.resolve(msg);
          else p.reject(new Error(msg.error || 'worker error'));
        }
      } catch (e) {
        process.stderr.write(`[worker-raw] ${s}\n`);
      }
    });
    this.proc.stderr.on('data', (d) => process.stderr.write(`[ps-err] ${d}`));
  }
  call(cmd, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout calling ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n');
    });
  }
  async close() {
    try { await this.call('quit', {}, 3000); } catch {}
    this.proc.kill();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const mode = process.argv[2] || 'advance_and_probe';
  const w = new Worker();
  try {
    const ping = await w.call('ping');
    console.log('PING:', JSON.stringify(ping));

    let procs = (await w.call('list_processes')).processes;
    console.log('PROCS:', JSON.stringify(procs));
    if (!procs.length) {
      throw new Error('No Cubase process running');
    }
    let pid = procs[0].pid;

    let wins = (await w.call('list_windows', { pid })).windows;
    console.log('WINS_BEFORE:', JSON.stringify(wins.map(x => ({ hwnd: x.hwnd, title: x.title, w: x.width, h: x.height, has_menu: x.has_menu }))));

    if (mode === 'advance_and_probe') {
      // 1. If Safe Mode dialog is up, OCR its OK button (keeping default "使用当前应用程序设置") and click it
      const safeWin = wins.find((x) => x.title.includes('安全启动模式'));
      if (safeWin) {
        const ocr = await w.call('ocr_window', { hwnd: safeWin.hwnd, pid, lang: 'zh-Hans-CN', upscale: 2.0 });
        console.log('SAFEMODE_OCR_LINES:', ocr.lines.map(l => l.text));
        // Click OK button at bottom-right area (verified from safemode_ps.png: OK button ~ (w-135, h-30))
        let okX = safeWin.width - 135;
        let okY = safeWin.height - 30;
        for (const ln of ocr.lines) {
          for (const wd of ln.words) {
            if (wd.text.trim() === 'OK' || wd.text.trim() === '确定') {
              okX = Math.round(wd.x + wd.w / 2);
              okY = Math.round(wd.y + wd.h / 2);
            }
          }
        }
        console.log(`Clicking Safe Mode OK at (${okX}, ${okY})`);
        await w.call('interactive_click', { hwnd: safeWin.hwnd, pid, x: okX, y: okY, wait_ms: 800 });
        // Wait for Hub or main window
        for (let i = 0; i < 25; i++) {
          await sleep(1500);
          wins = (await w.call('list_windows', { pid })).windows;
          const hub = wins.find((x) => x.title.includes('Hub'));
          const proj = wins.find((x) => x.has_menu && x.width >= 600);
          if (hub || proj) {
            console.log(`After ${((i + 1) * 1.5).toFixed(1)}s: found ${hub ? 'Hub' : 'Project'}`);
            break;
          }
        }
      }

      // 2. Capture Hub and open our disposable copy Hoshi_Native_probe.cpr
      wins = (await w.call('list_windows', { pid })).windows;
      console.log('WINS_HUB:', JSON.stringify(wins.map(x => ({ hwnd: x.hwnd, title: x.title, w: x.width, h: x.height, has_menu: x.has_menu }))));
      const hub = wins.find((x) => x.title.includes('Hub'));
      if (hub) {
        await w.call('screenshot', { hwnd: hub.hwnd, pid, out_path: path.join(SHOTS, 'probe_hub.png') });
        console.log('Opening probe copy via Cubase exe argument:', PROBE_CPR);
        await w.call('open_file', { exe: CUBASE_EXE, file_path: PROBE_CPR });
        // Wait for project window with menu bar
        for (let i = 0; i < 30; i++) {
          await sleep(1500);
          procs = (await w.call('list_processes')).processes;
          if (!procs.length) continue;
          pid = procs[0].pid;
          wins = (await w.call('list_windows', { pid })).windows;
          const proj = wins.find((x) => x.has_menu && x.width >= 800 && (x.title.includes('Hoshi_Native_probe') || x.title.includes('工程')));
          if (proj) {
            console.log(`Project opened after ${((i + 1) * 1.5).toFixed(1)}s: hwnd=${proj.hwnd} title=${proj.title}`);
            await sleep(2500);
            break;
          }
        }
      }
    }

    // 3. Probe main project window
    wins = (await w.call('list_windows', { pid })).windows;
    console.log('WINS_AFTER:', JSON.stringify(wins.map(x => ({ hwnd: x.hwnd, title: x.title, w: x.width, h: x.height, has_menu: x.has_menu, dpi: x.dpi }))));
    const proj = wins.find((x) => x.has_menu && x.width >= 800);
    if (proj) {
      const shotPath = path.join(SHOTS, 'probe_project_main.png');
      const shot = await w.call('screenshot', { hwnd: proj.hwnd, pid, out_path: shotPath });
      const menu = await w.call('list_menu', { hwnd: proj.hwnd, pid });
      const children = await w.call('list_children', { hwnd: proj.hwnd, pid });
      const uia = await w.call('uia_tree', { hwnd: proj.hwnd, pid, max_nodes: 80, max_depth: 4 });
      const out = {
        probed_at: new Date().toISOString(),
        pid,
        window: proj,
        screenshot: shot,
        menu_count: menu.items.length,
        children_count: children.children.length,
        children_sample: children.children.slice(0, 40),
        uia_count: uia.count,
        uia_nodes: uia.nodes,
      };
      fs.writeFileSync(path.join(ROOT, 'runs', 'probe_project_summary.json'), JSON.stringify(out, null, 2), 'utf8');
      fs.writeFileSync(path.join(ROOT, 'runs', 'probe_project_menu.json'), JSON.stringify(menu.items, null, 2), 'utf8');
      console.log(`SAVED project summary: menu=${menu.items.length}, children=${children.children.length}, uia=${uia.count}`);
    }
  } finally {
    await w.close();
  }
}

main().catch((e) => {
  console.error('PROBE_ERR:', e);
  process.exit(1);
});
