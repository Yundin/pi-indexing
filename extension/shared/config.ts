// Indexing config: persisted state + defaults, per spec (indexing-management).
import type { IndexingConfigInput } from "./protocol.ts"

export const DEFAULT_MODEL = "perplexity/pplx-embed-v1-0.6b"
export const DEFAULT_EMBEDDING_DIMENSIONS = 1024
export const DEFAULT_SEARCH_MIN_SCORE = 0.4
export const DEFAULT_SEARCH_MAX_RESULTS = 50
export const DEFAULT_EMBEDDING_BATCH_SIZE = 60

/** Clamp range for the embedding dimension (32–4096, per model cards). */
export const MIN_EMBEDDING_DIMENSIONS = 32
export const MAX_EMBEDDING_DIMENSIONS = 4096

export type IndexingConfig = {
  enabled: boolean
  model: string
  /** Output vector size requested from the embedding API (MRL truncation). */
  embeddingDimensions: number
  searchMinScore: number
  searchMaxResults: number
  embeddingBatchSize: number
}

export function defaultConfig(): IndexingConfig {
  return {
    enabled: false,
    model: DEFAULT_MODEL,
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    searchMinScore: DEFAULT_SEARCH_MIN_SCORE,
    searchMaxResults: DEFAULT_SEARCH_MAX_RESULTS,
    embeddingBatchSize: DEFAULT_EMBEDDING_BATCH_SIZE,
  }
}

export function toConfigInput(config: IndexingConfig): IndexingConfigInput {
  return {
    model: config.model,
    embeddingDimensions: config.embeddingDimensions,
    searchMinScore: config.searchMinScore,
    searchMaxResults: config.searchMaxResults,
    embeddingBatchSize: config.embeddingBatchSize,
  }
}

/** Coerce an unknown parsed value into a valid IndexingConfig. */
export function normalizeConfig(raw: unknown): IndexingConfig {
  const defaults = defaultConfig()
  if (!raw || typeof raw !== "object") return defaults
  const obj = raw as Record<string, unknown>
  const num = (value: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }
  return {
    enabled: obj.enabled === true,
    model: typeof obj.model === "string" && obj.model.length > 0 ? obj.model : defaults.model,
    embeddingDimensions: num(obj.embeddingDimensions, defaults.embeddingDimensions, MIN_EMBEDDING_DIMENSIONS, MAX_EMBEDDING_DIMENSIONS),
    searchMinScore: num(obj.searchMinScore, defaults.searchMinScore, 0, 1),
    searchMaxResults: num(obj.searchMaxResults, defaults.searchMaxResults, 1, 500),
    embeddingBatchSize: num(obj.embeddingBatchSize, defaults.embeddingBatchSize, 10, 200),
  }
}
