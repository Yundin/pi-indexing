// Fake-clock helper for tests that exercise time-dependent code directly in
// the test process (e.g. OpenRouterEmbedder retry backoff against the mock
// server). The worker thread has its own clock instance driven via the
// clock.* RPC (see worker-harness.ts); this helper covers the main thread.
import { withGlobal } from "@sinonjs/fake-timers"
import type { Clock } from "@sinonjs/fake-timers"

export type FakeClock = {
  clock: Clock
  tickAsync(ms: number): Promise<void>
  uninstall(): void
}

/** Installs sinon fake timers in the test process (setTimeout + Date only,
 * same toFake set as the worker's clock). */
export function installFakeClock(): FakeClock {
  const clock = withGlobal(globalThis).install({
    toFake: ["setTimeout", "clearTimeout", "Date"],
    // undici (openai client) sometimes clears a native timer that predates the
    // fake clock — let it, without printing a warning for every request.
    shouldClearNativeTimers: true,
  })
  return {
    clock,
    tickAsync: (ms) => clock.tickAsync(ms),
    uninstall: () => clock.uninstall(),
  }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

/**
 * Runs `fn` while advancing a fake clock until the returned promise settles.
 * Real I/O (HTTP to the mock server) still works: tickAsync yields to the
 * event loop between timer firings, and we breathe with a real setImmediate
 * between ticks so socket data lands. Keeps faking for at most `maxRealMs`
 * of real time — a hang guard, not a fake-time budget (the fake clock can
 * advance far beyond that in steps).
 */
export async function runWithFakeTime<T>(
  fn: () => Promise<T>,
  options: { stepMs?: number; maxRealMs?: number } = {},
): Promise<T> {
  const { stepMs = 1000, maxRealMs = 10_000 } = options
  // Capture the real clock BEFORE installing, for the hang guard.
  const realNow = Date.now
  const deadline = realNow() + maxRealMs

  const fake = installFakeClock()
  let settled = false
  let outcome: Outcome<T> | undefined
  try {
    // Consume the original promise via .then handlers only — a rejected
    // promise left unhandled while the loop ticks would crash Node (unhandled
    // rejection). The outcome is rethrown after the loop below.
    fn().then(
      (value) => {
        outcome = { ok: true, value }
        settled = true
      },
      (error) => {
        outcome = { ok: false, error }
        settled = true
      },
    )
    while (!settled && realNow() < deadline) {
      await fake.tickAsync(stepMs)
      // real breather so pending HTTP responses (poll phase) get processed
      await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    fake.uninstall()
  }
  if (!outcome) throw new Error(`runWithFakeTime: fn did not settle within ${maxRealMs}ms real time`)
  if (outcome.ok) return outcome.value
  throw outcome.error
}
