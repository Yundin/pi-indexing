// Tracks indexing state and emits status snapshots, adapted from Kilo Code (MIT).
import type { IndexingStatus } from "../shared/protocol.ts"

export type IndexingState = "Standby" | "Indexing" | "Indexed" | "Error" | "Locked"

export type StatusSnapshot = {
  systemStatus: IndexingState
  message: string
  processedItems: number
  totalItems: number
  currentItemUnit: "files"
  percent: number
}

export class CodeIndexStateManager {
  private _systemStatus: IndexingState = "Standby"
  private _statusMessage = ""
  private _processedFiles = 0
  private _totalFiles = 0
  private _percent = 0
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
      processedItems: this._processedFiles,
      totalItems: this._totalFiles,
      currentItemUnit: "files",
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
      if (newState === "Standby" && message === undefined) this._statusMessage = "Ready."
      if (newState === "Indexed" && message === undefined) this._statusMessage = "Index up-to-date."
      if (newState === "Error" && message === undefined) this._statusMessage = "An error occurred."
    }

    this.emit()
  }

  public reportFileProgress(processedFiles: number, totalFiles: number, currentFileBasename?: string): void {
    const percent = totalFiles > 0 ? Math.min(100, Math.round((processedFiles / totalFiles) * 100)) : 0
    const progressChanged =
      processedFiles !== this._processedFiles || totalFiles !== this._totalFiles || percent !== this._percent

    if (!progressChanged && this._systemStatus === "Indexing") return

    this._processedFiles = processedFiles
    this._totalFiles = totalFiles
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
  const percent = totalFiles > 0 ? Math.min(100, Math.max(0, Math.round((processedFiles / totalFiles) * 100))) : 0

  if (status.systemStatus === "Error") {
    return { state: "Error", message: status.message || "Indexing failed.", processedFiles, totalFiles, percent }
  }

  if (status.systemStatus === "Locked") {
    return { state: "Locked", message: status.message || "Indexing is running in another pi session.", processedFiles, totalFiles, percent }
  }

  if (status.systemStatus === "Indexing") {
    return { state: "In Progress", message: status.message || "Indexing in progress.", processedFiles, totalFiles, percent }
  }

  if (status.systemStatus === "Standby") {
    return { state: "Standby", message: status.message || "Indexing paused.", processedFiles, totalFiles, percent }
  }

  return { state: "Complete", message: status.message || "Index up-to-date.", processedFiles, totalFiles, percent: totalFiles > 0 ? percent : 100 }
}
