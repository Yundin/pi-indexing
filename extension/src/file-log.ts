// File-based logger for indexing logs. Worker and extension logs are written
// to <project>/.pi/indexing/indexing.log instead of the console, so they never
// interfere with the pi TUI (raw stdout writes land in the prompt input area).
import { appendFile, mkdir, rename, stat } from "node:fs/promises"
import path from "node:path"
import type { LogLevel } from "../worker/log.ts"

const MAX_LOG_BYTES = 512 * 1024

export class FileLogger {
  private filePath: string
  private queue: Promise<void> = Promise.resolve()

  constructor(filePath: string) {
    this.filePath = filePath
  }

  write(level: LogLevel, message: string): void {
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`
    this.queue = this.queue
      .then(async () => {
        await mkdir(path.dirname(this.filePath), { recursive: true })
        // rotate when the log grows too large
        try {
          const st = await stat(this.filePath)
          if (st.size > MAX_LOG_BYTES) {
            await rename(this.filePath, `${this.filePath}.old`).catch(() => {})
          }
        } catch {
          // no log file yet
        }
        await appendFile(this.filePath, line, "utf8")
      })
      .catch((err) => {
        // Logging must never crash the extension; fall back to console in
        // non-TUI modes only if the file write itself fails.
        const msg = err instanceof Error ? err.message : String(err)
        // eslint-disable-next-line no-console
        if (process.env.PI_INDEXING_DEBUG) console.error(`[indexing-log] write failed: ${msg}`)
      })
  }

  async flush(): Promise<void> {
    await this.queue
  }
}
