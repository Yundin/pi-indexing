// Cross-process lock for a project's LanceDB dataset. LanceDB supports only
// one writer at a time, and separate pi processes (e.g. two sessions on the
// same project) would otherwise corrupt the index by writing concurrently.
// A lock file (`.pi/indexing/indexing.lock`) with the owning pid is used;
// stale locks (dead pid) are reclaimed.
import { writeFile, readFile, unlink, mkdir } from "node:fs/promises"
import path from "node:path"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("indexing-lock")

export type LockHandle = {
  release: () => Promise<void>
}

/** Result of an acquisition attempt: a handle to release, or a notice that
 * another live process owns the lock (with its pid, when readable). */
export type LockResult = LockHandle | { locked: true; ownerPid?: number }

export function isLocked(result: LockResult | undefined): result is { locked: true; ownerPid?: number } {
  return result !== undefined && "locked" in result
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Tries to acquire the indexing lock for a project. Returns a handle with
 * `release()`, or `{ locked: true, ownerPid }` when another live process holds
 * the lock.
 */
export async function acquireProjectLock(indexingDir: string, pid: number = process.pid): Promise<LockResult> {
  const lockPath = path.join(indexingDir, "indexing.lock")
  await mkdir(indexingDir, { recursive: true })

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid, time: Date.now() }), { flag: "wx" })
      return {
        release: async () => {
          try {
            await unlink(lockPath)
          } catch {
            // already gone
          }
        },
      }
    } catch {
      // Lock exists. Check whether the owner is still alive; reclaim if stale.
      let ownerPid: number | undefined
      try {
        const raw = await readFile(lockPath, "utf8")
        ownerPid = (JSON.parse(raw) as { pid?: number }).pid
      } catch {
        // unreadable/corrupt lock file — treat as stale
      }
      if (ownerPid !== undefined && isProcessAlive(ownerPid)) {
        log.info(`project is locked by pid ${ownerPid}; skipping indexing`)
        return { locked: true, ownerPid }
      }
      // Stale lock — remove and retry.
      try {
        await unlink(lockPath)
      } catch {
        // raced with another process; retry the loop
      }
    }
  }
  return { locked: true, ownerPid: undefined }
}
