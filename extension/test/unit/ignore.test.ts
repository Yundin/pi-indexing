// codebase-indexing spec: file filtering — FileIgnore defaults + .gitignore/.piignore.
import { test } from "node:test"
import assert from "node:assert/strict"
import { createProject } from "../helpers/fixtures.ts"
import { FileIgnore, loadIgnore } from "../../worker/ignore.ts"

test("FileIgnore excludes dependency/cache dirs and junk files", () => {
  assert.equal(FileIgnore.match("node_modules/pkg/index.js"), true)
  assert.equal(FileIgnore.match("a/b/vendor/lib.c"), true)
  assert.equal(FileIgnore.match(".git/config"), true)
  assert.equal(FileIgnore.match("dist/out.js"), true)
  assert.equal(FileIgnore.match("build/thing.o"), true)
  assert.equal(FileIgnore.match("foo/.DS_Store"), true)
  assert.equal(FileIgnore.match("logs/app.log"), true)
  assert.equal(FileIgnore.match("src/coverage/index.js"), true)
  // .pi/indexing is never indexed
  assert.equal(FileIgnore.match(".pi/indexing/config.json"), true)
  assert.equal(FileIgnore.match(".pi/indexing/lancedb/vector.lance/data/x.lance"), true)
  // normal files pass
  assert.equal(FileIgnore.match("src/main.ts"), false)
  assert.equal(FileIgnore.match(".pi/indexing.js"), false) // file, not dir
})

test("FileIgnore excludes lockfiles and generated bundles", () => {
  assert.equal(FileIgnore.match("package-lock.json"), true)
  assert.equal(FileIgnore.match("apps/web/package-lock.json"), true)
  assert.equal(FileIgnore.match("yarn.lock"), true)
  assert.equal(FileIgnore.match("pnpm-lock.yaml"), true)
  assert.equal(FileIgnore.match("Cargo.lock"), true)
  assert.equal(FileIgnore.match("go.sum"), true)
  assert.equal(FileIgnore.match("src/bundle.min.js"), true)
  assert.equal(FileIgnore.match("src/app.css.map"), true)
  // real sources still pass
  assert.equal(FileIgnore.match("src/app.ts"), false)
  assert.equal(FileIgnore.match("package.json"), false)
})

test("loadIgnore honors .gitignore rules", async () => {
  const p = await createProject({
    ".gitignore": "generated/\n*.min.js\n",
    "src/keep.ts": "export const a = 1\n",
  })
  try {
    const ig = await loadIgnore(p.root)
    assert.equal(ig.ignores("generated/x.ts"), true)
    assert.equal(ig.ignores("src/app.min.js"), true)
    assert.equal(ig.ignores("src/keep.ts"), false)
  } finally {
    await p.cleanup()
  }
})

test("loadIgnore honors .piignore (project-specific overrides)", async () => {
  const p = await createProject({
    ".piignore": "protos/\nlegacy/**\n",
    "protos/api.proto": "syntax = 'proto3';\n",
    "legacy/old.ts": "export const old = 1\n",
    "src/new.ts": "export const fresh = 1\n",
  })
  try {
    const ig = await loadIgnore(p.root)
    assert.equal(ig.ignores("protos/api.proto"), true)
    assert.equal(ig.ignores("legacy/old.ts"), true)
    assert.equal(ig.ignores("src/new.ts"), false)
  } finally {
    await p.cleanup()
  }
})

test("loadIgnore supports negation (!) patterns", async () => {
  const p = await createProject({
    ".gitignore": "*.ts\n!src/important.ts\n",
    "src/important.ts": "export const x = 1\n",
    "src/other.ts": "export const y = 1\n",
  })
  try {
    const ig = await loadIgnore(p.root)
    assert.equal(ig.ignores("src/other.ts"), true)
    assert.equal(ig.ignores("src/important.ts"), false)
  } finally {
    await p.cleanup()
  }
})

test("loadIgnore applies nested .gitignore relative to its directory", async () => {
  const p = await createProject({
    "sub/.gitignore": "secret.ts\n",
    "sub/secret.ts": "export const s = 1\n",
    "sub/public.ts": "export const p = 1\n",
    "top.ts": "export const t = 1\n",
  })
  try {
    const ig = await loadIgnore(p.root)
    assert.equal(ig.ignores("sub/secret.ts"), true)
    assert.equal(ig.ignores("sub/public.ts"), false)
    assert.equal(ig.ignores("top.ts"), false)
  } finally {
    await p.cleanup()
  }
})
