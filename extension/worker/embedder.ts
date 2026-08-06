// OpenRouter embedder, adapted from Kilo Code's embedders/openrouter.ts (MIT).
import OpenAI from "openai"
import { MAX_BATCH_TOKENS, MAX_ITEM_TOKENS, MAX_BATCH_RETRIES, INITIAL_RETRY_DELAY_MS, EMBEDDING_REQUEST_TIMEOUT_MS } from "./constants.ts"
import { createServiceLog } from "./log.ts"

const log = createServiceLog("embedder-openrouter")

export type EmbeddingInputType = "search_query" | "search_document"

export type EmbeddingRequestOptions = {
  model?: string
  inputType?: EmbeddingInputType
  dimensions?: number
}

export type EmbeddingResponse = {
  embeddings: number[][]
  usage: { promptTokens: number; totalTokens: number }
}

type EmbeddingItem = {
  embedding: string | number[]
  [key: string]: unknown
}

type OpenRouterEmbeddingResponse = {
  data?: EmbeddingItem[]
  error?: string | { code?: string | number; message?: string }
  usage?: { prompt_tokens?: number; total_tokens?: number }
}

type HttpError = Error & { status?: number }

/** Simple promise-chain mutex. */
class Mutex {
  private queue: Promise<void> = Promise.resolve()

  acquire(): Promise<() => void> {
    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const prev = this.queue
    this.queue = prev.then(() => next)
    return prev.then(() => release)
  }
}

// Global rate limit state shared across all embedder instances (per worker).
const globalRateLimitState = {
  isRateLimited: false,
  rateLimitResetTime: 0,
  consecutiveRateLimitErrors: 0,
  lastRateLimitError: 0,
  mutex: new Mutex(),
}

export class OpenRouterEmbedder {
  private readonly embeddingsClient: OpenAI
  private readonly defaultModelId: string
  private readonly defaultDimensions: number
  private readonly apiKey: string
  private readonly maxItemTokens: number

  constructor(apiKey: string, modelId?: string, defaultDimensions?: number, maxItemTokens?: number) {
    if (!apiKey) {
      throw new Error("API key is required for OpenRouter embedder")
    }
    this.apiKey = apiKey
    // Overridable for tests/self-hosted endpoints; defaults to OpenRouter.
    const baseUrl = process.env.PI_EMBEDDING_BASE_URL ?? "https://openrouter.ai/api/v1"
    this.embeddingsClient = new OpenAI({
      baseURL: baseUrl,
      apiKey,
    })
    this.defaultModelId = modelId || "perplexity/pplx-embed-v1-0.6b"
    this.defaultDimensions = defaultDimensions || 1024
    this.maxItemTokens = maxItemTokens || MAX_ITEM_TOKENS
  }

  async createEmbeddings(texts: string[], options: EmbeddingRequestOptions = {}): Promise<EmbeddingResponse> {
    const modelToUse = options.model || this.defaultModelId
    const inputType = options.inputType ?? "search_document"
    const dimensions = options.dimensions ?? this.defaultDimensions

    const allEmbeddings: number[][] = []
    const usage = { promptTokens: 0, totalTokens: 0 }
    const remainingTexts = [...texts]

    while (remainingTexts.length > 0) {
      const currentBatch: string[] = []
      let currentBatchTokens = 0
      const processedIndices: number[] = []

      for (let i = 0; i < remainingTexts.length; i++) {
        const text = remainingTexts[i]
        if (text === undefined) continue
        const itemTokens = Math.ceil(text.length / 4)

        if (itemTokens > this.maxItemTokens) {
          // Never drop a text silently: the caller maps embeddings to texts by
          // index, so skipping here would shift every subsequent embedding
          // onto the wrong block. Fail loudly instead.
          throw new Error(
            `Text at index ${i} exceeds the embedding token limit (${itemTokens} > ${this.maxItemTokens} tokens)`,
          )
        }

        if (currentBatchTokens + itemTokens <= MAX_BATCH_TOKENS) {
          currentBatch.push(text)
          currentBatchTokens += itemTokens
          processedIndices.push(i)
        } else {
          break
        }
      }

      for (let i = processedIndices.length - 1; i >= 0; i--) {
        const idx = processedIndices[i]
        if (idx === undefined) continue
        remainingTexts.splice(idx, 1)
      }

      if (currentBatch.length > 0) {
        const batchResult = await this.embedBatchWithRetries(currentBatch, modelToUse, inputType, dimensions)
        allEmbeddings.push(...batchResult.embeddings)
        usage.promptTokens += batchResult.usage.promptTokens
        usage.totalTokens += batchResult.usage.totalTokens
      }
    }

    return { embeddings: allEmbeddings, usage }
  }

  private async embedBatchWithRetries(
    batchTexts: string[],
    model: string,
    inputType: EmbeddingInputType,
    dimensions: number,
  ): Promise<{ embeddings: number[][]; usage: { promptTokens: number; totalTokens: number } }> {
    for (let attempts = 0; attempts < MAX_BATCH_RETRIES; attempts++) {
      await this.waitForGlobalRateLimit()

      try {
        const requestParams: Record<string, unknown> = {
          input: batchTexts,
          model,
          encoding_format: "float",
          input_type: inputType,
          dimensions,
        }

        const response = (await this.embeddingsClient.embeddings.create(
          requestParams as never,
          { timeout: EMBEDDING_REQUEST_TIMEOUT_MS },
        )) as OpenRouterEmbeddingResponse

        const err = response.error
        const msg = typeof err === "string" ? err : err?.message
        const code = typeof err === "object" && err ? err.code : undefined
        if (!response.data || response.data.length === 0) {
          const invalid = new Error(msg ?? "Invalid response from OpenRouter embedding endpoint") as HttpError
          invalid.status = typeof code === "number" ? code : 422
          throw invalid
        }

        // OpenRouter may return base64-encoded embeddings despite the float request.
        const processedEmbeddings = response.data.map((item) => {
          if (typeof item.embedding === "string") {
            const buffer = Buffer.from(item.embedding, "base64")
            const float32Array = new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4)
            return { ...item, embedding: Array.from(float32Array) }
          }
          return item
        })

        const embeddings = processedEmbeddings.map((item) => item.embedding as number[])
        return {
          embeddings,
          usage: {
            promptTokens: response.usage?.prompt_tokens || 0,
            totalTokens: response.usage?.total_tokens || 0,
          },
        }
      } catch (error) {
        const httpError = error as HttpError
        if (httpError?.status === 429 && attempts < MAX_BATCH_RETRIES - 1) {
          await this.updateGlobalRateLimitState(httpError)
          const baseDelay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts)
          const globalDelay = await this.getGlobalRateLimitDelay()
          const delayMs = Math.max(baseDelay, globalDelay)
          log.warn(`rate limit hit, retrying in ${delayMs}ms (attempt ${attempts + 1}/${MAX_BATCH_RETRIES})`)
          await new Promise((resolve) => setTimeout(resolve, delayMs))
          continue
        }

        if (httpError?.status && httpError.status >= 500 && attempts < MAX_BATCH_RETRIES - 1) {
          const baseDelay = INITIAL_RETRY_DELAY_MS * Math.pow(2, attempts)
          log.warn(`5xx from OpenRouter (${httpError.status}), retrying in ${baseDelay}ms (attempt ${attempts + 1}/${MAX_BATCH_RETRIES})`)
          await new Promise((resolve) => setTimeout(resolve, baseDelay))
          continue
        }

        const detail = error instanceof Error ? error.message : String(error)
        const message = `Embedding request failed after ${MAX_BATCH_RETRIES} attempt(s): ${detail}`
        log.error(message)
        throw new Error(message)
      }
    }

    throw new Error(`Embedding failed after ${MAX_BATCH_RETRIES} attempts`)
  }

  async validateConfiguration(): Promise<{ valid: boolean; error?: string }> {
    try {
      const response = (await this.embeddingsClient.embeddings.create({
        input: ["test"],
        model: this.defaultModelId,
        encoding_format: "float",
        input_type: "search_document",
        dimensions: this.defaultDimensions,
      } as never, {
        timeout: 15_000,
        maxRetries: 2,
      })) as OpenRouterEmbeddingResponse

      if (!response?.data || response.data.length === 0) {
        const err = response?.error
        const msg = typeof err === "string" ? err : err?.message
        return { valid: false, error: `Invalid response from OpenRouter embedding endpoint${msg ? `: ${msg}` : ""}` }
      }
      return { valid: true }
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  private async waitForGlobalRateLimit(): Promise<void> {
    const release = await globalRateLimitState.mutex.acquire()
    try {
      const state = globalRateLimitState
      if (state.isRateLimited && state.rateLimitResetTime > Date.now()) {
        const waitTime = state.rateLimitResetTime - Date.now()
        release()
        await new Promise((resolve) => setTimeout(resolve, waitTime))
        return
      }
      if (state.isRateLimited && state.rateLimitResetTime <= Date.now()) {
        state.isRateLimited = false
        state.consecutiveRateLimitErrors = 0
      }
    } finally {
      release()
    }
  }

  private async updateGlobalRateLimitState(error: HttpError): Promise<void> {
    const release = await globalRateLimitState.mutex.acquire()
    try {
      const state = globalRateLimitState
      const now = Date.now()

      if (now - state.lastRateLimitError < 60000) {
        state.consecutiveRateLimitErrors++
      } else {
        state.consecutiveRateLimitErrors = 1
      }
      state.lastRateLimitError = now

      const baseDelay = 5000
      const maxDelay = 300000
      const exponentialDelay = Math.min(baseDelay * Math.pow(2, state.consecutiveRateLimitErrors - 1), maxDelay)

      state.isRateLimited = true
      state.rateLimitResetTime = now + exponentialDelay
    } finally {
      release()
    }
  }

  private async getGlobalRateLimitDelay(): Promise<number> {
    const release = await globalRateLimitState.mutex.acquire()
    try {
      const state = globalRateLimitState
      if (state.isRateLimited && state.rateLimitResetTime > Date.now()) {
        return state.rateLimitResetTime - Date.now()
      }
      return 0
    } finally {
      release()
    }
  }
}
