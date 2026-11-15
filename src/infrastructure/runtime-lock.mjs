import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// A recovery guard older than this was left by a process that crashed mid-recovery.
const RECOVERY_STALE_MS = 30_000;

// Boot time is derived from the wall clock, which can jump forward after the app started
// (time sync right after boot, manual or time-zone fix). A lock counts as written before the
// last boot only beyond this margin; within it the PID check decides.
export const BOOT_MARGIN_MS = 10 * 60_000;

export function bootTime() {
  return Date.now() - os.uptime() * 1000;
}

// Removes `file` only if it still holds `expected`. The rename is atomic, so of two processes
// that both judged the same file stale, only one removes it; a newer file written in between
// is put back instead of being deleted.
export function removeIfUnchanged(file, expected) {
  const tomb = `${file}.${randomUUID()}.stale`;
  try {
    fs.renameSync(file, tomb);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  const found = fs.readFileSync(tomb, 'utf8');
  if (found !== expected)
    try {
      fs.linkSync(tomb, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  fs.rmSync(tomb, { force: true });
  return found === expected;
}

function claimRecovery(recovery, text) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(recovery, text, { flag: 'wx', mode: 0o600 });
      return;
    } catch (guard) {
      if (guard.code !== 'EEXIST') throw guard;
      let age, content;
      try {
        age = Date.now() - fs.statSync(recovery).mtimeMs;
        content = fs.readFileSync(recovery, 'utf8');
      } catch (stat) {
        if (stat.code === 'ENOENT') continue;
        throw stat;
      }
      if (attempt > 0 || age < RECOVERY_STALE_MS) throw new Error('runtime_already_running');
      if (!removeIfUnchanged(recovery, content)) throw new Error('runtime_already_running');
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
        const beforeBoot =
          Number.isFinite(existing.startedAt) && existing.startedAt < bootTime() - BOOT_MARGIN_MS;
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
