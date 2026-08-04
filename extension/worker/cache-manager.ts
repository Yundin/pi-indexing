// sha256 file-hash cache for incremental indexing, adapted from Kilo Code (MIT).
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("indexing-cache")

/**
 * Manages the file-hash cache for code indexing.
 * The cache maps absolute file paths to sha256 hashes of their content so
 * unchanged files can be skipped on subsequent scans.
 */
export class CacheManager {
  private readonly cachePath: string
  private fileHashes: Record<string, string> = {}
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saveTask: Promise<void> = Promise.resolve()

  constructor(cacheDirectory: string, workspacePath: string) {
    const hash = createHash("sha256").update(workspacePath).digest("hex")
    this.cachePath = path.join(cacheDirectory, `pi-index-cache-${hash}.json`)
  }

  async initialize(): Promise<void> {
    try {
      const raw = await fs.readFile(this.cachePath, "utf-8")
      this.fileHashes = JSON.parse(raw)
    } catch {
      this.fileHashes = {}
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => {
      void this.flush().catch((err) => log.error(`failed to save cache: ${err instanceof Error ? err.message : String(err)}`))
    }, 1500)
  }

  private async performSave(): Promise<void> {
    await fs.mkdir(path.dirname(this.cachePath), { recursive: true })
    const tmp = `${this.cachePath}.tmp`
    await fs.writeFile(tmp, JSON.stringify(this.fileHashes), "utf-8")
    await fs.rename(tmp, this.cachePath)
  }

  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer)
    this.saveTimer = undefined
    const task = this.saveTask.then(() => this.performSave())
    this.saveTask = task.catch((err) => {
      log.error(`failed to save cache: ${err instanceof Error ? err.message : String(err)}`)
    })
    await task
  }

  seedHashes(hashes: Readonly<Record<string, string>>): void {
    this.fileHashes = { ...hashes }
    this.scheduleSave()
  }

  async clearCacheFile(): Promise<void> {
    this.fileHashes = {}
    await this.flush()
  }

  getHash(filePath: string): string | undefined {
    return this.fileHashes[filePath]
  }

  updateHash(filePath: string, hash: string): void {
    this.fileHashes[filePath] = hash
    this.scheduleSave()
  }

  deleteHash(filePath: string): void {
    delete this.fileHashes[filePath]
    this.scheduleSave()
  }

  getAllHashes(): Record<string, string> {
    return { ...this.fileHashes }
  }
}
