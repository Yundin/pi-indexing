// Test-only "time machine": installs sinon fake timers inside the worker so
// integration tests can advance time via the clock.* RPC methods instead of
// sleeping through real retry / debounce / lock intervals. The production
// extension never calls these — they are driven exclusively by the test
// harness (WorkerHarness.installClock / tick / uninstallClock).
//
// @sinonjs/fake-timers is loaded lazily (dynamic import) so a production
// worker that never receives a clock.* request doesn't even load it.
import type { Clock } from "@sinonjs/fake-timers"

let clock: Clock | undefined

export function isClockInstalled(): boolean {
  return clock !== undefined
}

export async function installClock(): Promise<void> {
  if (clock) return
  const { withGlobal } = await import("@sinonjs/fake-timers")
  clock = withGlobal(globalThis).install({
    // Only the two primitives the pipeline actually depends on:
    //  - setTimeout: retries, watcher debounce, lock retry, progress/cache
    //    timers — plus the OpenAI client's internal retry backoff.
    //  - Date: lock timestamps, rate-limit reset times, log timestamps.
    // queueMicrotask / setImmediate / performance stay real so internals of
    // undici, tree-sitter, chokidar and the native LanceDB bindings are
    // unaffected. Install time defaults to the current real time, so fake
    // Date starts "now" and only moves when tests tick it.
    toFake: ["setTimeout", "clearTimeout", "Date"],
    // undici (openai client) sometimes clears a native timer that predates the
    // fake clock — let it, without printing a warning for every request.
    shouldClearNativeTimers: true,
  })
}

export function uninstallClock(): void {
  if (!clock) return
  clock.uninstall()
  clock = undefined
}

/** Advances fake time, firing every timer due within `ms`. Real I/O (HTTP,
 * fs, LanceDB) still progresses between timer firings because tickAsync
 * yields to the event loop; fire-and-forget async work started by a timer
 * callback simply continues after tickClock resolves. */
export async function tickClock(ms: number): Promise<void> {
  if (!clock) return
  await clock.tickAsync(ms)
}
