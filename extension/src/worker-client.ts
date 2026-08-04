// Worker client for the main thread: a single shared worker thread handling
// multiple projects keyed by absolute path. Adapted from Kilo Code (MIT).
import { Worker } from "node:worker_threads"
import type { InitInput, IndexingStatus, LogEntry, Message, Request, Result, VectorStoreSearchResult, WorkerError } from "../shared/protocol.ts"
import { createServiceLog } from "../worker/log.ts"
import { RPC_TIMEOUT_MS } from "../worker/constants.ts"

const log = createServiceLog("indexing-worker-client")

export type WorkerHooks = {
  status(key: string, status: IndexingStatus): void
  log(entry: LogEntry): void
  error(key: string, error: WorkerError): void
}

export type WorkerDriver = {
  init(key: string, input: InitInput): Promise<IndexingStatus>
  search(key: string, query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]>
  dispose(key: string): Promise<void>
}

type PendingRequest = {
  resolve(message: Result): void
  reject(err: unknown): void
}

type Channel = {
  task: Worker
  pending: Map<number, PendingRequest>
  id: number
  stopped: boolean
}

let shared: Channel | undefined

function channel(): Channel {
  if (shared && !shared.stopped) return shared

  const file = new URL("../worker/indexing-worker.ts", import.meta.url)
  const state: Channel = {
    task: new Worker(file, { type: "module", ref: false }),
    pending: new Map(),
    id: 0,
    stopped: false,
  }
  // ref:false in the constructor is not sufficient on some Node versions;
  // unref() explicitly so the worker never keeps the pi process alive.
  state.task.unref()

  const fail = (err: unknown) => {
    if (state.stopped) return
    state.stopped = true
    for (const item of state.pending.values()) item.reject(err)
    state.pending.clear()
    if (shared === state) shared = undefined
  }

  state.task.on("message", (message: Message) => {
    if (message.type === "event") {
      if (message.event === "log") {
        hooks?.log(message.data)
        return
      }
      if (message.event === "status" && message.key) {
        hooks?.status(message.key, message.data)
        return
      }
      if (message.event === "error" && message.key) {
        hooks?.error(message.key, message.data)
        return
      }
      return
    }

    const request = state.pending.get(message.id)
    if (!request) return
    state.pending.delete(message.id)
    if (message.ok) {
      request.resolve(message)
    } else {
      request.reject(new Error(message.error))
    }
  })

  state.task.on("error", (err) => fail(err ?? new Error("Indexing worker crashed.")))
  state.task.on("exit", (code) => {
    if (code !== 0) fail(new Error(`Indexing worker exited with code ${code}.`))
  })

  shared = state
  return state
}

let hooks: WorkerHooks | undefined

export function setWorkerHooks(next: WorkerHooks): void {
  hooks = next
}

function call<T>(state: Channel, request: Omit<Request, "id">, read: (message: Result) => T): Promise<T> {
  if (state.stopped) return Promise.reject(new Error("Indexing worker is unavailable."))
  const id = state.id++
  const message: Request = { ...request, id }
  return new Promise<T>((resolve, reject) => {
    // Watchdog: never let a stalled worker hang the caller (e.g. the agent's
    // semantic_search) forever. Generous enough that legitimate slow
    // operations (embedding retries, compaction) finish inside it.
    const timer = setTimeout(() => {
      state.pending.delete(id)
      reject(new Error(`Indexing worker request "${message.method}" timed out after ${RPC_TIMEOUT_MS}ms.`))
    }, RPC_TIMEOUT_MS)
    timer.unref?.()
    state.pending.set(id, {
      resolve(result) {
        clearTimeout(timer)
        try {
          resolve(read(result))
        } catch (err) {
          reject(err)
        }
      },
      reject(err) {
        clearTimeout(timer)
        reject(err)
      },
    })
    state.task.postMessage(message)
  })
}

export const IndexingWorker: WorkerDriver = {
  async init(key, input) {
    const state = channel()
    const result = await call(
      state,
      { type: "request", key, method: "init", input },
      (message) => (message as Extract<Result, { method: "init" }>).value,
    )
    return result
  },

  async search(key, query, directoryPrefix) {
    const state = channel()
    const result = await call(
      state,
      { type: "request", key, method: "search", input: { query, directoryPrefix } },
      (message) => (message as Extract<Result, { method: "search" }>).value,
    )
    return result
  },

  async dispose(key) {
    const state = channel()
    await call(
      state,
      { type: "request", key, method: "dispose", input: undefined },
      () => undefined,
    )
  },
}

/** Tears down the shared worker (used on session shutdown). */
export async function shutdownWorker(): Promise<void> {
  const state = shared
  if (!state || state.stopped) return
  state.stopped = true
  shared = undefined
  for (const item of state.pending.values()) item.reject(new Error("Indexing worker shut down."))
  state.pending.clear()
  await state.task.terminate().catch(() => {})
  log.info("indexing worker terminated")
}
