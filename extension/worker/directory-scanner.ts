// Directory scanner: discovers supported files, parses semantic blocks and
// upserts them in batches. Adapted from Kilo Code's processors/scanner.ts (MIT).
import { stat, readFile, readdir } from "node:fs/promises"
import type { Dirent } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { FileIgnore, type IgnoreMatcher } from "./ignore.ts"
import { scannerExtensions } from "./supported-extensions.ts"
import type { CodeBlock } from "./code-parser.ts"
import type { CodeParser } from "./code-parser.ts"
import type { OpenRouterEmbedder } from "./embedder.ts"
import type { LanceDBVectorStore, Point } from "./lancedb-store.ts"
import type { CacheManager } from "./cache-manager.ts"
import { CODE_BLOCK_NAMESPACE, MAX_FILE_SIZE_BYTES, MAX_BATCH_RETRIES, INITIAL_RETRY_DELAY_MS, PARSING_CONCURRENCY } from "./constants.ts"
import { isBinary } from "./is-binary.ts"
import { uuidv5 } from "./uuid.ts"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("indexing-scanner")

export type ScanResult = {
  processed: number
  skipped: number
  totalBlockCount: number
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function relativePath(root: string, filePath: string): string {
  return toPosix(path.relative(root, filePath)).replaceAll("\\", "/")
}

/**
 * Scans a workspace and indexes supported files. Runs inside the worker.
 */
export type ScanCallbacks = {
  /** Called once the candidate list is known (after the glob pass). */
  onTotal?: (total: number) => void
  /** Called each time a file is parsed (changed content → re-indexed). */
  onParseProgress?: (parsed: number, totalFiles: number) => void
  /** Called once, when parsing ends and embedding begins, with the fixed block total. */
  onEmbedPhase?: (totalBlocks: number) => void
  /** Called each time a batch of blocks is committed to the store. */
  onEmbedProgress?: (committedBlocks: number, totalBlocks: number) => void
}

export class DirectoryScanner {
  private cancelled = false
  private workspaceRoot = ""
  /** Blocks put into batches so far in the current scan (fixed at embed-phase start). */
  private queuedBlocks = 0
  /** Blocks actually committed to the store in the current scan. */
  private committedBlocks = 0
  /** True once the embed phase started; embed progress is only emitted after it. */
  private embedPhaseStarted = false
  private readonly extensions: ReadonlySet<string>
  private batchSegmentThreshold: number
  private readonly maxBatchRetries: number
  private readonly embedder: OpenRouterEmbedder
  private readonly vectorStore: LanceDBVectorStore
  private readonly codeParser: CodeParser
  private readonly cacheManager: CacheManager
  private readonly ignoreInstance: IgnoreMatcher

  constructor(
    embedder: OpenRouterEmbedder,
    vectorStore: LanceDBVectorStore,
    codeParser: CodeParser,
    cacheManager: CacheManager,
    ignoreInstance: IgnoreMatcher,
    batchSegmentThreshold?: number,
    maxBatchRetries?: number,
    extensions: readonly string[] = scannerExtensions,
  ) {
    this.embedder = embedder
    this.vectorStore = vectorStore
    this.codeParser = codeParser
    this.cacheManager = cacheManager
    this.ignoreInstance = ignoreInstance
    this.batchSegmentThreshold = batchSegmentThreshold ?? 60
    this.maxBatchRetries = maxBatchRetries ?? MAX_BATCH_RETRIES
    this.extensions = new Set(extensions)
  }

  cancel(): void {
    this.cancelled = true
  }

  isCancelled(): boolean {
    return this.cancelled
  }

  /**
   * Walks the workspace tree and returns absolute file paths, pruning descent
   * into directories fully covered by the built-in ignore rules (FileIgnore)
   * or by .gitignore/.piignore. Mirrors the previous glob-recursive-walk
   * semantics (dot:false, nodir): dot entries are skipped and symlinks are
   * treated as leaves (never followed). Without pruning, the walk enumerated
   * every file under node_modules (~23k paths) before the candidate filter
   * dropped them — this walk only touches directories that can contain
   * indexable files.
   */
  private async walkProject(root: string): Promise<string[]> {
    const results: string[] = []
    const pending: string[] = [""]

    while (pending.length > 0) {
      if (this.cancelled) return results
      const rel = pending.pop()!
      const abs = rel === "" ? root : path.join(root, rel)

      let entries: Dirent[]
      try {
        entries = await readdir(abs, { withFileTypes: true })
      } catch (error) {
        log.debug(`skipping unreadable directory ${abs}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }

      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        if (this.cancelled) return results
        if (entry.name.startsWith(".")) continue
        const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`
        if (entry.isDirectory()) {
          if (!this.shouldPruneDir(entryRel)) pending.push(entryRel)
        } else {
          results.push(path.join(root, entryRel))
        }
      }
    }

    return results
  }

  /** Whether a directory subtree can be skipped entirely: built-in rules first, then .gitignore/.piignore. */
  private shouldPruneDir(rel: string): boolean {
    if (FileIgnore.matchDir(rel)) return true
    return this.ignoreInstance.ignoresDir(rel)
  }

  async scanDirectory(
    directory: string,
    callbacks?: ScanCallbacks,
  ): Promise<ScanResult> {
    this.cancelled = false
    this.workspaceRoot = directory
    this.queuedBlocks = 0
    this.committedBlocks = 0
    this.embedPhaseStarted = false

    const allPaths = await this.walkProject(directory)

    const supportedPaths = allPaths.filter((filePath) => {
      const ext = path.extname(filePath).toLowerCase()
      const relativeFilePath = relativePath(directory, filePath)
      if (!relativeFilePath) return false
      if (FileIgnore.match(relativeFilePath)) return false
      return this.extensions.has(ext) && !this.ignoreInstance.ignores(relativeFilePath)
    })

    log.info(`scanning ${directory}: discovered ${allPaths.length} files, ${supportedPaths.length} candidates`)
    callbacks?.onTotal?.(supportedPaths.length)

    const processedFiles = new Set<string>()
    let processedCount = 0
    let skippedCount = 0
    let totalBlockCount = 0

    // Batch accumulation (protected by the single-threaded worker loop)
    let currentBatchBlocks: CodeBlock[] = []
    let currentBatchTexts: string[] = []
    let batchFileInfos: Array<{ filePath: string; fileHash: string; isNew: boolean }> = []
    let failedBatches = 0
    let lastBatchError: unknown
    let batchPromiseChain: Promise<void> = Promise.resolve()

    const queueBatch = (blocks: CodeBlock[], texts: string[], infos: Array<{ filePath: string; fileHash: string; isNew: boolean }>) => {
      this.queuedBlocks += blocks.length
      // Keep the chain alive on failure: a rejected chain would silently skip
      // every subsequently queued batch (the scan would report success with a
      // truncated index). Failures are counted and surfaced at the end.
      batchPromiseChain = batchPromiseChain
        .then(() =>
          this.processBatch(blocks, texts, infos, commitBatchCache, () => {
            // Embed progress is only meaningful once the parse phase ended and
            // the block total is fixed — the ratio can then only grow.
            if (this.embedPhaseStarted) callbacks?.onEmbedProgress?.(this.committedBlocks, this.queuedBlocks)
          }),
        )
        .catch((err) => {
          failedBatches++
          lastBatchError = err
          log.error(`batch failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      return batchPromiseChain
    }

    /** Called after a batch is successfully embedded and upserted. */
    const commitBatchCache = (infos: Array<{ filePath: string; fileHash: string; isNew: boolean }>) => {
      for (const info of infos) {
        this.cacheManager.updateHash(info.filePath, info.fileHash)
      }
    }

    const processFile = async (filePath: string) => {
      if (this.cancelled) return
      try {
        const stats = await stat(filePath)
        if (this.cancelled) return
        if (stats.size > MAX_FILE_SIZE_BYTES) {
          skippedCount++
          return
        }

        const bytes = await readFile(filePath)
        if (isBinary(bytes)) {
          skippedCount++
          return
        }
        const content = bytes.toString("utf-8")
        if (this.cancelled) return

        const currentFileHash = createHash("sha256").update(content).digest("hex")
        processedFiles.add(filePath)

        const cachedFileHash = this.cacheManager.getHash(filePath)
        const isNewFile = !cachedFileHash
        if (cachedFileHash === currentFileHash) {
          skippedCount++
          return
        }

        const blocks = await this.codeParser.parseFile(filePath, { content, fileHash: currentFileHash })
        if (this.cancelled) return

        const fileBlockCount = blocks.length
        processedCount++
        callbacks?.onParseProgress?.(processedCount, supportedPaths.length)

        if (!isNewFile) {
          await this.vectorStore.deletePointsByMultipleFilePaths([filePath])
        }

        if (blocks.length > 0) {
          let queued = false
          const info = { filePath, fileHash: currentFileHash, isNew: true }
          for (const block of blocks) {
            if (this.cancelled) break
            const trimmedContent = block.content.trim()
            if (!trimmedContent) continue

            currentBatchBlocks.push(block)
            currentBatchTexts.push(trimmedContent)

            if (currentBatchBlocks.length >= this.batchSegmentThreshold) {
              const batchBlocks = [...currentBatchBlocks]
              const batchTexts = [...currentBatchTexts]
              const batchInfos = queued ? [...batchFileInfos] : [...batchFileInfos, info]
              queued = true
              currentBatchBlocks = []
              currentBatchTexts = []
              batchFileInfos = []
              void queueBatch(batchBlocks, batchTexts, batchInfos)
            }
          }

          totalBlockCount += fileBlockCount
          if (!queued) {
            batchFileInfos.push(info)
            queued = true
          }
        } else {
          this.cacheManager.updateHash(filePath, currentFileHash)
        }
      } catch (error) {
        log.error(`error processing file ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // Bounded-concurrency parse loop (classic worker pool). processFile and
    // queueBatch are declared above; the pool is started after all parses queue.
    const parseConcurrency = PARSING_CONCURRENCY
    let nextIndex = 0
    const parsePool = async () => {
      while (nextIndex < supportedPaths.length) {
        if (this.cancelled) return
        const filePath = supportedPaths[nextIndex++]
        await processFile(filePath)
      }
    }
    const parseWorkers = Array.from({ length: Math.min(parseConcurrency, supportedPaths.length) }, () => parsePool())
    const waitForParses = Promise.all(parseWorkers).then(() => {})

    await waitForParses

    // Flush remaining batch. Queued without awaiting: the chain below drains
    // it (and everything before it), and in-flight commits get to report embed
    // progress while the embed phase is active.
    if (currentBatchBlocks.length > 0 && !this.cancelled) {
      const batchBlocks = [...currentBatchBlocks]
      const batchTexts = [...currentBatchTexts]
      const batchInfos = [...batchFileInfos]
      currentBatchBlocks = []
      currentBatchTexts = []
      batchFileInfos = []
      void queueBatch(batchBlocks, batchTexts, batchInfos)
    }

    if (this.cancelled) {
      log.info(`scan cancelled after ${processedCount} processed`)
      return { processed: processedCount, skipped: skippedCount, totalBlockCount }
    }

    // Enter the embedding phase with the final block total. Every batch is
    // queued now, so the fixed denominator makes the ratio monotonic — and
    // commits that already landed during parsing are reported immediately.
    if (this.queuedBlocks > 0) {
      this.embedPhaseStarted = true
      callbacks?.onEmbedPhase?.(this.queuedBlocks)
      callbacks?.onEmbedProgress?.(this.committedBlocks, this.queuedBlocks)
    }

    await batchPromiseChain

    // Handle deleted / no-longer-supported files
    const oldHashes = this.cacheManager.getAllHashes()
    for (const cachedFilePath of Object.keys(oldHashes)) {
      if (!processedFiles.has(cachedFilePath)) {
        try {
          await this.vectorStore.deletePointsByFilePath(cachedFilePath)
          this.cacheManager.deleteHash(cachedFilePath)
        } catch (error) {
          log.error(`failed to delete points for ${cachedFilePath}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }

    await this.cacheManager.flush()
    log.info(`scan complete: ${processedCount} processed, ${skippedCount} skipped, ${totalBlockCount} blocks`)
    if (failedBatches > 0) {
      // Never report success when part of the index is missing — surface the
      // failure (with the real cause, e.g. an embedding 401) so the caller can
      // show an Error status and the user can act on it.
      const detail = lastBatchError instanceof Error ? lastBatchError.message : String(lastBatchError ?? "unknown error")
      throw new Error(
        `Indexing completed with ${failedBatches} failed batch(es); the index may be incomplete. Last error: ${detail}`,
      )
    }
    return { processed: processedCount, skipped: skippedCount, totalBlockCount }
  }

  private async processBatch(
    batchBlocks: CodeBlock[],
    batchTexts: string[],
    batchFileInfos: Array<{ filePath: string; fileHash: string; isNew: boolean }>,
    onBatchCommitted?: (infos: Array<{ filePath: string; fileHash: string; isNew: boolean }>) => void,
    onBatchProgress?: () => void,
  ): Promise<void> {
    if (this.cancelled || batchBlocks.length === 0) return

    let attempts = 0
    let lastError: Error | null = null
    let success = false

    while (attempts < this.maxBatchRetries && !success) {
      attempts++
      if (this.cancelled) return

      try {
        const uniqueFilePaths = [...new Set(batchFileInfos.filter((info) => !info.isNew).map((info) => info.filePath))]
        if (uniqueFilePaths.length > 0) {
          await this.vectorStore.deletePointsByMultipleFilePaths(uniqueFilePaths)
        }

        if (this.cancelled) return

        const { embeddings } = await this.embedder.createEmbeddings(batchTexts, { inputType: "search_document" })

        const points: Point[] = batchBlocks.map((block, index) => {
          const vector = embeddings[index]
          if (!vector) {
            throw new Error(`Missing embedding for block at index ${index}`)
          }
          return {
            id: uuidv5(block.segmentHash, CODE_BLOCK_NAMESPACE),
            vector,
            payload: {
              filePath: relativePath(this.workspaceRoot, block.file_path),
              fileHash: block.fileHash,
              codeChunk: block.content,
              startLine: block.start_line,
              endLine: block.end_line,
            },
          }
        })

        await this.vectorStore.upsertPoints(points)
        this.committedBlocks += batchBlocks.length
        onBatchCommitted?.(batchFileInfos)
        onBatchProgress?.()
        success = true
      } catch (error) {
        lastError = error as Error
        log.error(`batch attempt ${attempts} failed: ${error instanceof Error ? error.message : String(error)}`)
        if (attempts < this.maxBatchRetries) {
          const delay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts - 1)
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    }

    if (!success && lastError) {
      throw lastError
    }
  }
}
