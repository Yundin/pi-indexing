// codebase-indexing spec: limited-parallel embedding batches in a full scan.
// At concurrency > 1 the HTTP embedding requests overlap in time (while
// LanceDB writes stay serialized) and the resulting index is complete; at
// concurrency = 1 the behavior matches the old strictly-sequential pipeline.
import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkerHarness } from "../helpers/worker-harness.ts"
import { createProject, makeInit } from "../helpers/fixtures.ts"
import { startMockOpenRouter, type MockOpenRouter } from "../helpers/mock-openrouter.ts"

/** 12 files x 6 functions = 72 blocks -> exactly 8 embed batches at batchSize 10. */
function manyFunctions(): Record<string, string> {
  const files: Record<string, string> = {}
  for (let f = 0; f < 12; f++) {
    let body = ""
    for (let i = 0; i < 6; i++) {
      const n = f * 6 + i
      body += `export function parFn${n}(a: number, b: number): number {\n  const acc = a + b * ${n};\n  return acc - ${i};\n}\n\n`
    }
    files[`src/file${f}.ts`] = body
  }
  return files
}

async function runScan(
  concurrency: number,
  mockOptions: Parameters<typeof startMockOpenRouter>[0],
  fn: (ctx: { mock: MockOpenRouter; project: ReturnType<typeof createProject> extends Promise<infer T> ? T : never; worker: WorkerHarness }) => Promise<void>,
) {
  const prevConc = process.env.PI_INDEXING_EMBEDDING_CONCURRENCY
  const prevUrl = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_INDEXING_EMBEDDING_CONCURRENCY = String(concurrency)
  // env must be set BEFORE spawning the worker: worker threads snapshot env.
  const mock = await startMockOpenRouter(mockOptions)
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  const project = await createProject(manyFunctions())
  const worker = WorkerHarness.spawn()
  try {
    await fn({ mock, project, worker })
  } finally {
    await worker.terminate().catch(() => {})
    await project.cleanup()
    await mock.close()
    if (prevConc === undefined) delete process.env.PI_INDEXING_EMBEDDING_CONCURRENCY
    else process.env.PI_INDEXING_EMBEDDING_CONCURRENCY = prevConc
    if (prevUrl === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prevUrl
  }
}

test("concurrent batches overlap in time and the index is complete (concurrency=3)", async () => {
  let documentRequests = 0
  await runScan(
    3,
    {
      // Per-request latency makes concurrent in-flight requests observable;
      // overlap is measured with real timestamps on the mock server.
      delayMs: 30,
      onRequest: (body) => {
        if (body.input_type === "search_document" && Array.isArray(body.input) && body.input.length > 1) documentRequests++
      },
    },
    async ({ mock, project, worker }) => {
      await worker.init(project.root, makeInit(project.root, "test-key", { embeddingBatchSize: 10 }))
      assert.ok(await worker.waitForState("Complete", 60_000), `scan completed: ${worker.statusSequence().join(" -> ")}`)

      // 72 blocks / batchSize 10 -> exactly 8 embed requests (validation and
      // the search query are 1-item requests, excluded by the filter).
      assert.equal(documentRequests, 8, `all 8 batches attempted, got ${documentRequests}`)

      // HTTP embedding requests overlapped in time: with 3 workers and a 30ms
      // per-request latency, several batches are in flight simultaneously.
      assert.ok(
        mock.maxConcurrentDocumentRequests() > 1,
        `expected overlapping embed requests, peak concurrency ${mock.maxConcurrentDocumentRequests()}`,
      )

      // Index is complete: blocks from the first, middle and last files are all searchable.
      const search = async (query: string, predicate: (f: string) => boolean) => {
        const results = await worker.search(project.root, query)
        return results.some((r) => predicate(r.payload.filePath))
      }
      assert.ok(await search("parFn0", (f) => f.endsWith("file0.ts")), "first file indexed")
      assert.ok(await search("parFn30", (f) => f.endsWith("file5.ts")), "middle file indexed")
      assert.ok(await search("parFn71", (f) => f.endsWith("file11.ts")), "last file indexed")
    },
  )
})

test("concurrency=1 reproduces the old strictly sequential pipeline", async () => {
  const docInputs: string[][] = []
  await runScan(
    1,
    {
      delayMs: 10,
      onRequest: (body) => {
        if (body.input_type === "search_document" && Array.isArray(body.input) && body.input.length > 1) {
          docInputs.push(body.input as string[])
        }
      },
    },
    async ({ mock, project, worker }) => {
      await worker.init(project.root, makeInit(project.root, "test-key", { embeddingBatchSize: 10 }))
      assert.ok(await worker.waitForState("Complete", 60_000), `scan completed: ${worker.statusSequence().join(" -> ")}`)

      // Strictly sequential: no two embedding requests were ever in flight
      // together (the 1-item validation/query calls don't count).
      assert.equal(mock.maxConcurrentDocumentRequests(), 1, "requests are strictly sequential at concurrency=1")

      // Same request count as the sequential pipeline: 8 batches (72 blocks @ 10).
      assert.equal(docInputs.length, 8, `8 batch requests, got ${docInputs.length}`)

      // Every block appears exactly once across the batches — nothing lost or
      // duplicated by the parallel-queue rewrite.
      const markers = docInputs.flatMap((texts) => texts.map((t) => Number(/parFn(\d+)/.exec(t)?.[1])))
      assert.ok(markers.every(Number.isFinite), "every batch text carries a parFn{n} marker")
      assert.equal(markers.length, 72, `72 blocks total, got ${markers.length}`)
      assert.equal(new Set(markers).size, 72, "no block embedded twice")

      // And the index is complete.
      const results = await worker.search(project.root, "parFn71")
      assert.ok(results.some((r) => r.payload.filePath.endsWith("file11.ts")), "index complete at concurrency=1")
    },
  )
})
