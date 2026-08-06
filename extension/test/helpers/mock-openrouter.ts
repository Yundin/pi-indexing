// Mock OpenAI-compatible embedding server for offline tests.
// Produces deterministic pseudo-embeddings: vectors are built from character
// n-gram hashes, so texts sharing substrings get similar vectors — enough to
// exercise the real batching / retry / search pipelines deterministically.
import { createServer, type Server } from "node:http"
import { createHash } from "node:crypto"

export type EmbeddingHandler = (input: string[]) => number[][]

const DIM = 1024

/** Deterministic embedding: word tokens + character 2-grams, L2-normalized. */
export function hashEmbedding(text: string, dim = DIM): number[] {
  const vec = new Array<number>(dim).fill(0)
  const norm = text.toLowerCase()

  const addHash = (s: string, weight = 1) => {
    const h = createHash("sha256").update(s).digest()
    vec[h.readUInt32BE(0) % dim] += weight
  }

  // word tokens — strong identifier-level signal
  for (const token of norm.match(/[a-z0-9_]+/g) ?? []) {
    if (token.length >= 3) addHash(`w:${token}`, 2)
  }
  // character 2-grams — substring signal
  for (let i = 0; i < norm.length - 1; i++) {
    const gram = norm.slice(i, i + 2)
    if (/[a-z0-9]/.test(gram)) addHash(gram)
  }

  let len = 0
  for (const v of vec) len += v * v
  len = Math.sqrt(len) || 1
  for (let i = 0; i < dim; i++) vec[i] /= len
  return vec
}

export type MockOpenRouterOptions = {
  /** Respond with base64-encoded float32 embeddings instead of float arrays. */
  base64?: boolean
  /** Number of consecutive 429 responses before succeeding (rate-limit retry test). */
  rateLimitAttempts?: number
  /** Number of consecutive 500 responses before succeeding. */
  serverErrorAttempts?: number
  /** Persistent failure: every request at index >= failFromRequest (1-based)
   * returns failStatus instead of embeddings — lets validation succeed while
   * every subsequent embedding call fails deterministically. */
  failFromRequest?: number
  /** Optional inclusive end of the failure window (default: unbounded). */
  failToRequest?: number
  /** HTTP status returned once failFromRequest is reached (default 401). */
  failStatus?: number
  /** Fail every request whose input contains this substring (default 401).
   * Content-based, so the failing batch is deterministic even when requests
   * are processed concurrently. */
  failTextSubstring?: string
  /** Artificial per-request latency (ms) so concurrent in-flight requests are observable. */
  delayMs?: number
  /** Custom embedding function (defaults to hashEmbedding). */
  embed?: EmbeddingHandler
  /** Hook to inspect incoming requests. */
  onRequest?: (body: { model?: string; input?: unknown; encoding_format?: string; input_type?: string; dimensions?: number }, count: number) => void
}

export type RequestTiming = { count: number; startedAt: number; finishedAt: number }

export type MockOpenRouter = {
  server: Server
  url: string
  port: number
  requestCount: () => number
  /** Peak number of embedding-batch requests (input array with >1 item —
   * excludes the 1-item validation/query calls) processed concurrently. */
  maxConcurrentDocumentRequests: () => number
  /** Timestamps (ms epoch) of when each request started/finished being processed. */
  requestTimings: () => RequestTiming[]
  close(): Promise<void>
}

export async function startMockOpenRouter(options: MockOpenRouterOptions = {}): Promise<MockOpenRouter> {
  let requestCount = 0
  let activeDocumentRequests = 0
  let peakDocumentConcurrency = 0
  const timings: RequestTiming[] = []
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      requestCount++
      const startedAt = Date.now()
      const isDocumentRequest = (body: { input?: unknown }): boolean =>
        Array.isArray(body.input) && body.input.length > 1

      const finish = () => {
        timings.push({ count: requestCount, startedAt, finishedAt: Date.now() })
        // Only decrement when the request was counted (bad-JSON requests never
        // reached the concurrency tracking below).
        if (body && isDocumentRequest(body)) {
          activeDocumentRequests--
        }
      }

      res.setHeader("content-type", "application/json")
      let body: { model?: string; input?: unknown; encoding_format?: string; dimensions?: number; input_type?: string }
      try {
        body = JSON.parse(raw)
      } catch {
        res.statusCode = 400
        res.end(JSON.stringify({ error: { message: "bad json" } }))
        finish()
        return
      }

      if (isDocumentRequest(body)) {
        activeDocumentRequests++
        if (activeDocumentRequests > peakDocumentConcurrency) peakDocumentConcurrency = activeDocumentRequests
      }

      options.onRequest?.(body, requestCount)

      const respond = () => {
        try {
          if (options.rateLimitAttempts && requestCount <= options.rateLimitAttempts) {
            res.statusCode = 429
            res.end(JSON.stringify({ error: { message: "rate limited", code: 429 } }))
            return
          }
          if (options.serverErrorAttempts && requestCount <= options.serverErrorAttempts) {
            res.statusCode = 500
            res.end(JSON.stringify({ error: { message: "internal error" } }))
            return
          }
          if (options.failFromRequest && requestCount >= options.failFromRequest && !(options.failToRequest !== undefined && requestCount > options.failToRequest)) {
            const status = options.failStatus ?? 401
            res.statusCode = status
            res.end(JSON.stringify({ error: { message: `forced ${status}` } }))
            return
          }
          if (options.failTextSubstring) {
            const input = Array.isArray(body.input) ? (body.input as string[]) : [body.input as string]
            if (input.some((t) => typeof t === "string" && t.includes(options.failTextSubstring!))) {
              const status = options.failStatus ?? 401
              res.statusCode = status
              res.end(JSON.stringify({ error: { message: `forced ${status}` } }))
              return
            }
          }

          const input = Array.isArray(body.input) ? (body.input as string[]) : [body.input as string]
          // Echo the requested MRL dimension when the request carries one, so the
          // mock matches the real API (vectors of the requested size).
          const requestedDim =
            typeof body.dimensions === "number" && body.dimensions >= 32 && body.dimensions <= 4096 ? body.dimensions : DIM
          const embed = options.embed ?? hashEmbedding
          const data = input.map((text) => {
            const vec = options.embed ? embed(text) : hashEmbedding(text, requestedDim)
            if (options.base64) {
              const buf = Buffer.from(new Float32Array(vec).buffer)
              return { embedding: buf.toString("base64") }
            }
            return { embedding: vec }
          })
          res.statusCode = 200
          res.end(
            JSON.stringify({
              data,
              usage: { prompt_tokens: input.reduce((a, t) => a + Math.ceil(t.length / 4), 0), total_tokens: 0 },
            }),
          )
        } finally {
          finish()
        }
      }

      if (options.delayMs && options.delayMs > 0) {
        setTimeout(respond, options.delayMs)
      } else {
        respond()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("no port")
  const port = address.port

  return {
    server,
    url: `http://127.0.0.1:${port}/api/v1`,
    port,
    requestCount: () => requestCount,
    maxConcurrentDocumentRequests: () => peakDocumentConcurrency,
    requestTimings: () => timings,
    close: () =>
      new Promise<void>((resolve) => {
        // Close idle keep-alive sockets first — otherwise undici pools keep
        // them open and server.close() waits (or hangs under fake timers).
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}
