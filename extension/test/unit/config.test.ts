// indexing-management spec: config persistence, defaults, atomic writes, auto-gitignore.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createProject } from "../helpers/fixtures.ts"
import { defaultConfig, normalizeConfig, toConfigInput } from "../../shared/config.ts"
import { readConfig, writeConfig, ensureIndexingGitIgnored, configPath, indexingDir } from "../../src/config.ts"

test("defaults match the spec", () => {
  const c = defaultConfig()
  assert.equal(c.enabled, false) // opt-in, never auto-enabled
  assert.equal(c.model, "perplexity/pplx-embed-v1-0.6b")
  assert.equal(c.embeddingDimensions, 1024)
  assert.equal(c.searchMinScore, 0.4)
  assert.equal(c.searchMaxResults, 50)
  assert.equal(c.embeddingBatchSize, 60)
})

test("normalizeConfig coerces and clamps junk input", () => {
  const c = normalizeConfig({ enabled: "yes", model: 42, embeddingDimensions: 1e9, searchMinScore: 99, searchMaxResults: -1, embeddingBatchSize: 1e9 })
  assert.equal(c.enabled, false)
  assert.equal(c.model, "perplexity/pplx-embed-v1-0.6b")
  assert.equal(c.embeddingDimensions, 4096) // clamped to [32,4096]
  assert.equal(c.searchMinScore, 1) // clamped to [0,1]
  assert.equal(c.searchMaxResults, 1) // clamped to [1,500]
  assert.equal(c.embeddingBatchSize, 200) // clamped to [10,200]
  assert.deepEqual(normalizeConfig(undefined), defaultConfig())
  assert.deepEqual(normalizeConfig(null), defaultConfig())
})

test("normalizeConfig clamps embeddingDimensions to the floor", () => {
  const c = normalizeConfig({ embeddingDimensions: 1 })
  assert.equal(c.embeddingDimensions, 32)
})

test("config survives a write→read roundtrip (persisted state)", async () => {
  const p = await createProject()
  try {
    const cfg = { ...defaultConfig(), enabled: true, searchMaxResults: 25 }
    await writeConfig(p.root, cfg)
    const read = await readConfig(p.root)
    assert.deepEqual(read, cfg)
    // file is under .pi/indexing/config.json
    assert.equal(configPath(p.root), path.join(p.root, ".pi", "indexing", "config.json"))
    assert.equal(indexingDir(p.root), path.join(p.root, ".pi", "indexing"))
  } finally {
    await p.cleanup()
  }
})

test("missing config file returns defaults", async () => {
  const p = await createProject()
  try {
    assert.deepEqual(await readConfig(p.root), defaultConfig())
  } finally {
    await p.cleanup()
  }
})

test("toConfigInput strips the enabled flag for the worker", () => {
  const input = toConfigInput({ ...defaultConfig(), enabled: true })
  assert.deepEqual(input, {
    model: "perplexity/pplx-embed-v1-0.6b",
    embeddingDimensions: 1024,
    searchMinScore: 0.4,
    searchMaxResults: 50,
    embeddingBatchSize: 60,
  })
})

test("ensureIndexingGitIgnored creates .gitignore with the rule", async () => {
  const p = await createProject()
  try {
    const changed = await ensureIndexingGitIgnored(p.root)
    assert.equal(changed, true)
    const content = await readFile(path.join(p.root, ".gitignore"), "utf8")
    assert.match(content, /^\.pi\/indexing\/\s*$/m)
  } finally {
    await p.cleanup()
  }
})

test("ensureIndexingGitIgnored is idempotent", async () => {
  const p = await createProject()
  try {
    await ensureIndexingGitIgnored(p.root)
    const changed = await ensureIndexingGitIgnored(p.root)
    assert.equal(changed, false)
    const content = await readFile(path.join(p.root, ".gitignore"), "utf8")
    assert.equal((content.match(/\.pi\/indexing\//g) ?? []).length, 1)
  } finally {
    await p.cleanup()
  }
})

test("ensureIndexingGitIgnored does not touch other lines", async () => {
  const p = await createProject()
  try {
    await writeFile(path.join(p.root, ".gitignore"), "node_modules/\n*.log\n", "utf8")
    await ensureIndexingGitIgnored(p.root)
    const content = await readFile(path.join(p.root, ".gitignore"), "utf8")
    assert.ok(content.startsWith("node_modules/\n*.log\n"))
    assert.match(content, /\.pi\/indexing\//)
  } finally {
    await p.cleanup()
  }
})

test("ensureIndexingGitIgnored skips when rule already present in any form", async () => {
  const p = await createProject()
  try {
    await mkdir(path.join(p.root, ".pi"), { recursive: true })
    await writeFile(path.join(p.root, ".gitignore"), ".pi/indexing/\n", "utf8")
    const changed = await ensureIndexingGitIgnored(p.root)
    assert.equal(changed, false)
  } finally {
    await p.cleanup()
  }
})
