// LanceDB vector store, adapted from Kilo Code's lancedb-vector-store.ts (MIT).
import { createHash } from "node:crypto"
import * as path from "node:path"
import fs from "node:fs"
import * as lancedb from "@lancedb/lancedb"
import type { Connection, Table } from "@lancedb/lancedb"
import { DEFAULT_MAX_SEARCH_RESULTS, DEFAULT_SEARCH_MIN_SCORE } from "./constants.ts"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("lancedb-store")

/**
 * True when a LanceDB error indicates a damaged dataset (missing data files,
 * broken manifest) rather than a transient I/O failure. Only corruption
 * warrants wiping and rebuilding the index; transient errors must not destroy
 * a healthy dataset.
 */
export function isLikelyCorruption(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return /not found|missing|corrupt|manifest|fragment|data file/i.test(message)
}

// Every LanceDB operation is serialized through this single module-level queue.
// LanceDB does not support concurrent write sessions on the same dataset, and
// the delete-then-add upsert pattern spans two commits — interleaved writers
// corrupt the version chain (manifest referencing data files that are gone),
// which surfaces as "lance error: Not found: ...". Serializing all ops (writes,
// reads, optimize, metadata) makes corruption impossible within the worker.
let nativeQueue: Promise<void> = Promise.resolve()
function native<T>(run: () => Promise<T>): Promise<T> {
  const task = nativeQueue.then(run)
  nativeQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

const SCHEMA = "2"

/**
 * Version of the block-chunking scheme (how source files are split into
 * blocks). Bump when parsing/chunking changes block boundaries for any
 * extension, so existing indexes are recreated once instead of silently
 * keeping blocks chunked by the old scheme (the file-hash cache would not
 * notice: file contents did not change).
 *
 * "2" — JSON moved to fallback chunking (json-fallback-chunking).
 */
const BLOCK_SCHEME_VERSION = "2"
const KEY = {
  schema: "index_schema",
  blockScheme: "block_scheme",
  size: "vector_size",
  complete: "indexing_complete",
  provider: "embedding_provider",
  model: "embedding_model_id",
  dimension: "embedding_dimension",
} as const

export type Point = {
  id: string
  vector: number[]
  payload: {
    filePath: string
    fileHash: string
    codeChunk: string
    startLine: number
    endLine: number
  }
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

type EmbeddingProfile = {
  provider: string
  modelId: string
  dimension: number
}

/**
 * Local vector store using LanceDB. Vectors are stored in a table named
 * "vector", with a companion "metadata" table describing the embedding
 * profile (model, dimension, schema) and the block-chunking scheme version,
 * so the index can be recreated when the embedding model or the chunking
 * scheme changes.
 *
 * All public methods are serialized via `native()`; internal helpers are plain
 * and must only be called from within a serialized public method.
 */
export class LanceDBVectorStore {
  private readonly vectorSize: number
  private readonly dbPath: string
  private readonly workspacePath: string
  private readonly profile: EmbeddingProfile
  private db: Connection | null = null
  private table: Table | null = null
  private readonly vectorTableName = "vector"
  private readonly metadataTableName = "metadata"

  /**
   * Invoked when a runtime operation fails with a corruption-like error, so
   * the manager can rebuild immediately instead of waiting for the next
   * session start. Never set for read-only (locked) stores — a locked session
   * must not touch another owner's dataset.
   */
  onCorruption: ((error: unknown) => void) | undefined

  /** Logs and forwards corruption-like failures to the manager; other errors are left untouched. */
  private fireCorruptionIfAny(error: unknown): void {
    if (!isLikelyCorruption(error)) return
    log.warn(`LanceDB corruption detected: ${error instanceof Error ? error.message : String(error)}`)
    this.onCorruption?.(error)
  }

  constructor(workspacePath: string, vectorSize: number, dbDirectory: string, profile?: EmbeddingProfile) {
    this.vectorSize = vectorSize
    this.workspacePath = workspacePath
    this.profile =
      profile ??
      ({
        provider: "openrouter",
        modelId: "",
        dimension: vectorSize,
      } as EmbeddingProfile)
    const basename = path.basename(workspacePath)
    const hash = createHash("sha256").update(workspacePath).digest("hex")
    const dbName = `${basename}-${hash.substring(0, 16)}`
    this.dbPath = path.join(dbDirectory, dbName)
  }

  private async getDb(): Promise<Connection> {
    if (this.db) return this.db
    if (!fs.existsSync(this.dbPath)) fs.mkdirSync(this.dbPath, { recursive: true })
    this.db = await lancedb.connect(this.dbPath)
    return this.db
  }

  private async getTable(): Promise<Table> {
    if (this.table) return this.table
    const db = await this.getDb()
    this.table = await db.openTable(this.vectorTableName)
    return this.table
  }

  private createSampleData() {
    return [
      {
        id: "sample",
        vector: new Array(this.vectorSize).fill(0),
        filePath: "sample",
        fileHash: "sample",
        codeChunk: "sample",
        startLine: 0,
        endLine: 0,
      },
    ]
  }

  private createMetadataData() {
    return [
      { key: KEY.schema, value: SCHEMA },
      { key: KEY.blockScheme, value: BLOCK_SCHEME_VERSION },
      { key: KEY.size, value: String(this.vectorSize) },
      { key: KEY.provider, value: this.profile.provider },
      { key: KEY.model, value: this.profile.modelId },
      { key: KEY.dimension, value: String(this.profile.dimension) },
      { key: KEY.complete, value: "false" },
    ]
  }

  private async createVectorTable(db: Connection): Promise<void> {
    this.table = await db.createTable(this.vectorTableName, this.createSampleData())
    if (this.table) {
      await this.table.delete("id = 'sample'")
    }
  }

  private async createMetadataTable(db: Connection): Promise<void> {
    await db.createTable(this.metadataTableName, this.createMetadataData())
  }

  private async dropTableIfExists(db: Connection, tableName: string): Promise<void> {
    const tableNames = await db.tableNames()
    if (tableNames.includes(tableName)) {
      await db.dropTable(tableName)
    }
  }

  private isValidMetadataKey(key: string): boolean {
    return Object.values(KEY).includes(key as (typeof KEY)[keyof typeof KEY])
  }

  private parseNumber(value: unknown): number | undefined {
    const dim = Number(value)
    if (!Number.isFinite(dim) || dim <= 0) return undefined
    return dim
  }

  private async getMetadataValue(db: Connection, key: string): Promise<unknown | undefined> {
    if (!this.isValidMetadataKey(key)) {
      throw new Error(`Invalid metadata key: ${key}`)
    }
    const metadataTable = await db.openTable(this.metadataTableName)
    const rows = await metadataTable.query().where(`key = '${key}'`).toArray()
    return rows.length > 0 ? rows[0].value : undefined
  }

  private async getStoredVectorSize(db: Connection): Promise<number | null> {
    const value = await this.getMetadataValue(db, KEY.size)
    if (value === undefined) return null
    return this.parseNumber(value) ?? null
  }

  private async getStoredEmbeddingProfile(db: Connection): Promise<EmbeddingProfile | undefined> {
    const provider = await this.getMetadataValue(db, KEY.provider)
    const modelId = await this.getMetadataValue(db, KEY.model)
    const dimension = await this.getMetadataValue(db, KEY.dimension)
    if (typeof provider !== "string" || typeof modelId !== "string") return undefined
    const dim = this.parseNumber(dimension)
    if (!dim) return undefined
    return { provider, modelId, dimension: dim }
  }

  private isEmbeddingProfileMatch(profile: EmbeddingProfile): boolean {
    return (
      profile.provider === this.profile.provider &&
      profile.modelId === this.profile.modelId &&
      profile.dimension === this.profile.dimension
    )
  }

  /**
   * Opens (or creates) the database and tables. Recreates tables when the
   * vector size, embedding profile or block-chunking scheme version no longer
   * matches. Returns true when the tables were (re)created, false when an
   * existing compatible index was kept.
   */
  async initialize(): Promise<boolean> {
    return native(async () => {
      await this.closeConnect()
      const db = await this.getDb()

      const tableNames = await db.tableNames()
      const vectorTableExists = tableNames.includes(this.vectorTableName)
      const metadataTableExists = tableNames.includes(this.metadataTableName)

      if (!vectorTableExists) {
        await this.createVectorTable(db)
        await this.createMetadataTable(db)
        log.info(`LanceDB store created at ${this.dbPath}`)
        return true
      }

      this.table = await db.openTable(this.vectorTableName)

      // Read metadata up front: the recreation decision and the corruption
      // canary gating both depend on it. A missing/corrupt metadata table
      // surfaces here and the manager rebuilds.
      const storedVectorSize = metadataTableExists ? await this.getStoredVectorSize(db) : null
      const storedSchema = metadataTableExists ? await this.getMetadataValue(db, KEY.schema) : undefined
      // An old index without the block_scheme key also mismatches (undefined
      // !== version) — that is the intended one-time rebuild after the update.
      // The read-only path never consults this key, so locked sessions on
      // pre-block_scheme datasets keep searching until the owner rebuilds.
      const storedBlockScheme = metadataTableExists ? await this.getMetadataValue(db, KEY.blockScheme) : undefined
      const completeFlag = metadataTableExists ? await this.getMetadataValue(db, KEY.complete) : undefined
      const pointCount = await this.table.countRows()

      let needsRecreation = false
      if (
        String(storedSchema) !== SCHEMA ||
        String(storedBlockScheme) !== BLOCK_SCHEME_VERSION ||
        storedVectorSize === null ||
        storedVectorSize !== this.vectorSize
      ) {
        needsRecreation = true
      }

      if (!needsRecreation && pointCount > 0) {
        const storedProfile = metadataTableExists ? await this.getStoredEmbeddingProfile(db) : undefined
        if (!storedProfile || !this.isEmbeddingProfileMatch(storedProfile)) {
          needsRecreation = true
        }
      }

      if (needsRecreation) {
        await this.dropTableIfExists(db, this.vectorTableName)
        await this.dropTableIfExists(db, this.metadataTableName)
        await this.createVectorTable(db)
        await this.createMetadataTable(db)
        log.info(`LanceDB store recreated for embedding profile or block scheme change (size ${this.vectorSize})`)
        return true
      }

      // Corruption canary. A dataset cleanly finished (indexing_complete=true)
      // only gets a constant-cost read of the first row batch — the full
      // vector scan (linear in index size) is reserved for the crash window
      // (flag != true), where a previous write may have been interrupted.
      if (completeFlag === "true") {
        await this.validateReadableCheap()
      } else {
        await this.validateReadable()
      }

      log.info("LanceDB store opened with existing index")
      return false
    })
  }

  private async validateReadable(): Promise<void> {
    try {
      await this.table!.search(new Array(this.vectorSize).fill(0)).limit(1).toArray()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`LanceDB dataset is corrupt (${message}); it will be rebuilt`)
      throw error
    }
  }

  /**
   * Constant-cost canary: reads the first row batch of the vector table, so a
   * missing/truncated first data file is caught without scanning the whole
   * index (the full search reads every vector and grows linearly with it).
   */
  private async validateReadableCheap(): Promise<void> {
    try {
      await this.table!.query().limit(1).toArray()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log.warn(`LanceDB dataset is corrupt (${message}); it will be rebuilt`)
      throw error
    }
  }

  /**
   * Opens the existing vector table in read-only mode — no table creation, no
   * metadata writes. Used by a locked session so `semantic_search` still works
   * while another process owns the index. Returns false when the dataset or
   * vector table does not exist yet (e.g. the owner is still building it).
   */
  async openReadOnly(): Promise<boolean> {
    return native(async () => {
      try {
        if (!fs.existsSync(this.dbPath)) return false
        const db = await this.getDb()
        const tables = await db.tableNames()
        if (!tables.includes(this.vectorTableName)) return false
        this.table = await db.openTable(this.vectorTableName)
        log.info("LanceDB store opened read-only (locked session)")
        return true
      } catch (error) {
        log.warn(`read-only open failed: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    })
  }

  async upsertPoints(points: Point[]): Promise<void> {
    if (points.length === 0) return
    return native(async () => {
      const table = await this.getTable()
      try {
        const lanceData = points.map((point) => ({
          id: point.id,
          vector: point.vector,
          filePath: point.payload.filePath,
          fileHash: point.payload.fileHash,
          codeChunk: point.payload.codeChunk,
          startLine: point.payload.startLine,
          endLine: point.payload.endLine,
        }))

        const existingIds = lanceData.map((d) => d.id)
        if (existingIds.length > 0) {
          const escapedIds = existingIds.map((id) => `'${this.escapeSqlString(id)}'`).join(", ")
          await table.delete(`id IN (${escapedIds})`)
        }

        await table.add(lanceData)
      } catch (error) {
        log.error(`failed to upsert points: ${error instanceof Error ? error.message : String(error)}`)
        this.fireCorruptionIfAny(error)
        throw error
      }
    })
  }

  private escapeSqlString(value: string): string {
    return value.replace(/'/g, "''")
  }

  private escapeSqlLikePattern(pattern: string): string {
    let escaped = this.escapeSqlString(pattern)
    escaped = escaped.replace(/\\/g, "\\\\")
    escaped = escaped.replace(/%/g, "\\%").replace(/_/g, "\\_")
    return escaped
  }

  async search(
    queryVector: number[],
    directoryPrefix?: string,
    minScore?: number,
    maxResults?: number,
  ): Promise<VectorStoreSearchResult[]> {
    return native(async () => {
      try {
        const table = await this.getTable()
        const actualMinScore = minScore ?? DEFAULT_SEARCH_MIN_SCORE
        const actualMaxResults = maxResults ?? DEFAULT_MAX_SEARCH_RESULTS

        let filter = ""
        if (directoryPrefix) {
          const escapedPrefix = this.escapeSqlLikePattern(directoryPrefix)
          // Match the exact directory or anything under it. A bare prefix
          // match (`filePath LIKE 'src%'`) would also return sibling
          // directories such as `src2/...`.
          filter = `(\`filePath\` = '${escapedPrefix}') OR (\`filePath\` LIKE '${escapedPrefix}/%')`
        }

        let searchQuery = await table.search(queryVector)
        if (filter !== "") {
          searchQuery = searchQuery.where(filter)
        }
        searchQuery = searchQuery
          .distanceType("cosine")
          .distanceRange(0, 1 - actualMinScore)
          .limit(actualMaxResults)

        const list = await searchQuery.toArray()
        return list.map((result) => ({
          id: String(result.id),
          score: 1 - result._distance,
          payload: {
            filePath: result.filePath,
            fileHash: result.fileHash,
            codeChunk: result.codeChunk,
            startLine: result.startLine,
            endLine: result.endLine,
          },
        }))
      } catch (error) {
        log.error(`failed to search: ${error instanceof Error ? error.message : String(error)}`)
        this.fireCorruptionIfAny(error)
        throw error
      }
    })
  }

  async deletePointsByFilePath(filePath: string): Promise<void> {
    return this.deletePointsByMultipleFilePaths([filePath])
  }

  async deletePointsByMultipleFilePaths(filePaths: string[]): Promise<void> {
    if (filePaths.length === 0) return
    return native(async () => {
      try {
        const table = await this.getTable()
        const normalizedPaths = filePaths.map((fp) =>
          path.normalize(path.isAbsolute(fp) ? path.relative(this.workspacePath, fp) : fp),
        )
        const escapedPaths = normalizedPaths.map((fp) => `'${this.escapeSqlString(fp)}'`).join(", ")
        const filterCondition = `\`filePath\` IN (${escapedPaths})`
        await table.delete(filterCondition)
      } catch (error) {
        log.error(`failed to delete points: ${error instanceof Error ? error.message : String(error)}`)
        this.fireCorruptionIfAny(error)
        throw error
      }
    })
  }

  async clearIndexData(): Promise<void> {
    return native(async () => {
      await this.closeConnect()
      try {
        if (fs.existsSync(this.dbPath)) {
          fs.rmSync(this.dbPath, { recursive: true, force: true })
        }
      } catch (error) {
        log.error(`failed to remove db directory: ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    })
  }

  private async upsertMetadata(metadataTable: Table, key: string, value: unknown): Promise<void> {
    if (!this.isValidMetadataKey(key)) {
      throw new Error(`Invalid metadata key: ${key}`)
    }
    await metadataTable.delete(`key = '${key}'`)
    await metadataTable.add([{ key, value: String(value) }])
  }

  /**
   * Writes the embedding profile as a single delete+add instead of one
   * delete+add per key: every write creates a new metadata-table version, and
   * this runs on every scan and incremental batch — batching keeps the
   * metadata version log from growing ~5x faster than necessary.
   */
  private async persistEmbeddingProfile(metadataTable: Table): Promise<void> {
    const entries = [
      { key: KEY.schema, value: SCHEMA },
      { key: KEY.provider, value: this.profile.provider },
      { key: KEY.model, value: this.profile.modelId },
      { key: KEY.dimension, value: String(this.profile.dimension) },
      { key: KEY.size, value: String(this.vectorSize) },
    ]
    const escapedKeys = entries.map((entry) => `'${entry.key}'`).join(", ")
    await metadataTable.delete(`key IN (${escapedKeys})`)
    await metadataTable.add(entries)
  }

  async markIndexingComplete(): Promise<void> {
    return native(async () => {
      try {
        const db = await this.getDb()
        const metadataTable = await db.openTable(this.metadataTableName)
        await this.persistEmbeddingProfile(metadataTable)
        await this.upsertMetadata(metadataTable, KEY.complete, "true")
      } catch (error) {
        log.error(`failed to mark indexing complete: ${error instanceof Error ? error.message : String(error)}`)
        this.fireCorruptionIfAny(error)
        throw error
      }
    })
  }

  async markIndexingIncomplete(): Promise<void> {
    return native(async () => {
      try {
        const db = await this.getDb()
        const metadataTable = await db.openTable(this.metadataTableName)
        await this.persistEmbeddingProfile(metadataTable)
        await this.upsertMetadata(metadataTable, KEY.complete, "false")
      } catch (error) {
        log.error(`failed to mark indexing incomplete: ${error instanceof Error ? error.message : String(error)}`)
        this.fireCorruptionIfAny(error)
        throw error
      }
    })
  }

  /**
   * Compacts and cleans up old versions of the vector table AND the companion
   * metadata table. The metadata table records the embedding profile and the
   * completion flag on every scan / incremental batch; without compaction here
   * it accumulates a version per write (delete+add per key) and can grow to
   * dwarf the vector data. cleanupOlderThan defaults to a 60s margin so a
   * version created just before compaction is never pruned while an in-flight
   * reader might still reference it.
   */
  async optimizeTable(cleanupOlderThan: Date = new Date(Date.now() - 60_000)): Promise<void> {
    return native(async () => {
      try {
        const options = { cleanupOlderThan, deleteUnverified: false }
        await (await this.getTable()).optimize(options)
        const db = await this.getDb()
        const metadataTable = await db.openTable(this.metadataTableName)
        await metadataTable.optimize(options)
        log.info("optimized LanceDB table")
      } catch (error) {
        log.error(`optimize failed: ${error instanceof Error ? error.message : String(error)}`)
        // Best-effort by design, but a corruption here still needs to reach the
        // manager (e.g. compaction touching a missing data file).
        this.fireCorruptionIfAny(error)
      }
    })
  }

  async close(): Promise<void> {
    return native(async () => {
      await this.closeConnect()
    })
  }

  private async closeConnect(): Promise<void> {
    this.table = null
    if (this.db) {
      await this.db.close()
      this.db = null
    }
  }
}
