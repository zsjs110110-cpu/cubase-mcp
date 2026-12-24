import fs from 'node:fs';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Acquire an exclusive cross-process lock using atomic O_CREAT|O_EXCL ('wx').
 * Uses an OS-visible lock file with owner PID/timestamp so stale locks from
 * crashed processes can be reclaimed safely.
 */
export async function acquireCrossProcessLock(
  lockFilePath,
  { owner = {}, timeoutMs = 180000, pollMs = 50, staleAfterMs = 15000 } = {},
) {
  const resolved = path.resolve(lockFilePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const payload = JSON.stringify({
    token,
    pid: process.pid,
    acquired_at: new Date().toISOString(),
    acquired_ms: Date.now(),
    owner,
  });

  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(resolved, 'wx');
      try {
        fs.writeSync(fd, payload, null, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return {
        lockFilePath: resolved,
        token,
        released: false,
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Check whether the lock holder is dead (stale lock recovery)
      try {
        const raw = fs.readFileSync(resolved, 'utf8');
        const info = JSON.parse(raw);
        const ageMs = Date.now() - (Number(info.acquired_ms) || 0);
        if (info.pid && !isPidAlive(Number(info.pid)) && ageMs > 500) {
          // Only reclaim dead-PID lock; use rename-then-recreate pattern cautiously
          const staleStat = fs.statSync(resolved);
          if (Date.now() - staleStat.mtimeMs > 500) {
            try {
              fs.unlinkSync(resolved);
              continue;
            } catch {
              // another contender may have raced us
            }
          }
        } else if (!info.pid && ageMs > staleAfterMs) {
          try {
            fs.unlinkSync(resolved);
            continue;
          } catch {
            // ignore race
          }
        }
      } catch {
        // Lock file may be mid-write or just released; check age before reclaiming
        try {
          const st = fs.statSync(resolved);
          if (Date.now() - st.mtimeMs > staleAfterMs) {
            fs.unlinkSync(resolved);
            continue;
          }
        } catch {
          continue;
        }
      }

      if (Date.now() >= deadline) {
        const lockErr = new Error(`CROSS_PROCESS_LOCK_TIMEOUT: could not acquire ${resolved} within ${timeoutMs}ms`);
        lockErr.error_code = 'LOCK_TIMEOUT';
        throw lockErr;
      }
      await sleep(pollMs);
    }
  }
}

export function releaseCrossProcessLock(handle) {
  if (!handle || handle.released) return;
  handle.released = true;
  try {
    if (!fs.existsSync(handle.lockFilePath)) return;
    const raw = fs.readFileSync(handle.lockFilePath, 'utf8');
    const info = JSON.parse(raw);
    if (info && info.token === handle.token) {
      fs.unlinkSync(handle.lockFilePath);
    }
  } catch {
    // ignore if already removed or unreadable
  }
}

export async function withCrossProcessLock(lockFilePath, fn, opts = {}) {
  const handle = await acquireCrossProcessLock(lockFilePath, opts);
  try {
    return await fn(handle);
  } finally {
    releaseCrossProcessLock(handle);
  }
}
