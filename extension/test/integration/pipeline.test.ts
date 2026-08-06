// codebase-indexing + semantic-search specs: the full worker pipeline against
// a mock embedder — scan, index, search, incremental updates, persistence,
// filtering, statuses, error handling.
import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { WorkerHarness } from "../helpers/worker-harness.ts"
import { createProject, makeInit, SAMPLE_FILES, type TempProject } from "../helpers/fixtures.ts"
import { startMockOpenRouter, type MockOpenRouter } from "../helpers/mock-openrouter.ts"

type Ctx = { mock: MockOpenRouter; project: TempProject; worker: WorkerHarness }
const ctxs: Ctx[] = []

async function withPipeline(
  files: Record<string, string> = SAMPLE_FILES,
  fn: (ctx: Ctx) => Promise<void>,
  initOverrides: Record<string, unknown> = {},
) {
  const mock = await startMockOpenRouter()
  const prev = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  // env must be set BEFORE spawning the worker: worker threads snapshot env.
  const project = await createProject(files)
  const worker = WorkerHarness.spawn()
  const ctx = { mock, project, worker }
  ctxs.push(ctx)
  try {
    await fn(ctx)
  } finally {
    if (prev === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prev
    await worker.terminate().catch(() => {})
    await project.cleanup()
    await mock.close()
  }
}

async function initAndComplete(ctx: Ctx, overrides: Record<string, unknown> = {}) {
  const status = await ctx.worker.init(ctx.project.root, makeInit(ctx.project.root, "test-key", overrides))
  await ctx.worker.waitForState("Complete")
  return status
}

async function searchFinds(ctx: Ctx, query: string, predicate: (filePath: string) => boolean) {
  const results = await ctx.worker.search(ctx.project.root, query)
  return results.some((r) => predicate(r.payload.filePath))
}

/** Polls search until the predicate matches (or timeout) — robust against
 * watcher debounce and incremental processing timing. */
async function waitForSearch(
  ctx: Ctx,
  query: string,
  predicate: (filePath: string) => boolean,
  timeoutMs = 20_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await searchFinds(ctx, query, predicate)) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return searchFinds(ctx, query, predicate)
}

/** Polls search until the predicate no longer matches (stale content gone). */
async function waitForGone(
  ctx: Ctx,
  query: string,
  predicate: (filePath: string) => boolean,
  timeoutMs = 20_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await searchFinds(ctx, query, predicate))) return true
    await new Promise((r) => setTimeout(r, 400))
  }
  return !(await searchFinds(ctx, query, predicate))
}

/** Like waitForSearch/waitForGone, but for workers with the fake clock
 * installed: advances worker time (past the watcher debounce / chokidar
 * stability window) instead of real-polling for every 400ms. */
async function waitForSearchWithClock(
  ctx: Ctx,
  query: string,
  predicate: (filePath: string) => boolean,
  timeoutMs = 15_000,
): Promise<boolean> {
  return ctx.worker.tickUntil(async () => searchFinds(ctx, query, predicate), timeoutMs, 200)
}

async function waitForGoneWithClock(
  ctx: Ctx,
  query: string,
  predicate: (filePath: string) => boolean,
  timeoutMs = 15_000,
): Promise<boolean> {
  return ctx.worker.tickUntil(async () => !(await searchFinds(ctx, query, predicate)), timeoutMs, 200)
}

test("fresh scan indexes supported files and search finds them by meaning", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    assert.ok(await searchFinds(ctx, "multiply Calculator", (f) => f.endsWith("math.ts")))
    assert.ok(await searchFinds(ctx, "unique id prefix generator", (f) => f.endsWith("utils.ts")))
    assert.ok(await searchFinds(ctx, "sample project indexing tests", (f) => f.endsWith("README.md")))
  })
})

test("unsupported extensions (txt) are not indexed", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    const found = await searchFinds(ctx, "plain text file", (f) => f.endsWith("notes.txt"))
    assert.equal(found, false)
  })
})

test("gitignored, binary and oversized files are excluded", async () => {
  const files: Record<string, string> = {
    "src/ok.ts": "export function visibleMarker(): string {\n  return 'visible-value';\n}\n",
    ".gitignore": "secrets/\n",
    "secrets/hidden.ts": "export function HIDDEN_SECRET_KEY(): string { return 'topsecret-value'; }\n",
    "bin/blob.ts": "export const blob = '\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000\u0000binary'\n",
  }
  await withPipeline(files, async (ctx) => {
    // oversized file (>1MB)
    await ctx.project.write("src/huge.ts", `export const huge = "${"h".repeat(1_100_000)}"\n`)
    await initAndComplete(ctx)
    assert.ok(await searchFinds(ctx, "visibleMarker visible", (f) => f.endsWith("ok.ts")))
    assert.equal(await searchFinds(ctx, "HIDDEN_SECRET_KEY topsecret", (f) => f.includes("secrets")), false)
    assert.equal(await searchFinds(ctx, "binary blob", (f) => f.endsWith("blob.ts")), false)
    assert.equal(await searchFinds(ctx, "huge string", (f) => f.endsWith("huge.ts")), false)
  })
})

test("scanner never descends into ignored directories (node_modules, gitignored)", async () => {
  const files = {
    "src/ok.ts": "export function visibleMarker(): string { return 'visible-value'; }\n",
    "node_modules/pkg/index.ts": "export function NODE_MODULES_ONLY(): number { return 42; }\n",
    ".gitignore": "generated/\n",
    "generated/gen.ts": "export function GENERATED_ONLY(): number { return 1; }\n",
  }
  await withPipeline(files, async (ctx) => {
    await initAndComplete(ctx)
    assert.ok(await searchFinds(ctx, "visibleMarker", (f) => f.endsWith("ok.ts")))
    // built-in rule (node_modules) and .gitignore dir are pruned during the walk
    assert.equal(await searchFinds(ctx, "NODE_MODULES_ONLY", (f) => f.includes("node_modules")), false)
    assert.equal(await searchFinds(ctx, "GENERATED_ONLY", (f) => f.includes("generated")), false)
  })
})

test("index persists across re-init (LanceDB reuse, cache-skip)", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    await ctx.worker.dispose(ctx.project.root)
    ctx.worker.clearStatuses()
    await initAndComplete(ctx)
    // second run: data came from disk, no re-embedding needed
    assert.ok(await searchFinds(ctx, "multiply Calculator", (f) => f.endsWith("math.ts")))
  })
})

test("cached re-init does not flash In Progress (deferred progress)", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    await ctx.worker.dispose(ctx.project.root)
    ctx.worker.clearStatuses()
    await initAndComplete(ctx)
    const seq = ctx.worker.statusSequence()
    assert.ok(!seq.some((s) => s.startsWith("In Progress")), `no In Progress flash, got: ${seq.join(", ")}`)
    assert.ok(seq.some((s) => s.startsWith("Complete")), `reached Complete, got: ${seq.join(", ")}`)
    // a cache-hit reinit must not emit phase messages either
    const messages = ctx.worker.statuses.map((s) => s.message)
    assert.ok(
      !messages.some((m) => /Parsing files…/.test(m) || /Embedding blocks…/.test(m)),
      `no phase messages on cache hit, got: ${messages.join(" | ")}`,
    )
  })
})

test("fresh scan shows progress from the first processed file", async () => {
  const many: Record<string, string> = {}
  for (let i = 0; i < 12; i++) many[`src/f${i}.ts`] = `export function fn${i}(): number { return ${i}; }\n`.repeat(3)
  await withPipeline(many, async (ctx) => {
    await initAndComplete(ctx)
    const seq = ctx.worker.statusSequence()
    assert.ok(seq.some((s) => s.startsWith("In Progress")), `fresh scan shows progress, got: ${seq.join(", ")}`)
    assert.ok(seq.some((s) => s.startsWith("Complete")))
  })
})

test("fresh scan reports Parsing then Embedding phases; 100% only at completion", async () => {
  // 12 files x 8 blocks each = 96 blocks -> several embed batches (>60)
  const many: Record<string, string> = {}
  for (let i = 0; i < 12; i++) {
    const methods = [0, 1, 2, 3, 4]
      .map(
        (m) =>
          `  compute${m}(x: number, y: number): number {\n    const sum = x + y;\n    const prod = x * y + ${m};\n    const ratio = prod / sum;\n    return sum + prod + ratio;\n  }`,
      )
      .join("\n")
    many[`src/f${i}.ts`] =
      `export class Machine${i} {\n${methods}\n}\n\nexport class Helper${i} {\n  run(input: string): string {\n    return input.trim().toLowerCase();\n  }\n}\n`
  }
  await withPipeline(many, async (ctx) => {
    await initAndComplete(ctx)
    const statuses = ctx.worker.statuses
    const messages = statuses.map((s) => s.message)

    // parse phase observed first, in files, on its own 0-100% scale
    const firstParse = statuses.findIndex(
      (s) => s.state === "In Progress" && s.currentItemUnit === "files" && /Parsing files…/.test(s.message),
    )
    assert.ok(firstParse >= 0, `parse phase shown, got: ${messages.join(" | ")}`)
    const parseStatuses = statuses.filter((s) => s.state === "In Progress" && s.currentItemUnit === "files")
    for (const s of parseStatuses) {
      assert.ok(s.percent >= 0 && s.percent <= 100, `parse percent in [0,100], got ${s.percent}%`)
      assert.equal(s.phase, "parse", `parse statuses tagged with phase: ${messages.join(" | ")}`)
    }
    // the parse phase completes at 100% (all files parsed) before embedding starts
    assert.equal(parseStatuses[parseStatuses.length - 1].percent, 100, `parse ends at 100%: ${messages.join(" | ")}`)

    // embed phase observed after the parse phase, in blocks, restarting at 0%
    const firstEmbed = statuses.findIndex(
      (s) => s.state === "In Progress" && s.currentItemUnit === "blocks" && /Embedding blocks…/.test(s.message),
    )
    assert.ok(firstEmbed >= 0, `embed phase shown, got: ${messages.join(" | ")}`)
    assert.ok(firstEmbed > firstParse, `parse precedes embed (${firstParse} < ${firstEmbed})`)
    const embedStatuses = statuses.filter((s) => s.state === "In Progress" && s.currentItemUnit === "blocks")
    for (const s of embedStatuses) {
      assert.ok(s.percent >= 0 && s.percent <= 100, `embed percent in [0,100], got ${s.percent}%`)
      assert.equal(s.phase, "embed", `embed statuses tagged with phase: ${messages.join(" | ")}`)
    }
    assert.equal(embedStatuses[0].percent, 0, `embed restarts at 0% after parse: ${messages.join(" | ")}`)

    // percent never decreases within a phase (reset between phases is expected)
    const assertMonotonic = (segment: number[], label: string) => {
      for (let i = 1; i < segment.length; i++) {
        assert.ok(segment[i] >= segment[i - 1], `${label} monotonic, got: ${segment.join(", ")}`)
      }
    }
    assertMonotonic(parseStatuses.map((s) => s.percent), "parse")
    assertMonotonic(embedStatuses.map((s) => s.percent), "embed")

    // final status is Complete at 100% (all blocks written, scan finished)
    const last = statuses[statuses.length - 1]
    assert.equal(last.state, "Complete")
    assert.equal(last.percent, 100)
    assert.equal(embedStatuses[embedStatuses.length - 1].percent, 100, `embed ends at 100%: ${messages.join(" | ")}`)
  })
})

test("incremental add/change/unlink update the index", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    // Time machine: watcher debounce + chokidar stability become fake — tick
    // past them instead of real-polling.
    await ctx.worker.installClock()

    // add
    await ctx.project.write("src/new.ts", "export function brandNewFeature(): string { return 'fresh-value'; }\n")
    assert.ok(await waitForSearchWithClock(ctx, "brandNewFeature fresh", (f) => f.endsWith("new.ts")))

    // change
    await ctx.project.write("src/utils.ts", "export function turboBoost(level: number): number { return level * 100; }\n")
    assert.ok(await waitForSearchWithClock(ctx, "turboBoost level", (f) => f.endsWith("utils.ts")))
    assert.ok(await waitForGoneWithClock(ctx, "unique id prefix generator", (f) => f.endsWith("utils.ts")))

    // unlink
    await ctx.project.remove("src/math.ts")
    assert.ok(await waitForGoneWithClock(ctx, "multiply Calculator", (f) => f.endsWith("math.ts")))
  })
})

test("incremental updates report progress", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    await ctx.worker.installClock()
    ctx.worker.clearStatuses()
    await ctx.project.write("src/inc1.ts", "export function alphaOne(): number { return 1; }\n")
    await ctx.project.write("src/inc2.ts", "export function alphaTwo(): number { return 2; }\n")
    assert.ok(
      await ctx.worker.tickUntil(() => ctx.worker.statusSequence().some((s) => s.startsWith("Complete")), 15_000, 300),
      "incremental batch completed",
    )
    const seq = ctx.worker.statusSequence()
    assert.ok(seq.some((s) => s.startsWith("In Progress")), `incremental progress shown, got: ${seq.join(", ")}`)
  })
})

test("files created mid-scan are indexed afterwards (gated incremental)", async () => {
  const many: Record<string, string> = {}
  for (let i = 0; i < 30; i++) many[`src/f${i}.ts`] = `export function midScanFn${i}(x: number): number { return x + ${i}; }\n`.repeat(4)
  await withPipeline(many, async (ctx) => {
    await ctx.worker.init(ctx.project.root, makeInit(ctx.project.root, "test-key"))
    // wait until the scan is demonstrably in flight (first progress event),
    // then create the file mid-scan — deterministic, no arbitrary sleep
    assert.ok(await ctx.worker.waitForState("In Progress", 30_000), "scan started")
    await ctx.project.write("src/midscan.ts", "export function midScanTurbine(): string { return 'spin-value'; }\n")
    await ctx.worker.waitForState("Complete", 60_000)
    // the pending incremental update is applied right after the scan's Complete
    assert.ok(await waitForSearch(ctx, "midScanTurbine spin", (f) => f.endsWith("midscan.ts"), 30_000))
    assert.ok(!ctx.worker.errors.some((e) => e.includes("lance error")), `no lance errors: ${ctx.worker.errors}`)
  })
})

test("search is limited to the requested subdirectory", async () => {
  await withPipeline(
    {
      ...SAMPLE_FILES,
      "lib/helper.ts": "export function libHelper(): number {\n  return 7;\n}\n\nexport function libHelperExtra(): number {\n  return 77;\n}\n",
      "lib/util.ts": "export function libUtil(): number {\n  return 8;\n}\n\nexport function libUtilExtra(): number {\n  return 88;\n}\n",
    },
    async (ctx) => {
      await initAndComplete(ctx)
      const results = await ctx.worker.search(ctx.project.root, "lib helper utility", "lib")
      assert.ok(results.length > 0)
      assert.ok(results.every((r) => r.payload.filePath.startsWith("lib")), `all under lib: ${results.map((r) => r.payload.filePath)}`)
    },
  )
})

test("search returns no results for unrelated queries", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    await initAndComplete(ctx)
    const results = await ctx.worker.search(ctx.project.root, "zxvqwpmldkfjghbnrt")
    assert.equal(results.length, 0)
  })
})

test("missing API key -> Error status, no indexing", async () => {
  await withPipeline(SAMPLE_FILES, async (ctx) => {
    const status = await ctx.worker.init(ctx.project.root, makeInit(ctx.project.root, undefined))
    assert.equal(status.state, "Error")
    assert.match(status.message, /API key/)
    // no index written
    const results = await ctx.worker.search(ctx.project.root, "multiply")
    assert.equal(results.length, 0)
  })
})

test("embedding failure surfaces as Error status", async () => {
  // stop the mock before init → validation fails → Error state (async)
  const mock = await startMockOpenRouter()
  const prev = process.env.PI_EMBEDDING_BASE_URL
  process.env.PI_EMBEDDING_BASE_URL = mock.url
  await mock.close() // no server behind the URL now
  const project = await createProject(SAMPLE_FILES)
  const worker = WorkerHarness.spawn()
  try {
    // Validation is non-blocking: init no longer waits for the OpenRouter
    // round trip, so the Error status is reported asynchronously instead of
    // being returned by init itself. The openai client retries the connection
    // failure twice with real 500ms/1000ms backoff; the fake clock + parallel
    // ticking collapses that.
    const status = await worker.initWithClock(project.root, makeInit(project.root, "test-key"))
    assert.notEqual(status.state, "Error")
    const ok = await worker.tickUntil(() => worker.statuses.some((s) => s.state === "Error"), 20_000, 500)
    assert.equal(ok, true, `expected Error status; got ${JSON.stringify(worker.statusSequence())}`)
  } finally {
    if (prev === undefined) delete process.env.PI_EMBEDDING_BASE_URL
    else process.env.PI_EMBEDDING_BASE_URL = prev
    await worker.terminate().catch(() => {})
    await project.cleanup()
  }
})
