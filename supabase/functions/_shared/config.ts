export const CONFIG = {
  /**
   * The maximum time (in milliseconds) the ingestion endpoint will wait for the
   * database to insert a row before triggering the circuit breaker.
   */
  DB_TIMEOUT_MS: 4000,

  /**
   * The maximum number of pending leads a single worker isolate will claim
   * from the database concurrently (using FOR UPDATE SKIP LOCKED).
   */
  MAX_BATCH_SIZE: 5,

  /**
   * The default maximum time (in milliseconds) a worker isolate has to process
   * its batch before the software circuit breaker trips and the isolate shuts down.
   * Can be overridden by the WORKER_TIMEOUT_MS environment variable.
   */
  get WORKER_TIMEOUT_MS() {
    return Number(Deno.env.get("WORKER_TIMEOUT_MS")) || 25000;
  },
};
