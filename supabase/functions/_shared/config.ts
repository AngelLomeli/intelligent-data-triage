export const CONFIG = {
  /**
   * The maximum time (in milliseconds) the ingestion endpoint will wait for the
   * database to insert a row before the timeout aborts the insert.
   */
  DB_TIMEOUT_MS: 4000,

  /**
   * The maximum number of pending leads a single worker isolate will claim
   * from the database concurrently (using FOR UPDATE SKIP LOCKED).
   */
  MAX_BATCH_SIZE: 5,

  /**
   * The default maximum time (in milliseconds) a single row has to complete
   * enrichment before the timeout trips and cancels its in-flight work.
   * Can be overridden by the WORKER_TIMEOUT_MS environment variable.
   */
  get WORKER_TIMEOUT_MS() {
    return Number(Deno.env.get("WORKER_TIMEOUT_MS")) || 25000;
  },

  /**
   * The total wall-clock budget (in milliseconds) one woken isolate spends
   * draining the queue across successive claims. The worker keeps claiming
   * while each batch comes back full and there is still room for another full
   * WORKER_TIMEOUT_MS row inside this budget.
   *
   * Without a drain loop the recovery path was bounded by the wake-up rate
   * rather than the worker: the pg_cron sweep pings once per run and a single
   * claim takes MAX_BATCH_SIZE rows, so a backlog drained at ~5 rows per
   * 5-minute sweep no matter how idle the worker was.
   *
   * Must stay inside the platform's wall-clock ceiling for `waitUntil`
   * background tasks. Can be overridden by WORKER_DRAIN_BUDGET_MS.
   */
  get DRAIN_BUDGET_MS() {
    const raw = Number(Deno.env.get("WORKER_DRAIN_BUDGET_MS"));
    // Not `|| default`: that idiom silently rewrites an explicit 0 into the
    // default, turning "drain exactly one batch" into a two-minute budget.
    return Number.isFinite(raw) && raw > 0 ? raw : 120000;
  },
};
