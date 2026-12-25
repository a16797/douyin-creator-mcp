/**
 * Cross-process single-instance lock for the background publish worker.
 *
 * Acquires an OS-level SQLite `BEGIN EXCLUSIVE` transaction on a dedicated
 * lock database (`douyin_hub.worker.lock`). Because the OS kernel releases
 * file locks automatically if a process crashes or is SIGKILLed, there are
 * no stale PID lockfiles and no PID-reuse false positives.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CONFIG, formatIsoInTimezone } from "./config.mjs";

export const WORKER_LOCK_NAME = "douyin_hub.worker.lock";

// Keep strong references to live lock handles so GC can never silently close one.
const HELD_HANDLES = new Set();

export function acquireWorkerLock(dir, { timezone = DEFAULT_CONFIG.timezone } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, WORKER_LOCK_NAME);
  const infoPath = `${lockPath}.json`;
  const handle = new DatabaseSync(lockPath);

  try {
    // Brief busy_timeout avoids spurious misses when two processes race at startup.
    handle.exec("PRAGMA busy_timeout = 500; BEGIN EXCLUSIVE;");
  } catch (err) {
    handle.close();
    const primaryCode = Number(err?.errcode) & 0xff;
    if (primaryCode === 5 || /database is locked/i.test(String(err?.message))) {
      return null;
    }
    throw err;
  }

  HELD_HANDLES.add(handle);
  try {
    fs.writeFileSync(
      infoPath,
      `${JSON.stringify({ pid: process.pid, acquiredAt: formatIsoInTimezone(new Date(), timezone) }, null, 2)}\n`,
      "utf8"
    );
  } catch {
    // Diagnostic metadata only; the actual lock is the SQLite EXCLUSIVE transaction.
  }

  return {
    lockPath,
    release() {
      if (!HELD_HANDLES.delete(handle)) {
        return;
      }
      try {
        fs.rmSync(infoPath, { force: true });
      } catch {
        // Ignore cleanup errors on metadata file.
      }
      handle.close();
    },
  };
}

export function readWorkerLockHolder(dir) {
  try {
    const infoPath = path.join(dir, `${WORKER_LOCK_NAME}.json`);
    return JSON.parse(fs.readFileSync(infoPath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}
