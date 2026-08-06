// CodeIndexManager: orchestrates scanning, parsing, embedding, storage and
// incremental updates inside the worker. Adapted from Kilo Code (MIT).
import { createHash } from "node:crypto"
import path from "node:path"
import fs from "node:fs"
import { readFile } from "node:fs/promises"
import { CodeIndexStateManager, normalizeIndexingStatus } from "./state-manager.ts"
import type { StatusSnapshot } from "./state-manager.ts"
import { CacheManager } from "./cache-manager.ts"
import { CodeParser } from "./code-parser.ts"
import { OpenRouterEmbedder } from "./embedder.ts"
import { LanceDBVectorStore, isLikelyCorruption } from "./lancedb-store.ts"
import { DirectoryScanner } from "./directory-scanner.ts"
import { FileWatcher } from "./file-watcher.ts"
import { loadIgnore, type IgnoreMatcher } from "./ignore.ts"
import { scannerExtensions } from "./supported-extensions.ts"
import { CODE_BLOCK_NAMESPACE, MAX_FILE_SIZE_BYTES, PROGRESS_DEBOUNCE_MS, LOCK_RETRY_INTERVAL_MS, LOCK_RETRY_MAX_MS, INCREMENTAL_OPTIMIZE_INTERVAL } from "./constants.ts"
import { isBinary } from "./is-binary.ts"
import { uuidv5 } from "./uuid.ts"
import type { IndexingConfigInput, InitInput, VectorStoreSearchResult } from "../shared/protocol.ts"
import type { CodeBlock } from "./code-parser.ts"
import { createServiceLog } from "./log.ts"
import { acquireProjectLock, type LockHandle } from "./lock.ts"

const log = createServiceLog("indexing-manager")

/** How many automatic rebuilds run before giving up on a persistently corrupt dataset. */
const MAX_REBUILD_ATTEMPTS = 2

/** User-visible status message when corruption is detected and auto-repair starts. */
const CORRUPTION_REBUILD_MESSAGE = "Index corruption detected; rebuilding index…"

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function relativePath(root: string, filePath: string): string {
  return toPosix(path.relative(root, filePath))
}

export class CodeIndexManager {
  readonly workspacePath: string
  private readonly stateManager = new CodeIndexStateManager()
  private cacheManager: CacheManager | undefined
  private vectorStore: LanceDBVectorStore | undefined
  private embedder: OpenRouterEmbedder | undefined
  private scanner: DirectoryScanner | undefined
  private watcher: FileWatcher | undefined
  private ignoreInstance: IgnoreMatcher | undefined
  private config: IndexingConfigInput | undefined
  private apiKey: string | undefined
  private disposed = false
  private scanning = false
  /** Promise of the full scan currently in flight (if any), so a rebuild can wait for it to settle. */
  private scanPromise: Promise<void> | undefined
  /** True while an automatic corruption rebuild is running — blocks re-entry and re-routes searches. */
  private rebuilding = false
  private rebuildAttempts = 0
  /** Set when the async OpenRouter validation failed (see recreateServices). */
  private validationError: string | undefined
  private parser = new CodeParser()
  private pendingIncremental = new Map<string, "add" | "change" | "unlink">()
  private statusListeners = new Set<(status: StatusSnapshot) => void>()
  private lock: LockHandle | undefined
  private lockRetryTimer: ReturnType<typeof setTimeout> | undefined
  private lockRetryAttempt = 0
  private incrementalBatches = 0
  private readonly optimizeInterval: number
  private readonly cacheDirectory: string

  constructor(
    workspacePath: string,
    cacheDirectory: string,
  ) {
    this.workspacePath = workspacePath
    this.cacheDirectory = cacheDirectory
    const envInterval = Number(process.env.PI_INDEXING_OPTIMIZE_INTERVAL)
    this.optimizeInterval = Number.isFinite(envInterval) && envInterval > 0 ? envInterval : INCREMENTAL_OPTIMIZE_INTERVAL
    // indexing state lives under <project>/.pi/indexing
  }

  get onProgressUpdate() {
    return {
      on: (listener: (status: StatusSnapshot) => void): (() => void) => {
        this.statusListeners.add(listener)
        this.stateManager.onProgressUpdate.on(listener)
        return () => {
          this.statusListeners.delete(listener)
        }
      },
    }
  }

  get isFeatureEnabled(): boolean {
    return Boolean(this.config && this.apiKey)
  }

  getCurrentStatus() {
    const status = this.stateManager.getCurrentStatus()
    return { ...status, workspacePath: this.workspacePath }
  }

  getStatus(): ReturnType<typeof normalizeIndexingStatus> {
    return normalizeIndexingStatus(this.stateManager.getCurrentStatus())
  }

  /**
   * Initializes services and starts a full scan in the background.
   */
  async initialize(input: InitInput): Promise<void> {
    if (this.disposed) return
    const cfg = input.config
    this.config = {
      model: cfg.model,
      embeddingDimensions: cfg.embeddingDimensions,
      searchMinScore: cfg.searchMinScore,
      searchMaxResults: cfg.searchMaxResults,
      embeddingBatchSize: cfg.embeddingBatchSize,
    }
    this.apiKey = input.apiKey

    if (!this.apiKey) {
      this.stateManager.setSystemState("Error", "OpenRouter API key is not configured. Run /login to add an OpenRouter key.")
      return
    }

    // Acquire the cross-process lock before creating any services — the
    // watcher must not run while another process is writing to the dataset.
    if (!(await this.tryAcquireLock())) {
      // While locked we still bring up read-only search services so the agent
      // can use semantic_search against the existing index.
      await this.setupReadOnlySearch().catch((err) => {
        log.warn(`read-only search setup failed: ${err instanceof Error ? err.message : String(err)}`)
      })
      return
    }

    try {
      await this.recreateServices()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`failed to initialize: ${message}`)
      this.stateManager.setSystemState("Error", `Failed to initialize: ${message}`)
      return
    }

    // Fire and forget: indexing is a long-running background process.
    void this.startIndexing("background")
  }

  /**
   * Acquires the cross-process lock for this project's dataset. Returns false
   * (and sets a Locked status) when another live pi process is indexing it.
   * When locked, a retry timer is armed so indexing starts automatically once
   * the owning session releases the lock.
   */
  private async tryAcquireLock(): Promise<boolean> {
    const result = await acquireProjectLock(this.cacheDirectory)
    if (result !== undefined && !("locked" in result)) {
      this.lock = result
      this.lockRetryAttempt = 0
      return true
    }
    const ownerPid = result !== undefined && "locked" in result ? result.ownerPid : undefined
    const message =
      ownerPid !== undefined
        ? `Indexing is running in another pi session (pid ${ownerPid}).`
        : "Indexing is running in another pi session."
    this.stateManager.setSystemState("Locked", message)
    this.scheduleLockRetry()
    return false
  }

  private scheduleLockRetry(): void {
    if (this.disposed || this.lock) return
    if (this.lockRetryTimer) clearTimeout(this.lockRetryTimer)
    const delay = Math.min(LOCK_RETRY_INTERVAL_MS * Math.pow(2, this.lockRetryAttempt), LOCK_RETRY_MAX_MS)
    this.lockRetryAttempt++
    this.lockRetryTimer = setTimeout(() => {
      this.lockRetryTimer = undefined
      void this.retryLockAcquisition()
    }, delay)
  }

  /** Re-checks the lock; on success, builds services and starts indexing. */
  private async retryLockAcquisition(): Promise<void> {
    if (this.disposed || this.lock || this.scanning) return
    const result = await acquireProjectLock(this.cacheDirectory)
    if (this.disposed) return
    if (result === undefined || "locked" in result) {
      this.scheduleLockRetry()
      return
    }
    this.lock = result
    this.lockRetryAttempt = 0
    log.info("project lock acquired; starting indexing")
    try {
      await this.recreateServices()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`failed to initialize after lock acquired: ${message}`)
      this.stateManager.setSystemState("Error", `Failed to initialize: ${message}`)
      return
    }
    void this.startIndexing("background")
  }

  /**
   * Sets up embedder + read-only vector store so search works while the
   * project is locked by another session. No watcher/scanner/cache.
   */
  private async setupReadOnlySearch(): Promise<void> {
    if (!this.config || !this.apiKey) return
    if (this.embedder && this.vectorStore) return // already provisioned
    const embedder = new OpenRouterEmbedder(this.apiKey, this.config.model, this.config.embeddingDimensions)
    const store = new LanceDBVectorStore(this.workspacePath, this.config.embeddingDimensions, path.join(this.cacheDirectory, "lancedb"))
    const ok = await store.openReadOnly()
    if (!ok) {
      log.info("read-only search unavailable: index does not exist yet")
      await store.close().catch(() => {})
      return
    }
    this.embedder = embedder
    this.vectorStore = store
    log.info("read-only search available while locked")
  }

  private async recreateServices(): Promise<void> {
    if (!this.config || !this.apiKey) throw new Error("indexing not configured")

    const cacheDirectory = this.cacheDirectory
    if (!this.cacheManager) {
      this.cacheManager = new CacheManager(cacheDirectory, this.workspacePath)
      await this.cacheManager.initialize()
    }

    const embedder = new OpenRouterEmbedder(this.apiKey, this.config.model, this.config.embeddingDimensions)
    this.validationError = undefined
    // Validate the key/endpoint asynchronously: never hold up session start on
    // an HTTP round trip (or its retries) to OpenRouter. On failure we surface
    // the error and cancel the doomed scan; on success this is a no-op — the
    // scan itself already proves the key works.
    void embedder
      .validateConfiguration()
      .then((validation) => {
        if (this.disposed) return
        if (!validation.valid) {
          this.validationError = validation.error ?? "unknown error"
          this.stateManager.setSystemState("Error", `Embedder configuration invalid: ${this.validationError}`)
          this.scanner?.cancel()
        }
      })
      .catch(() => {})

    const vectorStore = new LanceDBVectorStore(this.workspacePath, this.config.embeddingDimensions, path.join(cacheDirectory, "lancedb"))
    // Mid-session corruption (missing data files, broken manifest) is repaired
    // immediately instead of waiting for the next session start. Not wired for
    // the read-only (locked) store — a locked session must never touch another
    // owner's dataset.
    vectorStore.onCorruption = (error) => {
      void this.recoverFromCorruption(error)
    }
    let created: boolean
    try {
      created = await vectorStore.initialize()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (isLikelyCorruption(err)) {
        // Corrupted index (e.g. from a previous crash mid-write): rebuild from scratch.
        log.warn(`LanceDB store is corrupt (${message}); rebuilding index`)
        // Surface it to the user: the status hook notifies on entering Error.
        this.stateManager.setSystemState("Error", CORRUPTION_REBUILD_MESSAGE)
        await vectorStore.clearIndexData().catch(() => {})
        created = await vectorStore.initialize()
      } else {
        // Transient failure (disk/permissions/lock contention): never wipe a
        // healthy dataset — surface the error so the user can retry.
        throw new Error(`LanceDB store failed to open (${message}); existing index preserved`)
      }
    }
    if (created) {
      // Embedding profile changed (or first run): cached hashes are meaningless.
      await this.cacheManager?.clearCacheFile()
      this.cacheManager = new CacheManager(cacheDirectory, this.workspacePath)
      await this.cacheManager.initialize()
      log.info("index recreated; cache reset")
    }

    const parser = new CodeParser()
    this.parser = parser
    const ignoreInstance = await loadIgnore(this.workspacePath)
    const scanner = new DirectoryScanner(
      embedder,
      vectorStore,
      parser,
      this.cacheManager,
      ignoreInstance,
      this.config.embeddingBatchSize,
    )
    const watcher = new FileWatcher(this.workspacePath, ignoreInstance)

    await this.disposeServices()
    this.embedder = embedder
    this.vectorStore = vectorStore
    this.scanner = scanner
    this.watcher = watcher
    this.ignoreInstance = ignoreInstance

    watcher.start((changes) => {
      void this.handleFileChanges(changes)
    })
  }

  private async disposeServices(): Promise<void> {
    await this.watcher?.stop()
    this.watcher = undefined
    this.scanner = undefined
    if (this.vectorStore) {
      await this.vectorStore.close().catch(() => {})
      this.vectorStore = undefined
    }
  }

  async startIndexing(trigger: "background" | "manual" = "background"): Promise<void> {
    if (this.disposed || !this.scanner || !this.vectorStore) return
    if (this.scanning) return

    this.scanning = true
    const run = this.runIndexingScan(trigger).finally(() => {
      this.scanning = false
      // Apply watcher changes that arrived while the scan was running.
      if (this.pendingIncremental.size > 0) {
        const pending = this.pendingIncremental
        this.pendingIncremental = new Map()
        void this.handleFileChanges(pending)
      }
      if (this.scanPromise === run) this.scanPromise = undefined
    })
    this.scanPromise = run
    await run
  }

  private async runIndexingScan(trigger: "background" | "manual"): Promise<void> {
    const scanner = this.scanner!
    try {
      // Validation may have failed before the scan started — skip the doomed
      // full scan and keep the Error status.
      if (this.validationError) {
        this.stateManager.setSystemState("Error", `Embedder configuration invalid: ${this.validationError}`)
        return
      }
      await this.vectorStore.markIndexingIncomplete()

      // Deferred progress: on an already-indexed project every file is
      // cache-skipped and the scan finishes in a blink — we don't want the
      // footer to flash "Indexing 0%". In Progress is shown only once real
      // work is detected (a file is re-indexed), or after PROGRESS_DEBOUNCE_MS
      // on long scans (so big verification passes don't look like a hang).
      let total = 0
      let progressStarted = false
      let progressTimer: ReturnType<typeof setTimeout> | undefined

      const result = await scanner.scanDirectory(this.workspacePath, {
        onTotal: (t) => {
          total = t
          progressTimer = setTimeout(() => {
            if (!progressStarted) {
              progressStarted = true
              this.stateManager.reportParseProgress(0, total)
            }
          }, PROGRESS_DEBOUNCE_MS)
        },
        // Parse phase: same deferred-progress logic as before — progress is
        // only shown once a file is really re-indexed, or after the debounce
        // on long scans.
        onParseProgress: (parsed) => {
          if (!progressStarted) {
            progressStarted = true
            if (progressTimer) clearTimeout(progressTimer)
          }
          this.stateManager.reportParseProgress(parsed, total)
        },
        // Embed phase: real work is demonstrably in flight (blocks were
        // queued), so it reports without the deferred-progress debounce.
        onEmbedPhase: (totalBlocks) => {
          this.stateManager.reportEmbedProgress(0, totalBlocks)
        },
        onEmbedProgress: (committed, totalBlocks) => {
          this.stateManager.reportEmbedProgress(committed, totalBlocks)
        },
      })
      if (progressTimer) clearTimeout(progressTimer)

      if (this.disposed) return
      // A cancelled scan (validation failure, corruption rebuild, shutdown)
      // must not finalize the index or claim it is up to date. The captured
      // scanner matters: after a corruption rebuild this.scanner points at the
      // fresh scanner, not the one that ran this scan.
      if (scanner.isCancelled()) return
      await this.vectorStore.markIndexingComplete()
      // Compact quietly, serialized — never concurrent with other ops.
      await this.vectorStore.optimizeTable()
      this.incrementalBatches = 0 // the full scan just compacted everything
      this.rebuildAttempts = 0 // a healthy scan closes the corruption episode
      this.stateManager.setSystemState("Indexed", "Index up-to-date.")
      log.info(`indexing complete: ${result.processed} processed, ${result.skipped} skipped, ${result.totalBlockCount} blocks`)
    } catch (err) {
      if (this.disposed) return
      const message = err instanceof Error ? err.message : String(err)
      log.error(`indexing failed: ${message}`)
      // Don't clobber the more useful "rebuilding…" status while a corruption
      // rebuild is already in flight.
      if (!this.rebuilding) this.stateManager.setSystemState("Error", message)
    }
  }

  /**
   * Automatic repair after a mid-session corruption detection: cancel in-flight
   * work, wipe the dataset, recreate services and run a full rebuild scan.
   * Re-entry is guarded by `rebuilding`; the attempt budget bounds the damage
   * of a persistently corrupt dataset (e.g. failing disk).
   */
  private async recoverFromCorruption(error: unknown): Promise<void> {
    if (this.disposed) return
    if (this.rebuilding) return
    // A locked session holds no lock — the dataset belongs to another process.
    if (!this.lock) return
    if (this.rebuildAttempts >= MAX_REBUILD_ATTEMPTS) {
      log.error(`corruption recurred after ${this.rebuildAttempts} rebuild(s); giving up`)
      this.stateManager.setSystemState(
        "Error",
        `Index corruption persists after ${this.rebuildAttempts} rebuild(s); check disk space/permissions and retry.`,
      )
      return
    }

    this.rebuilding = true
    this.rebuildAttempts++
    const message = error instanceof Error ? error.message : String(error)
    log.warn(`index corruption detected (${message}); rebuilding from scratch`)
    this.stateManager.setSystemState("Error", CORRUPTION_REBUILD_MESSAGE)
    this.scanner?.cancel()

    try {
      // Let the in-flight scan settle (it was just cancelled), then drop stale
      // watcher changes — the cache reset below makes the rebuild pick every
      // file up again.
      await this.scanPromise
      if (this.disposed) return
      this.pendingIncremental = new Map()
      if (this.vectorStore) {
        await this.vectorStore.close().catch(() => {})
        await this.vectorStore.clearIndexData().catch(() => {})
      }
      await this.recreateServices()
      if (this.disposed) return
      await this.startIndexing("background")
    } catch (rebuildErr) {
      const rebuildMessage = rebuildErr instanceof Error ? rebuildErr.message : String(rebuildErr)
      log.error(`rebuild failed: ${rebuildMessage}`)
      this.stateManager.setSystemState("Error", `Index rebuild failed: ${rebuildMessage}`)
    } finally {
      this.rebuilding = false
    }
  }

  /** Incrementally reindexes a batch of changed files from the watcher. */
  private async handleFileChanges(changes: Map<string, "add" | "change" | "unlink">): Promise<void> {
    if (this.disposed || !this.embedder || !this.vectorStore || !this.cacheManager) return

    // Gate: never write to LanceDB while a full scan is in flight — scan and
    // incremental writes must not interleave (LanceDB has no concurrent
    // writers). Merge into pending; startIndexing applies it after the scan.
    if (this.scanning) {
      for (const [filePath, kind] of changes) this.pendingIncremental.set(filePath, kind)
      return
    }

    const total = changes.size
    let completed = 0
    const counted = new Set<string>()
    const countFile = (filePath: string) => {
      if (counted.has(filePath)) return
      counted.add(filePath)
      completed++
      this.stateManager.reportFileProgress(completed, total)
    }
    if (total > 0) this.stateManager.reportFileQueueProgress(0, total)

    const blocks: Array<{ block: CodeBlock }> = []
    const texts: string[] = []
    const filesToDelete: string[] = []
    // filePath -> new content hash for files whose content changed (committed after success)
    const filesToUpdate = new Map<string, string>()

    for (const [filePath, kind] of changes) {
      if (kind === "unlink") {
        filesToDelete.push(filePath)
        continue
      }
      try {
        const stats = await fs.promises.stat(filePath)
        if (stats.size > MAX_FILE_SIZE_BYTES) {
          countFile(filePath)
          continue
        }
        const bytes = await readFile(filePath)
        if (isBinary(bytes)) {
          countFile(filePath)
          continue
        }
        const content = bytes.toString("utf-8")
        const fileHash = createHash("sha256").update(content).digest("hex")
        if (this.cacheManager.getHash(filePath) === fileHash) {
          countFile(filePath)
          continue
        }
        filesToUpdate.set(filePath, fileHash)

        const fileBlocks = await this.parser.parseFile(filePath, { content, fileHash })
        for (const block of fileBlocks) {
          blocks.push({ block })
          texts.push(block.content.trim())
        }
      } catch (err) {
        countFile(filePath)
        log.error(`incremental reindex failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (filesToDelete.length > 0) {
      for (const filePath of filesToDelete) {
        try {
          await this.vectorStore.deletePointsByFilePath(filePath)
          this.cacheManager.deleteHash(filePath)
        } catch (err) {
          log.error(`failed to delete points for ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
        }
        countFile(filePath)
      }
    }

    const changedFilePaths = [...filesToUpdate.keys()]
    try {
      // Always drop old points for changed files — including files that now
      // contain no indexable blocks (e.g. content cleared).
      if (changedFilePaths.length > 0) {
        await this.vectorStore.deletePointsByMultipleFilePaths(changedFilePaths)
      }

      if (blocks.length > 0) {
        const { embeddings } = await this.embedder.createEmbeddings(texts, { inputType: "search_document" })
        const points = blocks.map(({ block }, index) => {
          const vector = embeddings[index]
          if (!vector) throw new Error(`Missing embedding at index ${index}`)
          return {
            id: uuidv5(block.segmentHash, CODE_BLOCK_NAMESPACE),
            vector,
            payload: {
              filePath: relativePath(this.workspacePath, block.file_path),
              fileHash: block.fileHash,
              codeChunk: block.content,
              startLine: block.start_line,
              endLine: block.end_line,
            },
          }
        })
        await this.vectorStore.upsertPoints(points)
        // Files whose blocks were upserted count as completed.
        for (const block of blocks) countFile(block.block.file_path)
      }

      // Commit cache hashes only after the store was updated successfully.
      for (const [filePath, fileHash] of filesToUpdate) {
        this.cacheManager.updateHash(filePath, fileHash)
        countFile(filePath)
      }
      await this.vectorStore.markIndexingComplete()
      this.incrementalBatches++
      if (this.incrementalBatches >= this.optimizeInterval) {
        this.incrementalBatches = 0
        // Compact quietly, serialized — prevents fragmentation from many
        // small incremental commits.
        await this.vectorStore.optimizeTable()
      }
      this.stateManager.setSystemState("Indexed", "Index up-to-date.")
      log.info(`incrementally updated ${changedFilePaths.length} files (${blocks.length} blocks)`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error(`incremental update failed: ${message}`)
      // Don't clobber the more useful "rebuilding…" status while a corruption
      // rebuild is already in flight.
      if (!this.rebuilding) this.stateManager.setSystemState("Error", message)
    }
  }

  async searchIndex(query: string, directoryPrefix?: string): Promise<VectorStoreSearchResult[]> {
    if (!this.isFeatureEnabled) return []
    if (this.rebuilding) {
      throw new Error("Code index is rebuilding after corruption; retry shortly.")
    }
    const currentState = this.stateManager.getCurrentStatus().systemStatus
    if (currentState !== "Indexed" && currentState !== "Indexing" && currentState !== "Standby" && currentState !== "Locked") {
      throw new Error(`Code index is not ready for search. Current state: ${currentState}`)
    }
    if (!this.embedder || !this.vectorStore || !this.config) return []

    try {
      const { embeddings } = await this.embedder.createEmbeddings([query], { inputType: "search_query" })
      const vector = embeddings[0]
      if (!vector) throw new Error("Failed to generate embedding for query.")

      const normalizedPrefix = directoryPrefix ? path.normalize(directoryPrefix).replaceAll("\\", "/") : undefined
      const results = await this.vectorStore.search(
        vector,
        normalizedPrefix,
        this.config.searchMinScore,
        this.config.searchMaxResults,
      )
      // Filter to supported extensions
      const allowed = new Set(scannerExtensions)
      return results.filter((result) => {
        const file = result.payload?.filePath
        return typeof file === "string" && allowed.has(path.extname(file).toLowerCase())
      })
    } catch (err) {
      log.error(`search failed: ${err instanceof Error ? err.message : String(err)}`)
      // While locked the dataset may be mid-rebuild by the owning session —
      // degrade gracefully instead of surfacing a hard error.
      if (this.stateManager.getCurrentStatus().systemStatus === "Locked") return []
      if (this.rebuilding) {
        throw new Error(
          `semantic search failed; index corruption detected, rebuilding — retry shortly (${err instanceof Error ? err.message : String(err)})`,
        )
      }
      throw err
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.lockRetryTimer) {
      clearTimeout(this.lockRetryTimer)
      this.lockRetryTimer = undefined
    }
    this.scanner?.cancel()
    await this.disposeServices()
    await this.cacheManager?.flush().catch(() => {})
    if (this.lock) {
      await this.lock.release().catch(() => {})
      this.lock = undefined
    }
    this.stateManager.dispose()
    this.statusListeners.clear()
  }
}
