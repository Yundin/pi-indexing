// Indexing config: persisted state + defaults, per spec (indexing-management).
import type { IndexingConfigInput } from "./protocol.ts"

export const DEFAULT_MODEL = "openai/text-embedding-3-small"
export const DEFAULT_SEARCH_MIN_SCORE = 0.4
export const DEFAULT_SEARCH_MAX_RESULTS = 50
export const DEFAULT_EMBEDDING_BATCH_SIZE = 60

export type IndexingConfig = {
  enabled: boolean
  model: string
  searchMinScore: number
  searchMaxResults: number
  embeddingBatchSize: number
}

export function defaultConfig(): IndexingConfig {
  return {
    enabled: false,
    model: DEFAULT_MODEL,
    searchMinScore: DEFAULT_SEARCH_MIN_SCORE,
    searchMaxResults: DEFAULT_SEARCH_MAX_RESULTS,
    embeddingBatchSize: DEFAULT_EMBEDDING_BATCH_SIZE,
  }
}

export function toConfigInput(config: IndexingConfig): IndexingConfigInput {
  return {
    model: config.model,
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
    searchMinScore: num(obj.searchMinScore, defaults.searchMinScore, 0, 1),
    searchMaxResults: num(obj.searchMaxResults, defaults.searchMaxResults, 1, 500),
    embeddingBatchSize: num(obj.embeddingBatchSize, defaults.embeddingBatchSize, 10, 200),
  }
}
