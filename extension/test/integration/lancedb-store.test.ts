// LanceDBVectorStore: metadata-table compaction. The metadata table records
// the embedding profile + completion flag on every scan/batch and accumulates
// a version per write; optimizeTable() must compact it too, not just the
// vector table, or its version log grows unboundedly (observed: 1700+
// versions / 17MB for a 14MB vector store).
import { test } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import { readdir } from "node:fs/promises"
import pkg from "@lancedb/lancedb"
import { LanceDBVectorStore } from "../../worker/lancedb-store.ts"
import { createProject } from "../helpers/fixtures.ts"

const { connect } = pkg as unknown as { connect: (uri: string) => Promise<{ openTable(name: string): Promise<{ delete(filter: string): Promise<unknown>; add(rows: Array<{ key: string; value: string }>): Promise<unknown> }>; close(): Promise<unknown> }> }

/** Path of the sole LanceDB dataset dir created under dbDirectory. */
async function datasetDir(dbDirectory: string): Promise<string> {
  const entries = await readdir(dbDirectory)
  assert.equal(entries.length, 1, `expected a single dataset dir, got ${entries.join(", ")}`)
  return path.join(dbDirectory, entries[0]!)
}

async function countMetadataVersions(dbDirectory: string): Promise<number> {
  const dir = await datasetDir(dbDirectory)
  const entries = await readdir(path.join(dir, "metadata.lance", "_versions")).catch(() => [])
  return entries.filter((name) => name.endsWith(".manifest")).length
}

test("optimizeTable compacts the metadata table and keeps search working", async () => {
  const project = await createProject()
  try {
    const dbDirectory = path.join(project.indexPath(), "lancedb")
    const store = new LanceDBVectorStore(project.root, 8, dbDirectory)
    await store.initialize()

    // Each mark* rewrites the embedding profile + completion flag. With the
    // profile written as one batched delete+add, each call still creates a
    // couple of versions — enough to accumulate across the loop.
    for (let i = 0; i < 5; i++) {
      await store.markIndexingIncomplete()
      await store.markIndexingComplete()
    }
    const before = await countMetadataVersions(dbDirectory)
    assert.ok(before > 5, `metadata versions should accumulate, got ${before}`)

    // Fresh versions are younger than the default 60s cleanup margin, so the
    // test passes an explicit window that prunes everything but the latest.
    await store.optimizeTable(new Date())
    const after = await countMetadataVersions(dbDirectory)
    assert.ok(after < before, `metadata versions should be compacted: ${before} -> ${after}`)
    assert.ok(after <= 3, `expected at most a few versions after compaction, got ${after}`)

    // The dataset is still writable/readable after metadata compaction.
    await store.markIndexingComplete()
    const results = await store.search(new Array(8).fill(0))
    assert.ok(Array.isArray(results))
  } finally {
    await project.cleanup()
  }
})

test("initialize on an existing complete index keeps it (created=false)", async () => {
  const project = await createProject()
  try {
    const dbDirectory = path.join(project.indexPath(), "lancedb")
    const store = new LanceDBVectorStore(project.root, 8, dbDirectory)
    assert.equal(await store.initialize(), true) // fresh tables
    await store.markIndexingComplete()
    await store.close()

    // Metadata-first reorder: an existing, cleanly-completed index must be
    // opened as-is (constant-cost canary), not recreated.
    assert.equal(await store.initialize(), false)
    // and remains usable after the second open
    await store.markIndexingComplete()
    await store.close()
  } finally {
    await project.cleanup()
  }
})

test("initialize recreates the index when the block scheme version mismatches", async () => {
  const project = await createProject()
  try {
    const dbDirectory = path.join(project.indexPath(), "lancedb")
    const store = new LanceDBVectorStore(project.root, 8, dbDirectory)
    assert.equal(await store.initialize(), true) // fresh tables
    await store.close()

    // Simulate an index built by an older chunking scheme: rewrite the
    // stored block_scheme version directly in the metadata table.
    const dir = await datasetDir(dbDirectory)
    const raw = await connect(dir)
    const metadata = await raw.openTable("metadata")
    await metadata.delete("key = 'block_scheme'")
    await metadata.add([{ key: "block_scheme", value: "0-outdated" }])
    await raw.close()

    // Mismatch triggers one-time recreation (json-fallback-chunking: blocks
    // from the old scheme must not silently survive the update).
    const reopened = new LanceDBVectorStore(project.root, 8, dbDirectory)
    assert.equal(await reopened.initialize(), true)
    // The stored version is now current: the next open keeps the index.
    assert.equal(await reopened.initialize(), false)
    await reopened.close()
  } finally {
    await project.cleanup()
  }
})
