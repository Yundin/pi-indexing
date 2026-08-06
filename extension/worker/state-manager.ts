// Tracks indexing state and emits status snapshots, adapted from Kilo Code (MIT).
import type { IndexingStatus } from "../shared/protocol.ts"

export type IndexingState = "Standby" | "Indexing" | "Indexed" | "Error" | "Locked"

/** Phase of indexing work: full-scan parse, full-scan embed, or incremental reindexing of changed files. */
export type IndexingPhase = "parse" | "embed" | "incremental"

export type StatusSnapshot = {
  systemStatus: IndexingState
  message: string
  processedItems: number
  totalItems: number
  /** What processedItems/totalItems count: files (parse phase) or blocks (embed phase). */
  currentItemUnit: "files" | "blocks"
  /** Which kind of work the snapshot reports. */
  phase: IndexingPhase
  percent: number
}

export class CodeIndexStateManager {
  private _systemStatus: IndexingState = "Standby"
  private _statusMessage = ""
  private _phase: IndexingPhase = "parse"
  private _processedItems = 0
  private _totalItems = 0
  private _percent = 0
  /** Last shown percent — progress is clamped to never decrease within a phase. */
  private _lastPercent = 0
  private listeners = new Set<(status: StatusSnapshot) => void>()

  get state(): IndexingState {
    return this._systemStatus
  }

  public onProgressUpdate = {
    on: (listener: (status: StatusSnapshot) => void): (() => void) => {
      this.listeners.add(listener)
      return () => this.listeners.delete(listener)
    },
  }

  public getCurrentStatus(): StatusSnapshot {
    return {
      systemStatus: this._systemStatus,
      message: this._statusMessage,
      processedItems: this._processedItems,
      totalItems: this._totalItems,
      currentItemUnit: this._phase === "embed" ? "blocks" : "files",
      phase: this._phase,
      percent: this._percent,
    }
  }

  public setSystemState(newState: IndexingState, message?: string): void {
    const stateChanged = newState !== this._systemStatus || (message !== undefined && message !== this._statusMessage)
    if (!stateChanged) return

    this._systemStatus = newState
    if (message !== undefined) this._statusMessage = message

    if (newState !== "Indexing") {
      this._percent = newState === "Indexed" ? 100 : 0
      // Leaving an active scan resets the monotonic clamp so the next scan
      // can start its progress from 0 again.
      this._lastPercent = 0
      this._phase = "parse"
      if (newState === "Standby" && message === undefined) this._statusMessage = "Ready."
      if (newState === "Indexed" && message === undefined) this._statusMessage = "Index up-to-date."
      if (newState === "Error" && message === undefined) this._statusMessage = "An error occurred."
    }

    this.emit()
  }

  /** Plain files-based progress for incremental reindexing of changed files (unit "files", full scale). */
  public reportFileProgress(processedFiles: number, totalFiles: number, currentFileBasename?: string): void {
    // Each phase owns its own 0-100 scale; entering a different phase resets
    // the monotonic clamp so the new phase can start from 0.
    if (this._phase !== "incremental") this._lastPercent = 0
    const percent = this.clampPercent(totalFiles > 0 ? (processedFiles / totalFiles) * 100 : 0)
    const progressChanged =
      processedFiles !== this._processedItems || totalFiles !== this._totalItems || percent !== this._percent

    if (!progressChanged && this._systemStatus === "Indexing") return

    this._phase = "incremental"
    this._processedItems = processedFiles
    this._totalItems = totalFiles
    this._percent = percent

    const message =
      totalFiles > 0
        ? `Indexed ${processedFiles} / ${totalFiles} files (${percent}%).${currentFileBasename ? ` Current: ${currentFileBasename}` : ""}`
        : "Indexing files..."
    const oldStatus = this._systemStatus
    const oldMessage = this._statusMessage

    this._systemStatus = "Indexing"
    this._statusMessage = message

    if (oldStatus !== this._systemStatus || oldMessage !== this._statusMessage || progressChanged) {
      this.emit()
    }
  }

  public reportFileQueueProgress(processedFiles: number, totalFiles: number, currentFileBasename?: string): void {
    this.reportFileProgress(processedFiles, totalFiles, currentFileBasename)
  }

  /**
   * Full-scan parse phase: counts parsed files on its own 0-100 scale.
   */
  public reportParseProgress(parsedFiles: number, totalFiles: number): void {
    if (this._phase !== "parse") this._lastPercent = 0
    const percent = this.clampPercent(totalFiles > 0 ? (parsedFiles / totalFiles) * 100 : 0)
    const progressChanged =
      parsedFiles !== this._processedItems || totalFiles !== this._totalItems || percent !== this._percent

    if (!progressChanged && this._systemStatus === "Indexing") return

    this._phase = "parse"
    this._processedItems = parsedFiles
    this._totalItems = totalFiles
    this._percent = percent
    this._systemStatus = "Indexing"
    this._statusMessage = totalFiles > 0 ? `Parsing files… (${parsedFiles}/${totalFiles})` : "Parsing files…"
    this.emit()
  }

  /**
   * Full-scan embed phase: counts blocks actually committed to the store on
   * its own 0-100 scale; 100% only when every block is written (the parse
   * percent resets to 0 at the phase transition).
   */
  public reportEmbedProgress(committedBlocks: number, totalBlocks: number): void {
    if (this._phase !== "embed") this._lastPercent = 0
    const percent = this.clampPercent(totalBlocks > 0 ? (committedBlocks / totalBlocks) * 100 : 0)
    const progressChanged =
      committedBlocks !== this._processedItems || totalBlocks !== this._totalItems || percent !== this._percent

    if (!progressChanged && this._systemStatus === "Indexing") return

    this._phase = "embed"
    this._processedItems = committedBlocks
    this._totalItems = totalBlocks
    this._percent = percent
    this._systemStatus = "Indexing"
    this._statusMessage = totalBlocks > 0 ? `Embedding blocks… (${committedBlocks}/${totalBlocks})` : "Embedding blocks…"
    this.emit()
  }

  /** Clamps a freshly computed percent to never go below the last shown one. */
  private clampPercent(next: number): number {
    this._lastPercent = Math.max(this._lastPercent, next)
    return Math.min(100, Math.max(0, Math.round(this._lastPercent)))
  }

  private emit(): void {
    const snapshot = this.getCurrentStatus()
    for (const listener of this.listeners) listener(snapshot)
  }

  public dispose(): void {
    this.listeners.clear()
  }
}

export function normalizeIndexingStatus(status: StatusSnapshot): IndexingStatus {
  const files = status.currentItemUnit === "files"
  const processedFiles = files ? status.processedItems : 0
  const totalFiles = files ? status.totalItems : 0
  const processedItems = status.processedItems
  const totalItems = status.totalItems
  const currentItemUnit = status.currentItemUnit
  // Percent is computed by the state manager (two-phase full scans, monotonic
  // clamp); just pass the snapshot's value through.
  const percent = Math.min(100, Math.max(0, Math.round(status.percent)))
  const common = { processedFiles, totalFiles, processedItems, totalItems, currentItemUnit, phase: status.phase, percent }

  if (status.systemStatus === "Error") {
    return { state: "Error", message: status.message || "Indexing failed.", ...common }
  }

  if (status.systemStatus === "Locked") {
    return { state: "Locked", message: status.message || "Indexing is running in another pi session.", ...common }
  }

  if (status.systemStatus === "Indexing") {
    return { state: "In Progress", message: status.message || "Indexing in progress.", ...common }
  }

  if (status.systemStatus === "Standby") {
    return { state: "Standby", message: status.message || "Indexing paused.", ...common }
  }

  return { state: "Complete", message: status.message || "Index up-to-date.", ...common }
}
