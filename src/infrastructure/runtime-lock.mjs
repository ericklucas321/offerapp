import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// A recovery guard older than this was left by a process that crashed mid-recovery.
const RECOVERY_STALE_MS = 30_000;

function bootTime() {
  return Date.now() - os.uptime() * 1000;
}

function claimRecovery(recovery, text) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(recovery, text, { flag: 'wx', mode: 0o600 });
      return;
    } catch (guard) {
      if (guard.code !== 'EEXIST') throw guard;
      let age;
      try {
        age = Date.now() - fs.statSync(recovery).mtimeMs;
      } catch (stat) {
        if (stat.code === 'ENOENT') continue;
        throw stat;
      }
      if (attempt > 0 || age < RECOVERY_STALE_MS) throw new Error('runtime_already_running');
      fs.rmSync(recovery, { force: true });
    }
  }
  throw new Error('runtime_already_running');
}

export function acquireRuntimeLock(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const filename = path.join(dataDir, '.offer-runtime.lock');
  const recovery = path.join(dataDir, '.offer-runtime-recovery.lock');
  const text = JSON.stringify({ pid: process.pid, token: randomUUID(), startedAt: Date.now() });
  let recovering = false;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.writeFileSync(filename, text, { flag: 'wx', mode: 0o600 });
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try {
            if (fs.readFileSync(filename, 'utf8') === text) fs.unlinkSync(filename);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!recovering) {
          claimRecovery(recovery, text);
          recovering = true;
        }
        let existing;
        try {
          existing = JSON.parse(fs.readFileSync(filename, 'utf8'));
        } catch (read) {
          if (read.code === 'ENOENT') continue;
          throw new Error('runtime_lock_invalid');
        }
        if (!Number.isSafeInteger(existing.pid) || existing.pid < 1)
          throw new Error('runtime_lock_invalid');
        // A lock written before the last boot cannot belong to a live process,
        // even if Windows has since reused its PID.
        const beforeBoot = Number.isFinite(existing.startedAt) && existing.startedAt < bootTime();
        if (!beforeBoot) {
          try {
            process.kill(existing.pid, 0);
            throw new Error('runtime_already_running');
          } catch (alive) {
            if (alive.code !== 'ESRCH') throw alive;
          }
        }
        fs.unlinkSync(filename);
      }
    }
    throw new Error('runtime_already_running');
  } finally {
    if (recovering) {
      try {
        if (fs.readFileSync(recovery, 'utf8') === text) fs.unlinkSync(recovery);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}
