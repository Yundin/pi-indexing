# AGENTS.md

A pi extension that indexes the project in the background and exposes a
`semantic_search` tool (tree-sitter parsing → OpenRouter embeddings → LanceDB
vectors → incremental updates). All real code lives in `extension/`; the repo
root only holds OpenSpec tooling. Git repo on `main` with conventional commit
prefixes (`feat:`/`fix:`/`test:`/`docs:`).

## Layout

- `extension/index.ts` — pi extension entry: slash commands, `semantic_search` tool, TUI status, lifecycle (loaded via `pi.extensions` in `extension/package.json`).
- `extension/src/` — main-thread code: config, worker RPC client, tool definition.
- `extension/worker/` — worker thread pipeline: `index-manager`, `directory-scanner`, `code-parser`, `embedder`, `lancedb-store`, `cache-manager`, `file-watcher`; tree-sitter queries in `parser/queries/`.
- `extension/shared/` — types crossing the thread boundary (`protocol.ts` RPC, `config.ts`).
- `openspec/` — spec-driven OpenSpec workflow. Specs are written in **Russian**. The canonical workflow skills live in `.pi/skills/openspec-*` (propose → apply → archive).
- The `openspec` CLI is **not installed globally** — call it via `npx openspec <cmd>` (devDependency `@fission-ai/openspec` in root `package.json`).

## Verification

- Only verification: `cd extension && npm test`. Runs `.ts` directly via Node's type-stripping (`node --test`) — there is **no tsc/tsconfig/build/lint/typecheck** step. Needs Node ≥23 (v26 in use); older Node won't run `.ts` tests.
- Fast single-file loop: `node --test --test-concurrency=10 test/unit/parser.test.ts` from `extension/` (~0.2s). The full suite takes ~50s: integration tests spawn the real worker thread and real LanceDB in temp dirs.
- Tests are offline: OpenRouter is mocked with a deterministic local server (`test/helpers/mock-openrouter.ts`); set `PI_EMBEDDING_BASE_URL` to it like the harness does. No API key needed.
- Test files must be named `*.test.ts` under `extension/test/`.

## Architecture rules

- Main thread ↔ worker thread RPC (`shared/protocol.ts`). One shared worker per pi process holds per-project `CodeIndexManager`s keyed by absolute project path; requests are queued per key. Keep heavy work (tree-sitter, LanceDB, HTTP, chokidar) in the worker — `index.ts` only wires commands/tool/status.
- The worker must be explicitly torn down (`shutdownWorker`) — on Node 26 a worker that has exchanged messages keeps the process alive even with `ref:false`/`unref()`. Don't add workers without this teardown pattern.
- Module state in `index.ts` is session-scoped (pi reloads extensions per session).
- **Never write to the console from extension code** — it pollutes the pi TUI. Log to `<project>/.pi/indexing/indexing.log` (rotated ~512KB); user-facing messages go through `ctx.ui.notify`/`ctx.ui.setStatus`. `PI_INDEXING_DEBUG=1` mirrors worker logs to the console for debugging.
- The worker snapshots `process.env` at spawn: `PI_EMBEDDING_BASE_URL` and `PI_INDEXING_OPTIMIZE_INTERVAL` must be set in the environment pi is launched with, not after.
- `directory-scanner` walks the tree itself (no glob) with descent pruning: ignored dirs (`FileIgnore.matchDir`, `WorkspaceIgnore.ignoresDir` for `.gitignore`/`.piignore`) are never entered — node_modules-sized trees cost ~0. Symlinks are leaves, dot entries are skipped, mirroring the old `glob` semantics.
- Corruption self-heal: `lancedb-store` opens with a constant-cost canary (`query().limit(1)`; full scan only when the `indexing_complete` metadata flag != true) and fires `onCorruption` when a runtime store op fails with a corruption-like error. `CodeIndexManager.recoverFromCorruption` cancels in-flight work, wipes, rebuilds in place (re-entry guarded, max 2 attempts) and surfaces an Error status (→ `ctx.ui.notify`). Locked sessions never trigger a rebuild (`onCorruption` is not wired for read-only stores).

## Conventions & gotchas

- Parser queries and much of the pipeline are adapted from Kilo Code (MIT) — keep `LICENSE`/`NOTICE` attribution headers and comments intact when refactoring; new query files mirror `worker/parser/queries/`.
- Index data lives in the *project* at `.pi/indexing/` (git-ignored). A cross-process lock (`indexing.lock`) allows only one pi session to index a project; others show `Locked` and take over when the owner exits (5s→30s backoff).
- Changing the embedding model's vector dimension triggers an automatic index rebuild.
- LanceDB native bindings support arm64 macOS / x64 Linux only — Intel Macs won't work.
- `.piignore` is honored alongside `.gitignore`; binary files and files >1MB are skipped.
- `semantic_search`'s `path` argument must resolve inside the workspace root or the tool throws.

## Deploy

Installed globally via a symlink (already in place): `ln -sfn <repo>/extension ~/.pi/agent/extensions/indexing`, then `/reload` in pi. Requires an OpenRouter key in pi (`/login`, provider `openrouter`); the key is fetched via `ctx.modelRegistry.getApiKeyForProvider("openrouter")`.
