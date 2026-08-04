// File watcher for incremental indexing, adapted from Kilo Code (MIT).
import path from "node:path"
import chokidar from "chokidar"
import { FileIgnore, type IgnoreMatcher } from "./ignore.ts"
import { scannerExtensions } from "./supported-extensions.ts"
import { WATCH_DEBOUNCE_MS } from "./constants.ts"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("indexing-watcher")

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

export class FileWatcher {
  private watcher: chokidar.FSWatcher | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | undefined
  private pendingChanges = new Map<string, "add" | "change" | "unlink">()
  private readonly extensions: ReadonlySet<string>
  private readonly workspaceRoot: string
  private readonly ignoreInstance: IgnoreMatcher

  constructor(
    workspaceRoot: string,
    ignoreInstance: IgnoreMatcher,
    extensions: readonly string[] = scannerExtensions,
  ) {
    this.workspaceRoot = workspaceRoot
    this.ignoreInstance = ignoreInstance
    this.extensions = new Set(extensions)
  }

  /**
   * Starts watching. `onFilesChanged` receives a map of absolute file path ->
   * event kind, debounced, filtered to supported, non-ignored files.
   */
  async start(onFilesChanged: (changes: Map<string, "add" | "change" | "unlink">) => void): Promise<void> {
    if (this.watcher) return

    const ignored = (filePath: string) => {
      const rel = toPosix(path.relative(this.workspaceRoot, filePath))
      if (!rel) return false // the watch root itself is never ignored
      if (rel.startsWith("..") || path.isAbsolute(rel)) return true
      if (FileIgnore.match(rel)) return true
      return false
    }

    const watcher = chokidar.watch(this.workspaceRoot, {
      ignored,
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: {
        stabilityThreshold: 200,
        pollInterval: 50,
      },
    })

    const schedule = (filePath: string, kind: "add" | "change" | "unlink") => {
      // Only supported extensions, and apply ignore rules (except for unlink,
      // where we still want to drop removed entries from the index).
      const ext = path.extname(filePath).toLowerCase()
      log.debug(`watcher ${kind}: ${filePath}`)
      if (!this.extensions.has(ext)) return
      const rel = toPosix(path.relative(this.workspaceRoot, filePath))
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return
      if (kind !== "unlink" && this.ignoreInstance.ignores(rel)) return

      this.pendingChanges.set(filePath, kind)
      if (this.debounceTimer) clearTimeout(this.debounceTimer)
      this.debounceTimer = setTimeout(() => {
        const changes = this.pendingChanges
        this.pendingChanges = new Map()
        this.debounceTimer = undefined
        if (changes.size > 0) {
          log.debug(`flushing ${changes.size} file change events`)
          onFilesChanged(changes)
        }
      }, WATCH_DEBOUNCE_MS)
    }

    watcher.on("add", (filePath) => schedule(filePath, "add"))
    watcher.on("change", (filePath) => schedule(filePath, "change"))
    watcher.on("unlink", (filePath) => schedule(filePath, "unlink"))
    watcher.on("error", (error) => {
      log.error(`watcher error: ${error instanceof Error ? error.message : String(error)}`)
    })

    this.watcher = watcher
    await new Promise<void>((resolve) => watcher.once("ready", () => resolve()))
    log.info(`watching ${this.workspaceRoot}`)
  }

  async stop(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    this.pendingChanges.clear()
    if (this.watcher) {
      await this.watcher.close()
      this.watcher = null
    }
  }

  get isRunning(): boolean {
    return this.watcher !== null
  }
}
