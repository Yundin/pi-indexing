// pi-codebase-indexing: semantic codebase indexing extension for pi.
//
// Main thread: slash commands, lifecycle, semantic_search tool, TUI status.
// All heavy work (tree-sitter, LanceDB, OpenRouter HTTP, chokidar) runs in a
// worker thread (worker/indexing-worker.ts) behind a typed RPC protocol.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import path from "node:path"
import { readConfig, writeConfig, ensureIndexingGitIgnored, indexingDir } from "./src/config.ts"
import { FileLogger } from "./src/file-log.ts"
import { IndexingWorker, setWorkerHooks, shutdownWorker } from "./src/worker-client.ts"
import { createSemanticSearchExecutor, semanticSearchDescription, semanticSearchParameters, type IndexState } from "./src/tool.ts"
import { toConfigInput } from "./shared/config.ts"
import type { IndexingStatus, LogEntry } from "./shared/protocol.ts"
import type { LogLevel } from "./worker/log.ts"

const STATUS_KEY = "indexing"

// ---- logging -----------------------------------------------------------------
// Logs are written to <project>/.pi/indexing/indexing.log (already git-ignored).
// Raw console writes from extensions end up in the TUI prompt input area, so
// there is no console output in any mode; set PI_INDEXING_DEBUG=1 to mirror
// worker logs to the console for debugging. All user-facing messages go
// through ctx.ui.notify / setStatus instead.

let fileLog: FileLogger | undefined

function logToFile(level: LogLevel, message: string): void {
  const cwd = lastCtx?.cwd ?? process.cwd()
  if (!fileLog) {
    fileLog = new FileLogger(path.join(indexingDir(cwd), "indexing.log"))
  }
  fileLog.write(level, message)
}

const log = {
  debug: (message: string) => logToFile("debug", `[indexing-extension] ${message}`),
  info: (message: string) => logToFile("info", `[indexing-extension] ${message}`),
  warn: (message: string) => logToFile("warn", `[indexing-extension] ${message}`),
  error: (message: string) => logToFile("error", `[indexing-extension] ${message}`),
}

function mirrorToConsole(entry: LogEntry): void {
  // No console output by default — logs go to .pi/indexing/indexing.log so
  // stdout stays clean in every mode (TUI, RPC, print). Set PI_INDEXING_DEBUG=1
  // to mirror worker logs to the console for debugging.
  if (!process.env.PI_INDEXING_DEBUG) return
  if (entry.level === "error") console.error(`[indexing-worker] ${entry.message}`)
  else if (entry.level === "warn") console.warn(`[indexing-worker] ${entry.message}`)
  else console.log(`[indexing-worker] ${entry.message}`)
}

/** Per-session state. Extensions are reloaded per session, so module state is session-scoped. */
const state: IndexState = {
  status: undefined,
  active: false,
}
let lastStatusState: string | undefined
let currentProject: string | undefined

function statusText(status: IndexingStatus): string {
  switch (status.state) {
    case "In Progress": {
      // Full scans run two phases (parse files, then embed blocks), each on its
      // own 0-100% scale; incremental updates reindex changed files. Name the
      // phase so the footer doesn't show two anonymous "Indexing X%" runs.
      const label =
        status.phase === "embed" ? "embedding" : status.phase === "incremental" ? "updating" : "parsing"
      return `Indexing: ${label} ${status.percent}% (${status.processedItems}/${status.totalItems} ${status.currentItemUnit})`
    }
    case "Complete":
      return "Indexing: complete"
    case "Error":
      return `Indexing: error`
    case "Locked":
      return "Indexing: locked by another session"
    case "Standby":
      return "Indexing: standby"
    default:
      return "Indexing: disabled"
  }
}

function applyStatus(ctx: ExtensionContext, status: IndexingStatus): void {
  ctx.ui.setStatus(STATUS_KEY, status.state === "Complete" ? "Indexing ✓" : statusText(status))
  maybeNotifyStatus(ctx, status)
}

/** Notify on errors, on entering the locked state, and on resuming from it. */
function maybeNotifyStatus(ctx: ExtensionContext, status: IndexingStatus): void {
  if (status.state === "Error" && lastStatusState !== "Error") {
    ctx.ui.notify(`Codebase indexing: error${status.message ? `: ${status.message}` : ""}`, "error")
  } else if (status.state === "Locked" && lastStatusState !== "Locked") {
    ctx.ui.notify(`Codebase indexing: ${status.message || "locked by another session"}`, "info")
  } else if (lastStatusState === "Locked" && status.state !== "Locked" && status.state !== "Error") {
    ctx.ui.notify("Codebase indexing: resumed in this session.", "info")
  }
  lastStatusState = status.state
}

function clearStatus(ctx: ExtensionContext): void {
  ctx.ui.setStatus(STATUS_KEY, undefined)
  lastStatusState = undefined
}

async function getOpenRouterKey(ctx: ExtensionContext): Promise<string | undefined> {
  try {
    const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter")
    return key || undefined
  } catch (err) {
    log.warn(`failed to resolve openrouter key: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

async function startIndexing(ctx: ExtensionContext): Promise<string> {
  const config = await readConfig(ctx.cwd)
  if (!config.enabled) {
    return "Codebase indexing is disabled. Run /indexing-on to enable it."
  }

  const apiKey = await getOpenRouterKey(ctx)
  if (!apiKey) {
    state.status = { state: "Error", message: "OpenRouter API key is not configured. Run /login to add an OpenRouter key.", processedFiles: 0, totalFiles: 0, processedItems: 0, totalItems: 0, currentItemUnit: "files", phase: "parse", percent: 0 }
    applyStatus(ctx, state.status)
    return "Cannot start indexing: no OpenRouter API key configured. Run /login and try again."
  }

  currentProject = ctx.cwd
  state.active = true
  try {
    const status = await IndexingWorker.init(ctx.cwd, {
      directory: ctx.cwd,
      root: ctx.cwd,
      config: toConfigInput(config),
      apiKey,
    })
    state.status = status
    applyStatus(ctx, status)
    return status.state === "Error" ? `Indexing failed to start: ${status.message}` : "Indexing started."
  } catch (err) {
    state.active = false
    const message = err instanceof Error ? err.message : String(err)
    log.error(`failed to init worker: ${message}`)
    state.status = { state: "Error", message, processedFiles: 0, totalFiles: 0, processedItems: 0, totalItems: 0, currentItemUnit: "files", phase: "parse", percent: 0 }
    applyStatus(ctx, state.status)
    return `Indexing failed to start: ${message}`
  }
}

async function stopIndexing(ctx: ExtensionContext): Promise<void> {
  if (currentProject) {
    await IndexingWorker.dispose(currentProject).catch((err) => {
      log.warn(`dispose failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
  currentProject = undefined
  state.active = false
  state.status = undefined
  clearStatus(ctx)
}

export default function (pi: ExtensionAPI) {
  setWorkerHooks({
    status(key, status) {
      state.status = status
      // Footer status updates on every change; notifications only on errors.
      lastCtx?.ui.setStatus(STATUS_KEY, status.state === "Complete" ? "Indexing ✓" : statusText(status))
      if (lastCtx) maybeNotifyStatus(lastCtx, status)
    },
    log(entry: LogEntry) {
      logToFile(entry.level, `[indexing-worker] ${entry.message}`)
      mirrorToConsole(entry)
    },
    error(key, error) {
      logToFile("error", `worker error for ${key}: ${error.message}`)
    },
  })

  // ---- lifecycle -----------------------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx
    const config = await readConfig(ctx.cwd)
    if (config.enabled) {
      log.info(`auto-starting indexing for ${ctx.cwd}`)
      await startIndexing(ctx)
    } else {
      clearStatus(ctx)
    }
  })

  pi.on("session_shutdown", async (_event, ctx) => {
    if (currentProject && currentProject === ctx.cwd) {
      await IndexingWorker.dispose(currentProject).catch(() => {})
      currentProject = undefined
      state.active = false
      state.status = undefined
    }
    // Terminate the worker thread. Node 26 keeps the process alive once a
    // worker has exchanged messages even with ref:false/unref(), so the
    // thread must be explicitly torn down to let pi exit.
    await shutdownWorker().catch(() => {})
    await fileLog?.flush().catch(() => {})
  })

  // ---- commands ------------------------------------------------------------

  pi.registerCommand("indexing-on", {
    description: "Enable codebase indexing for the current project and start the background indexer",
    handler: async (_args, ctx) => {
      lastCtx = ctx
      const config = await readConfig(ctx.cwd)

      if (config.enabled && state.active) {
        ctx.ui.notify("Codebase indexing is already enabled.", "info")
        return
      }

      const next = { ...config, enabled: true }
      await writeConfig(ctx.cwd, next)
      await ensureIndexingGitIgnored(ctx.cwd)
      const result = await startIndexing(ctx)
      ctx.ui.notify(result, result.startsWith("Indexing failed") ? "error" : "info")
    },
  })

  pi.registerCommand("indexing-off", {
    description: "Disable codebase indexing for the current project and stop the background indexer",
    handler: async (_args, ctx) => {
      lastCtx = ctx
      const config = await readConfig(ctx.cwd)
      await writeConfig(ctx.cwd, { ...config, enabled: false })
      await stopIndexing(ctx)
      ctx.ui.notify("Codebase indexing disabled.", "info")
    },
  })

  // ---- semantic_search tool ------------------------------------------------

  const executeSemanticSearch = createSemanticSearchExecutor(state)

  pi.registerTool({
    name: "semantic_search",
    label: "Semantic Search",
    description: semanticSearchDescription,
    promptSnippet: "Find code by meaning across the workspace using the codebase index",
    promptGuidelines: [
      "Use semantic_search when you know the intent but not the exact identifiers; follow up with grep/read to confirm exact matches.",
      "Do not use semantic_search for exact symbol or regex matches — use grep instead.",
    ],
    parameters: semanticSearchParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return executeSemanticSearch(params as { query: string; path?: string }, ctx)
    },
  })
}

// The worker hooks need a live ExtensionContext for ui updates; capture the
// most recent one (updated in session_start and command handlers).
let lastCtx: ExtensionContext | undefined

// Clean shutdown on exit (handled by session_shutdown; keep the process from
// hanging on the worker thread when the extension is unloaded).
process.on("beforeExit", () => {
  void shutdownWorker()
})
