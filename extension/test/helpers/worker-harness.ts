// Worker RPC harness for integration tests: spawns the real indexing worker
// thread and drives it through the same protocol the extension uses.
import { Worker } from "node:worker_threads"
import { fileURLToPath } from "node:url"
import type { IndexingStatus, InitInput, LogEntry, Message, Request, Result, VectorStoreSearchResult } from "../../shared/protocol.ts"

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
