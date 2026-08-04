// Worker RPC harness for integration tests: spawns the real indexing worker
// thread and drives it through the same protocol the extension uses.
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import type { IndexingStatus, InitInput, LogEntry, Message, Request, Result, VectorStoreSearchResult } from "../../shared/protocol.ts"

/** RPC key for the test-only clock — deliberately different from project keys
 * so clock.tick can be processed while a project-key request (e.g. init with
 * its awaited validation retries) is still in flight. */
const CLOCK_KEY = "__clock__"

export type StatusEvent = IndexingStatus & { at: number }

export class WorkerHarness {
  private worker: Worker
  private id = 0
  private pending = new Map<number, { resolve(m: Result): void; reject(e: unknown): void }>()
  statuses: StatusEvent[] = []
  logs: LogEntry[] = []
  errors: string[] = []

  private constructor(worker: Worker) {
    this.worker = worker
    worker.on("message", (message: Message) => {
      if (message.type === "event") {
        if (message.event === "status") this.statuses.push({ ...message.data, at: Date.now() })
        else if (message.event === "log") this.logs.push(message.data)
        else if (message.event === "error") this.errors.push(message.data.message)
        return
      }
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.ok) entry.resolve(message)
      else entry.reject(new Error(message.error))
    })
    worker.on("error", (err) => this.errors.push(`worker error: ${err?.message ?? err}`))
  }

  static spawn(): WorkerHarness {
    const workerPath = fileURLToPath(new URL("../../worker/indexing-worker.ts", import.meta.url))
    const worker = new Worker(workerPath, { type: "module", ref: false })
    worker.unref()
    return new WorkerHarness(worker)
  }

  private call(key: string, request: Omit<Request, "id">): Promise<Result> {
    const id = this.id++
    return new Promise<Result>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ ...request, id } satisfies Request)
    })
  }

  async init(key: string, input: InitInput): Promise<IndexingStatus> {
    const result = await this.call(key, { type: "request", key, method: "init", input })
    return (result as Extract<Result, { method: "init" }>).value
  }

  async search(key: string, query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]> {
    const result = await this.call(key, { type: "request", key, method: "search", input: { query, directoryPrefix } })
    return (result as Extract<Result, { method: "search" }>).value
  }

  async dispose(key: string): Promise<void> {
    await this.call(key, { type: "request", key, method: "dispose", input: undefined })
  }

  /** Installs the fake clock ("time machine") inside the worker. Must be
   * called before any pipeline timer is armed — i.e. right after spawn and
   * before init for lock/scan timers, or after a completed init when only
   * watcher/debounce timers of new events should be faked. */
  async installClock(): Promise<void> {
    await this.call(CLOCK_KEY, { type: "request", key: CLOCK_KEY, method: "clock.install", input: undefined })
  }

  /** Advances the worker's fake clock by `ms`, firing due timers. Real I/O
   * (HTTP, fs, LanceDB) continues on the worker's real event loop, so callers
   * should breathe briefly between ticks and poll for the expected state. */
  async tick(ms: number): Promise<void> {
    await this.call(CLOCK_KEY, { type: "request", key: CLOCK_KEY, method: "clock.tick", input: { ms } })
  }

  async uninstallClock(): Promise<void> {
    await this.call(CLOCK_KEY, { type: "request", key: CLOCK_KEY, method: "clock.uninstall", input: undefined })
  }

  /** Ticks the worker's fake clock (in `stepMs` steps, with short real
   * breathers between ticks so real I/O can progress) until `predicate`
   * holds or the real-time budget is exhausted. */
  async tickUntil(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 20_000,
    stepMs = 500,
    breatherMs = 10,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await this.tick(stepMs)
      await new Promise((r) => setTimeout(r, breatherMs))
      if (await predicate()) return true
    }
    return predicate()
  }

  /** Installs the clock and starts init while ticking in parallel — needed
   * when init itself waits on fake timers (e.g. embedder validation retries
   * against a dead endpoint). Returns the init status. */
  async initWithClock(key: string, input: InitInput): Promise<IndexingStatus> {
    await this.installClock()
    let settled = false
    let status: IndexingStatus | undefined
    this.init(key, input)
      .then((value) => {
        settled = true
        status = value
      })
      .catch(() => {
        settled = true
      })
    const ok = await this.tickUntil(() => settled, 20_000, 500)
    if (!ok) throw new Error("initWithClock: init did not settle in time")
    return status as IndexingStatus
  }

  async terminate(): Promise<void> {
    await this.worker.terminate()
  }

  /** Waits until the status list contains the given state, or times out. */
  async waitForState(state: string, timeoutMs = 120_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.statuses.some((s) => s.state === state)) return true
      await new Promise((r) => setTimeout(r, 250))
    }
    return this.statuses.some((s) => s.state === state)
  }

  statusSequence(): string[] {
    return this.statuses.map((s) => `${s.state} ${s.percent}%`)
  }

  clearStatuses(): void {
    this.statuses.length = 0
  }
}
