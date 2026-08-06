// Worker RPC protocol, adapted from Kilo Code's indexing-worker-protocol.ts (MIT).
// See LICENSE / NOTICE for attribution.

export type IndexingConfigInput = {
  model: string
  /** Output vector size requested from the embedding API (MRL truncation). */
  embeddingDimensions: number
  searchMinScore: number
  searchMaxResults: number
  embeddingBatchSize: number
}

export type InitInput = {
  /** absolute path of the workspace being indexed */
  directory: string
  /** root directory used for relative path normalization (same as directory in v1) */
  root: string
  /** indexing config (model, thresholds, batch sizes) */
  config: IndexingConfigInput
  /** OpenRouter API key, resolved in the main thread from pi auth */
  apiKey?: string
}

export type VectorStoreSearchResult = {
  id: string
  score: number
  payload: {
    filePath: string
    fileHash: string
    codeChunk: string
    startLine: number
    endLine: number
  }
}

/** What kind of work a status update reports: full-scan parsing, full-scan embedding, or incremental reindexing of changed files. */
export type IndexingPhase = "parse" | "embed" | "incremental"

export type IndexingStatus = {
  state: "Disabled" | "In Progress" | "Complete" | "Error" | "Standby" | "Locked"
  message: string
  processedFiles: number
  totalFiles: number
  /** Items actually worked on, in the unit reported by `currentItemUnit` (files during parsing, blocks during embedding). */
  processedItems: number
  totalItems: number
  /** What `processedItems`/`totalItems` count during a full scan: files (parse phase) or blocks (embed phase). */
  currentItemUnit: "files" | "blocks"
  /** Which kind of work the status reports — lets the UI name the phase instead of showing an anonymous percentage. */
  phase: IndexingPhase
  percent: number
}

export type LogEntry = {
  level: "debug" | "info" | "warn" | "error"
  message: string
}

export type WorkerError = {
  message: string
}

export type Request =
  | { type: "request"; id: number; key: string; method: "init"; input: InitInput }
  | { type: "request"; id: number; key: string; method: "search"; input: { query: string; directoryPrefix?: string } }
  | { type: "request"; id: number; key: string; method: "dispose"; input: undefined }
  // Test-only "time machine": installs/advances a fake clock inside the worker
  // (see worker/clock.ts). Never used by the production extension.
  | { type: "request"; id: number; key: string; method: "clock.install"; input: undefined }
  | { type: "request"; id: number; key: string; method: "clock.tick"; input: { ms: number } }
  | { type: "request"; id: number; key: string; method: "clock.uninstall"; input: undefined }

export type Result =
  | { type: "result"; id: number; method: "init"; ok: true; value: IndexingStatus }
  | { type: "result"; id: number; method: "search"; ok: true; value: VectorStoreSearchResult[] }
  | { type: "result"; id: number; method: "dispose"; ok: true; value: undefined }
  | { type: "result"; id: number; method: "clock.install"; ok: true; value: undefined }
  | { type: "result"; id: number; method: "clock.tick"; ok: true; value: undefined }
  | { type: "result"; id: number; method: "clock.uninstall"; ok: true; value: undefined }
  | { type: "result"; id: number; method: Request["method"]; ok: false; error: string }

export type Event =
  | { type: "event"; key?: string; event: "status"; data: IndexingStatus }
  | { type: "event"; key?: string; event: "log"; data: LogEntry }
  | { type: "event"; key?: string; event: "error"; data: WorkerError }

export type Message = Result | Event
