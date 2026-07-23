# V8 Isolate Singletons in Supabase Edge Functions: When Caching Helps and When It Leaks

## The Core Question

> Is it safe to cache a Supabase client at the module level in an Edge Function,
> or does the warm V8 isolate pool create a state leakage risk?

> **Status note:** This analysis concludes that caching the Supabase admin
> client at module scope is safe and would shave ~1–2 ms per invocation. The
> codebase nonetheless does **not** cache it: `getSupabaseAdmin` in
> `$shared/utils.ts` returns a fresh client per call, taking its URL and key as
> injected arguments. The saving is negligible against the ingestion and LLM
> latency that dominate a request, and a stateless factory keeps the code
> aligned with the "no module-level singletons" rule in `.agents/AGENTS.md` and
> trivially clear of the leak classes catalogued below. The analysis is kept
> because knowing _why_ caching would be safe is what lets you make that call
> deliberately rather than by cargo cult.

## What Supabase Edge Functions Actually Do

Supabase Edge Functions run on Deno Deploy, which uses a pool of **warm V8
isolates**. When a request arrives, the runtime may reuse an existing isolate
rather than cold-starting a new one. This means module-level variables persist
across invocations:

```typescript
// This variable survives between requests in a warm isolate
let counter = 0;

export default {
  async fetch(req: Request) {
    counter++;
    // counter may be 1, 5, or 200 depending on isolate reuse
    return new Response(`Invocation: ${counter}`);
  },
};
```

This is by design — it's how Deno Deploy achieves sub-millisecond cold start
times. But it introduces a subtle class of bugs if you cache the wrong things.

---

## The Pattern Under Review

A common pattern in Supabase Edge Functions is caching the admin client at the
module level to avoid reconstructing it on every request:

```typescript
let supabaseAdminInstance: SupabaseClient | null = null;

export function getSupabaseAdmin(
  url: string,
  key: string,
): SupabaseClient {
  if (!supabaseAdminInstance) {
    supabaseAdminInstance = createClient(url, key);
  }
  return supabaseAdminInstance;
}
```

On the surface, this looks like a classic singleton anti-pattern in a
multi-tenant environment. But the risk profile depends entirely on **what the
singleton holds**.

---

## Why This Specific Singleton Is Safe

The Supabase JS client (`@supabase/supabase-js`) is effectively a stateless HTTP
wrapper. Under the hood, it:

1. Stores the project URL and API key as plain strings.
2. Constructs fetch requests on demand using those strings.
3. Does **not** hold open WebSocket connections, connection pools, or session
   tokens.
4. Does **not** cache authentication state or refresh tokens (when using the
   service role key).

The two arguments — `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` — are
injected by the Supabase runtime itself. They are immutable for the lifetime of
a function deployment. A new deployment creates new isolates with fresh
environment variables, so stale credentials cannot survive a rotation.

**The practical risk is zero.** Caching this client saves ~1–2ms of object
allocation per invocation with no correctness trade-off.

---

## When Module-Level Singletons Are Dangerous

The safety analysis changes completely when the cached object holds **mutable
state** or **time-sensitive credentials**:

### 1. Clients with expiring tokens

```typescript
// DANGEROUS: Token expires after 1 hour, but the cached client
// will keep using it indefinitely in a warm isolate.
let apiClient = new ThirdPartyClient({
  token: await fetchOAuthToken(), // expires in 3600s
});
```

If the isolate stays warm for 2 hours, every request after the first hour will
silently fail with `401 Unauthorized`. The fix is either to refresh the token on
each invocation or to implement a time-aware cache that checks expiry.

### 2. Clients with connection pools

```typescript
// DANGEROUS: Connection pool may hold stale or half-closed connections
// across isolate reuse boundaries.
let pool = new pg.Pool({ connectionString: DATABASE_URL });
```

Connection pools assume they own the lifecycle of their connections. In a warm
isolate, the pool may hold connections that the database has already terminated
(due to idle timeout or failover), leading to cryptic `ECONNRESET` errors.

### 3. Per-request configuration leaked across invocations

```typescript
// DANGEROUS: Request-scoped headers leak into subsequent requests.
let client = new HttpClient();
client.setHeader("X-Request-Id", crypto.randomUUID());
```

The `X-Request-Id` from the first request will be sent on every subsequent
request in the same isolate, corrupting trace correlation.

---

## The Decision Framework

| What you're caching                         | Safe to singleton? | Reason                                                              |
| :------------------------------------------ | :----------------- | :------------------------------------------------------------------ |
| Stateless HTTP client with immutable config | **Yes**            | No mutable state, credentials don't expire within a deployment      |
| Client with expiring OAuth/JWT tokens       | **No**             | Token expiry is invisible to the cache                              |
| Database connection pool                    | **No**             | Connections go stale across isolate sleep cycles                    |
| Per-request state (headers, trace IDs)      | **No**             | State bleeds across unrelated requests                              |
| Parsed configuration from env vars          | **Yes**            | Env vars are immutable per deployment                               |
| In-memory LRU cache                         | **Depends**        | Safe if bounded and the data doesn't need cross-isolate consistency |

---

## The Bottom Line

Module-level singletons in V8 isolates are not inherently an anti-pattern. They
are a performance optimization with a narrow correctness contract:

> **Cache only objects whose configuration is immutable for the lifetime of the
> deployment and whose internal state does not accumulate across invocations.**

The Supabase admin client satisfies both constraints. An OAuth-authenticated
third-party client does not.

When evaluating whether to cache a client at the module level, ask two
questions:

1. **Can the constructor arguments change between invocations?** If yes, don't
   cache, or make the cache key-aware.
2. **Does the client accumulate internal state (tokens, connections, headers)?**
   If yes, don't cache, or implement time-aware invalidation.

If both answers are "no," caching is not just safe — it's the recommended
practice for keeping edge function latency as low as possible.
