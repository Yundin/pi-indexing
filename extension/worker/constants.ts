// Indexing pipeline constants, adapted from Kilo Code (MIT).
// See LICENSE / NOTICE for attribution.

/** Parser */
export const MAX_BLOCK_CHARS = 1000
export const MIN_BLOCK_CHARS = 50
export const MIN_CHUNK_REMAINDER_CHARS = 200
export const MAX_CHARS_TOLERANCE_FACTOR = 1.15
/** Nodes with more children are chunked as leaves: descending would visit
 * every child through the web-tree-sitter WASM boundary — seconds of CPU for
 * a single data-ish node (e.g. a giant array literal). */
export const MAX_NODE_CHILDREN = 1000

/** Search */
export const DEFAULT_SEARCH_MIN_SCORE = 0.4
export const DEFAULT_MAX_SEARCH_RESULTS = 50

/** File size limits */
export const MAX_FILE_SIZE_BYTES = 1 * 1024 * 1024 // 1MB

/** Scanner batching */
export const BATCH_SEGMENT_THRESHOLD = 60
export const MAX_BATCH_RETRIES = 3
export const INITIAL_RETRY_DELAY_MS = 500
export const PARSING_CONCURRENCY = 10

/**
 * How many embedding batches may be sent concurrently (HTTP) during a full
 * scan. LanceDB writes stay strictly serialized regardless. Overridable via
 * PI_INDEXING_EMBEDDING_CONCURRENCY (snapshotted at worker spawn, used by
 * tests to force sequential behavior with 1).
 */
export const EMBEDDING_CONCURRENCY = 3

/** Embedder */
export const MAX_BATCH_TOKENS = 100000
export const MAX_ITEM_TOKENS = 8191
/** Per-request timeout for embedding HTTP calls (ms). */
export const EMBEDDING_REQUEST_TIMEOUT_MS = 60_000
/** Watchdog for worker RPC calls — backstop against a stalled worker (ms). */
export const RPC_TIMEOUT_MS = 10 * 60_000

/** File watcher */
export const WATCH_DEBOUNCE_MS = 500

/**
 * How long a scan may run before In Progress is shown even at 0% (long
 * verification passes on already-indexed projects shouldn't look like a hang).
 */
export const PROGRESS_DEBOUNCE_MS = 2000

/**
 * How often a locked session re-checks the project lock (with backoff up to
 * LOCK_RETRY_MAX_MS) so it picks up indexing automatically when the owning
 * session closes.
 */
export const LOCK_RETRY_INTERVAL_MS = 5000
export const LOCK_RETRY_MAX_MS = 30_000

/**
 * Run a LanceDB compaction (optimize) after this many incremental update
 * batches, so many small delete/add commits don't fragment the dataset.
 * Overridable via PI_INDEXING_OPTIMIZE_INTERVAL (used by tests).
 */
export const INCREMENTAL_OPTIMIZE_INTERVAL = 50

/** UUIDv5 namespace used for stable point ids */
export const CODE_BLOCK_NAMESPACE = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
