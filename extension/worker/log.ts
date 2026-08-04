// Minimal logger that forwards worker logs to the main thread.
export type LogLevel = "debug" | "info" | "warn" | "error"

export interface Logger {
  debug(message: string, meta?: unknown): void
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

const noop = () => {}

// The worker entry installs a real sender before any module runs.
// Modules import the singleton and use it; until the worker entry wires it,
// logs are silently dropped (or mirrored to console in debug mode).
export const workerLog: Logger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
}

export function setWorkerLogSink(sink: Logger): void {
  workerLog.debug = sink.debug
  workerLog.info = sink.info
  workerLog.warn = sink.warn
  workerLog.error = sink.error
}

export function createServiceLog(service: string): Logger {
  return {
    debug: (message: string) => workerLog.debug(`[${service}] ${message}`),
    info: (message: string) => workerLog.info(`[${service}] ${message}`),
    warn: (message: string) => workerLog.warn(`[${service}] ${message}`),
    error: (message: string) => workerLog.error(`[${service}] ${message}`),
  }
}
