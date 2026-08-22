# Contributing to IDTP

Thanks for considering a contribution. This guide is a map to the existing docs
rather than a restatement of them — each section links to the authoritative
source.

## Prerequisites

- [Deno](https://deno.land/) ≥ 2.0
- [Docker](https://www.docker.com/) (running) — for the local Supabase stack
- [Supabase CLI](https://supabase.com/docs/guides/cli)

Docker and the Supabase CLI are needed only for the integration tier; the unit
tier runs on Deno alone.

## Project layout

- `supabase/functions/ingest-webhook/` — the public webhook boundary.
- `supabase/functions/event-worker/` — the background worker.
- `supabase/functions/_shared/` — shared utilities, config, and the
  source/cognitive/destination adapters under `_shared/adapters/`.
- `supabase/migrations/` — the database schema and the state machine.
- `docs/` — architecture, security, deployment, secrets, costs, testing, and
  day-to-day operations (`operations.md`: pipeline health, dead-letter triage,
  redrive, retention). Start with
  [architecture-changelog.md](docs/architecture-changelog.md) for how the
  pipeline got its current shape and what the suite proves about it.

## Running the tests

The suite is split into two tiers; full prerequisites and the common gotchas are
in [docs/testing.md](docs/testing.md):

```bash
deno task test:unit         # fully offline; the ingestion boundary
deno task test:integration  # needs a local Supabase stack; the worker pipeline
deno task test              # both, unit first
```

The integration tier requires a running local stack and refuses to start if
another `event-worker` is being served — read the "Nothing else may be serving
the worker" section of [docs/testing.md](docs/testing.md) before your first run.

## Formatting and linting

CI runs these, so run them before you push:

```bash
deno fmt          # format in place (deno fmt --check to verify without writing)
deno lint
deno check --config deno.json supabase/functions/ingest-webhook supabase/functions/_shared
deno check --config supabase/functions/deno.json supabase/functions/ingest-webhook supabase/functions/event-worker supabase/functions/_shared
```

## Enable the secret guard

The repo ships a pre-commit hook that rejects staged `.env` files and
credential-shaped strings. Enable it once per clone:

```bash
git config core.hooksPath .githooks
```

See [docs/security.md](docs/security.md) §5 for what it catches and its limits.

## Coding standards

Project-specific engineering rules — structured logging, `fetchWithRetry` and
`withTimeout` on all external calls, compare-and-set terminal writes, claim-time
attempt accounting, and the requirement that each adapter pins its third-party
SDK surface in an offline `*.test.ts` — are codified in
[.agents/AGENTS.md](.agents/AGENTS.md). Read it before changing worker,
dispatch, or adapter code.

### The two-lockfile rule (easy to miss)

There are two `deno.lock` files: the root one governs the test tasks, and
`supabase/functions/deno.lock` governs `supabase functions serve` and the edge
deploy. A dependency change in `supabase/functions/deno.json` must update
**both** — a root-only update leaves production pinned to the old version while
the tests pass on the new one. Note `@supabase/functions-js` pulls in
`openai@4.104.0` transitively (type-only, unused at runtime); the adapter's
`openai@6` (6.45.0) is the version actually in the module graph — confirm with
`deno info`. See the "Two lockfiles" note in
[.agents/AGENTS.md](.agents/AGENTS.md) §4.

## Pull requests

- `deno fmt --check`, `deno lint`, and both test tiers should pass.
- Keep the adapter SDK-contract tests (`openai.test.ts`, `telegram.test.ts`,
  `hubspot.test.ts`) green; they are the drift detectors for an SDK bump.
- Explain the _why_ in the PR description — this codebase's docs and commit
  history favor the reasoning behind a change, not just the change itself.
- By contributing, you agree that your work is licensed under the repository's
  [MIT License](LICENSE).
