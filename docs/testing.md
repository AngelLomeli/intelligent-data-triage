# Testing Guide

The IDTP test suite is split into two tiers with different requirements. **The
worker tests are integration tests and will fail without a running local
Supabase stack.**

| Tier        | Command                      | Requires                                  | What it covers                            |
| ----------- | ---------------------------- | ----------------------------------------- | ----------------------------------------- |
| Unit        | `deno task test:unit`        | Deno only (fully offline)                 | `ingest-webhook` boundary behavior        |
| Integration | `deno task test:integration` | Docker + Supabase CLI + local stack + key | `event-worker` pipeline against real DB   |
| Both        | `deno task test`             | Everything above                          | Full suite (unit first, then integration) |

---

## 1. Unit Tests (offline)

No setup required beyond Deno ≥ 2.0:

```bash
deno task test:unit
```

These tests cover the ingestion boundary: webhook authentication, payload size
rejection, 64-bit Telegram ID coercion, edited-message filtering, and idempotent
handling of unique-constraint violations. All network calls (including the
Supabase REST insert) are intercepted in-process via `globalThis.fetch`
overrides, so nothing external is contacted.

---

## 2. Integration Tests (local Supabase stack)

The worker tests exercise the real pipeline: rows are inserted into a live local
Postgres, the worker claims them via the `claim_pending_events` RPC, and
attachments are written to real (local) Supabase Storage. Only the external SaaS
boundaries — OpenAI, HubSpot, and Telegram — are mocked, via `globalThis.fetch`
interception, so those contracts are validated deterministically without API
keys or network access.

### Prerequisites

- [Deno](https://deno.land/) ≥ 2.0
- [Docker](https://www.docker.com/) (running)
- [Supabase CLI](https://supabase.com/docs/guides/cli)
- **No other event-worker running** — see below. The suite enforces this and
  will refuse to start otherwise.

### Nothing else may be serving the worker

Seeded rows fire the real `on_event_inserted` trigger, and the `pg_net` wake-up
ping carries no row IDs — it is a generic "go check the queue" signal. **Any**
worker reachable on the local stack will answer it and claim the batch via
`claim_pending_events`, racing the in-process worker these tests actually
exercise. That second worker runs unmocked, with the real credentials in
`supabase/functions/.env`: real OpenAI extractions, and real CRM writes if your
HubSpot token authenticates.

Measured on this repo: ~30% of runs failed with a worker being served, 0 of 15
without. The failure is self-disguising — the row is left in `processing`, which
reads like a bug in `SKIP LOCKED` or `withTimeout` rather than an environment
problem.

So: do not run `supabase functions serve` (i.e.
`cd supabase/functions && deno
task start`) while running the integration suite.
The suite probes the worker URL at startup and aborts with an explanatory error
if anything answers, so this is enforced rather than remembered.

Two things worth knowing:

- The edge-runtime container can **outlive** the `supabase functions serve`
  session that created it. Check `docker ps | grep edge_runtime`, not just your
  open terminals.
- On Supabase CLI 2.109.0, `supabase start` does _not_ bring up the edge
  runtime, so a plain local stack is safe. If your CLI version does start it,
  exclude it — see the `-x` flag CI uses in §4.

### Setup

1. Start the local stack from the repository root (this applies the migrations
   and seed automatically on first start):

   ```bash
   supabase start
   ```

2. Get your local service-role key:

   ```bash
   supabase status -o env
   ```

   Copy the value of `SERVICE_ROLE_KEY` (older CLI versions) or `SB_SECRET_KEY`
   (newer CLI versions with the updated API key format).

3. Create `supabase/functions/.env.test` (gitignored) if it doesn't exist, and
   add:

   ```bash
   TEST_SUPABASE_SERVICE_ROLE_KEY=<the key from step 2>
   ```

   This is the only variable the file needs — `test:integration` loads it via
   `--env-file=supabase/functions/.env.test`, separate from
   `supabase/functions/.env`. The test setup assigns mock values for everything
   else (OpenAI/HubSpot keys, webhook secrets) — real API keys are **not**
   needed to run the suite.

4. Run the tests:

   ```bash
   deno task test:integration
   ```

### Notes

- The integration tier is two files, both under
  `supabase/functions/event-worker/`. `event-worker.test.ts` covers the
  enrichment pipeline (extraction, CRM routing, media, timeouts, idempotency);
  `recovery.test.ts` covers the recovery path — the drain loop and the SQL
  lifecycle (`sweep_stale_events`, `redrive_dead_letters`, and the operator
  views). They share one harness in `test_support.ts`: the preflight guard,
  environment setup, and the `EdgeRuntime.waitUntil` trap. Nothing in `index.ts`
  imports `test_support.ts`, so it is absent from the edge bundle.
- The tests connect to the stack at `http://127.0.0.1:54321` (the default local
  Kong gateway). If you changed local ports in `supabase/config.toml`, update
  `LOCAL_STACK_URL` in `test_support.ts` accordingly.
- Each test seeds its own rows into `inbox_events` and deletes them in a
  `finally` block, so the suite can be re-run without resetting the database. If
  a run is interrupted, `supabase db reset` restores a clean state.
- Tests must not run in parallel: they patch `globalThis.fetch` and share a
  captured background-task handle, so the suite relies on Deno's default serial
  test execution within a single process.

---

## 3. What Is Intentionally Mocked (and Why)

`globalThis.fetch` is replaced inside each integration test with a router that:

- passes `127.0.0.1:54321` traffic through to the real local stack,
- returns deterministic fixtures for `api.openai.com`, `api.hubapi.com`, and
  `api.telegram.org`, and
- **throws** on any unrecognized URL (`[Strict Mock Violation]`), so an
  unexpected outbound call fails the test rather than silently hitting the
  network.

This gives black-box coverage of the worker's behavior at its architectural
boundaries — DB state transitions are real, external SaaS responses are
controlled.

### Collapsing retry backoff in the offline tier

The Telegram adapter unit tests
(`_shared/adapters/implementations/telegram.test.ts`) also replace
`globalThis.setTimeout` with a zero-delay shim while they stub `fetch`.
`fetchMediaStream` routes transient failures (429/5xx) through `fetchWithRetry`,
whose exponential backoff (~1s + 2s + 4s) would otherwise make those cases spend
several real seconds asleep — unacceptable in a tier whose purpose is to be fast
and fully offline.

The delay is collapsed in the test on purpose, rather than by adding a
configurable-delay parameter to `fetchWithRetry`: the backoff duration is a
test-timing concern, and threading it through the production signature would
push that concern onto every caller. The shim changes only how long the sleep
lasts, not the number of retries or the control flow, and each test restores the
original `setTimeout` in its teardown. This is why the transient media tests
assert real retry-then-throw behavior without costing real wall-clock time.

---

## 4. Continuous Integration

The CI workflow (`.github/workflows/ci.yml`) runs both tiers:

- **lint-and-unit** — `deno fmt --check`, `deno lint`, and
  `deno task
  test:unit`. No Supabase stack involved.
- **integration** — installs the Supabase CLI, runs
  `supabase start -x studio,imgproxy,inbucket,realtime,logflare,vector,edge-runtime`,
  extracts the local service-role key into `supabase/functions/.env.test`, and
  runs `deno task test:integration`.

No repository secrets are required: the local stack's keys are generated by the
CLI inside the runner, and all external APIs are mocked.

Both test tasks also run under a narrowed permission set rather than blanket
`--allow-env`/`--allow-net`: each declares the exact environment variables it
reads (`--allow-env=ENVIRONMENT,SUPABASE_URL,...`) and restricts network access
to the local stack (`--allow-net=127.0.0.1` for the unit tier,
`--allow-net=127.0.0.1,localhost` for integration, which resolves Storage URLs
through `localhost` as well). See the `test:unit`/`test:integration` task
definitions in `deno.json` for the current lists.
