// Worker thread entry point. Handles RPC init/search/dispose per project key.
// Adapted from Kilo Code's indexing-worker.ts (MIT).
import { format } from "node:util"
import * as path from "node:path"
import { parentPort } from "node:worker_threads"
import type { Request, Result, Event } from "../shared/protocol.ts"
import { CodeIndexManager } from "./index-manager.ts"
import { setWorkerLogSink, type LogEntry } from "./log.ts"
import { installClock, uninstallClock, tickClock } from "./clock.ts"

const post = (message: Result | Event) => {
  parentPort?.postMessage(message)
}

function sendLog(level: LogEntry["level"], args: unknown[]): void {
  const message = format(...args)
  post({ type: "event", event: "log", data: { level, message } })
}

setWorkerLogSink({
  debug: (...args) => sendLog("debug", args),
  info: (...args) => sendLog("info", args),
  warn: (...args) => sendLog("warn", args),
  error: (...args) => sendLog("error", args),
})

const managers = new Map<string, CodeIndexManager>()
const queues = new Map<string, Promise<void>>()

async function dispose(key: string): Promise<void> {
  const manager = managers.get(key)
  if (!manager) return
  managers.delete(key)
  await manager.dispose()
}

async function init(request: Extract<Request, { method: "init" }>): Promise<void> {
  await dispose(request.key)
  const manager = new CodeIndexManager(request.input.directory, pathToIndexingDir(request.input.directory, request.input.root))
  managers.set(request.key, manager)

  manager.onProgressUpdate.on(() => {
    post({ type: "event", key: request.key, event: "status", data: manager.getStatus() })
  })

  await manager.initialize(request.input)
  post({ type: "result", id: request.id, method: "init", ok: true, value: manager.getStatus() })
}

function pathToIndexingDir(directory: string, root: string): string {
  // Index data lives in <project>/.pi/indexing. Use the workspace root for
  // the config dir so caches/DBs are keyed by project, not by session cwd.
  const rootDir = root || directory
  return path.join(rootDir, ".pi", "indexing")
}

async function handle(request: Request): Promise<void> {
  try {
    // Test-only time machine (clock.*) — global, not per-project. Must run
    // before any pipeline timer is armed, so the harness installs it right
    // after spawn. Keyed like everything else for request ordering.
    if (request.method === "clock.install") {
      await installClock()
      post({ type: "result", id: request.id, method: "clock.install", ok: true, value: undefined })
      return
    }

    if (request.method === "clock.tick") {
      await tickClock(request.input.ms)
      post({ type: "result", id: request.id, method: "clock.tick", ok: true, value: undefined })
      return
    }

    if (request.method === "clock.uninstall") {
      uninstallClock()
      post({ type: "result", id: request.id, method: "clock.uninstall", ok: true, value: undefined })
      return
    }

    if (request.method === "dispose") {
      await dispose(request.key)
      post({ type: "result", id: request.id, method: "dispose", ok: true, value: undefined })
      return
    }

    if (request.method === "search") {
      const value = await managers.get(request.key)?.searchIndex(request.input.query, request.input.directoryPrefix)
      post({ type: "result", id: request.id, method: "search", ok: true, value: value ?? [] })
      return
    }

    await init(request)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    post({ type: "result", id: request.id, method: request.method, ok: false, error })
  }
}

parentPort?.on("message", (request: Request) => {
  const prior = queues.get(request.key) ?? Promise.resolve()
  const task = prior.then(() => handle(request))
  const queued = task.finally(() => {
    if (queues.get(request.key) === queued) queues.delete(request.key)
  })
  queues.set(request.key, queued)
})

// Keep the worker alive; the main thread closes it via dispose or terminate().
export {}
