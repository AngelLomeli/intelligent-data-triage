# The Second Worker: When Your Dev Server Joins the Test Suite

## The Symptom

My integration suite failed about a third of the time. Not the same test each
run — a different one nearly every time. Four different tests took a turn:
`Processes Lead, Hits APIs, and Updates DB`,
`HubSpot 409 Company Conflict
Fallback`, `Idempotency Cache Bypass`,
`Execution Timeout Tripping`.

Every failure had the same shape — whatever terminal state the test expected,
the actual value was always `processing`:

```text
[Diff] Actual / Expected
-   processing
+   synced      (or 'failed', depending on the test)
```

The row was seeded as `pending`, the worker was pinged, the suite awaited the
background task, and then the assertion found the row still sitting in
`processing` — never a wrong terminal state, always an unfinished one. Just...
mid-flight, as if someone else had picked it up.

Someone else had.

## What This Pipeline Does (the 30-second version)

The architecture is a database-native inbox. A webhook lands, gets written to
Postgres as a durable row, and an `AFTER INSERT` trigger fires a `pg_net` HTTP
ping at an edge function. That worker doesn't trust the ping for data — it calls
a `claim_pending_events` RPC that grabs a batch with `FOR UPDATE SKIP LOCKED`. A
`pg_cron` sweep every five minutes catches anything the ping missed.

The important property, and the one that turns around and bites here: **the
wake-up ping carries no row IDs.** It's a generic "go check the queue" signal.
Any worker that receives it will claim whatever is pending.

That's the correct design. It's also why the bug is possible.

## Where the Second Worker Came From

The integration tests import the worker's handler directly and run it
in-process, patching `globalThis.fetch` to mock OpenAI, HubSpot, and Telegram
while letting real traffic through to the local Postgres. Rows are real.
External SaaS is faked. That's the whole point of the tier.

But I also had `supabase functions serve` running — the repo's own
`deno task start` — in another terminal. That command stands up an edge-runtime
container that serves the very same `event-worker` on the local Kong gateway at
`/functions/v1/event-worker`.

So when a test seeded a row:

```text
test INSERT (pending)
      │
      ▼
on_event_inserted trigger
      │
      ▼
   pg_net POST ──────────────► Kong :54321 ──────► edge-runtime container
      │                                                   │
      │                                          claim_pending_events()
      │                                                   │
      ▼                                            row → 'processing'
in-process test worker                             (real .env credentials)
      │
claim_pending_events() → nothing pending, returns early
      │
      ▼
assertion: expected 'synced', found 'processing'
```

Two workers, one queue, and `SKIP LOCKED` doing exactly what it was built to do:
making sure only one of them got the row. The concurrency primitive worked
perfectly. It just handed the row to the process that wasn't being tested.

The tell that closes the case is in `pg_net`'s own response log. With the
container up, during a test run:

```sql
select status_code, count(*) from net._http_response ...;
-- 200 | {"success":true}
```

Something was answering those pings. It wasn't the suite.

## The Part With a Bill Attached

The container worker isn't running the tests' mocked `fetch`. It's a separate
process with the real `supabase/functions/.env` loaded — including a live OpenAI
key.

So every stolen row went through a real extraction call. I found the residue in
my own local database, four days old and predating this investigation: rows at
`retry_count = 5`, `sync_status = failed`, with `sync_error_log` reading
`Failed to create Contact record in HubSpot`. To fail _there_, a row must first
have succeeded at extraction. Those were real API calls, made against test
fixtures, from a suite I believed was hermetic.

The money is a rounding error — this model runs about $0.0014 per extraction, so
a flaky afternoon costs less than a cent. That's not the interesting part. The
interesting part is the second half of that error message: the only reason no
junk records appeared in a real CRM is that the HubSpot token in my local `.env`
wasn't authenticating (the file has a duplicated `HUBSPOT_ACCESS_TOKEN` entry,
which is the first thing I'd suspect). With a working token, my test suite would
have been creating Contacts and Deals in a live HubSpot portal, named after
fixtures like "Conflict Corp."

A test suite with valid production-shaped credentials and a second process
willing to use them is a different animal than a flaky test.

## The Immediate Fix

Don't have the function server running while the integration suite runs.

That's it. If you launch the local stack in a way that includes the edge
runtime, exclude it:

```bash
supabase start -x edge-runtime
```

which is exactly what CI already does — and why CI structurally can't hit this,
since it never starts a second worker in the first place:

```yaml
- name: Start Supabase Stack
  run: supabase start -x studio,imgproxy,inbucket,realtime,logflare,vector,edge-runtime
```

One caveat worth stating precisely, because it changed my own diagnosis
mid-flight: on my machine (Supabase CLI 2.109.0), `supabase start` does _not_
bring up the edge runtime — it reports `edge_runtime` under "Stopped services"
even after a clean start. The container on my system came from
`supabase functions serve`, and it outlived the session that created it, quietly
serving requests long after I'd forgotten about it. So `-x edge-runtime` is the
belt-and-braces version for CLI versions that do start it; the guidance that
actually matters is the one about the dev server.

## Before and After

Same suite, same stack, same machine. The only variable is whether the
edge-runtime container is up.

| Edge runtime | Runs | Suite failures | Wake-up pings observed |
| ------------ | ---- | -------------- | ---------------------- |
| Running      | 10   | **3**          | `200 {"success":true}` |
| Stopped      | 15   | **0**          | 225 pings, all `503`   |

Fifteen consecutive green runs, 17 tests each — 255 test executions without a
single failure. The trigger still fires during every one of those runs; the
pings just have nowhere to land, and Kong returns 503 to a database that was
never listening for the answer anyway.

## The Objection

"If you'd isolated your test environment properly, this wouldn't happen."

Largely true, and worth saying plainly rather than defending against. A
disposable per-run database kills this bug and a whole family of its relatives.
Test isolation is not a new idea, and "close the other terminal" is a discipline
remedy — which is what you propose when you haven't found the structural one.

Two things survive the objection.

The first is that a stray dev server is normally inert. Leave a `next dev`
running on port 3001 and nothing happens, because nothing routes to it. Here the
database _pushes_ work to whatever is listening. `pg_net` turns a forgotten
process into a competing consumer holding live credentials. That asymmetry isn't
a discipline failure; it's a property of database-as-dispatcher designs, and
it's genuinely unintuitive coming from request/response apps.

The second is that even the textbook fix leaks. Point a second, fully separate
local stack at this schema and the trigger still fires
`http://host.docker.internal:54321/functions/v1/event-worker` — the hardcoded
fallback in the migration, used because the vault secret only exists in
production. Your isolated test database will cheerfully wake your dev
environment's worker. Test rows stay safe, since that worker claims from its own
database, but "separate database" bought less isolation than it looked like it
did. When dispatch targets a host and port rather than a relative reference,
environment boundaries are not where you drew them.

## The Better Fix

The version I actually shipped stops trusting me to remember. The suite probes
the worker URL before it runs and refuses to start if anything answers:

```ts
const WORKER_URL = `${LOCAL_STACK_URL}/functions/v1/event-worker`;
const pristineFetch = globalThis.fetch; // before any test patches it

async function assertNoRivalWorker(): Promise<void> {
  const response = await pristineFetch(WORKER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // No secret header: this probe is rejected at auth and cannot claim rows.
    body: JSON.stringify({ type: "PREFLIGHT" }),
  });
  const status = response.status;
  await response.body?.cancel();

  if (status !== 503) {
    throw new Error(
      `Refusing to run: a second event-worker answered at ${WORKER_URL} (HTTP ${status}).\n` +
        `It will claim seeded rows using your real .env credentials and race these tests.\n` +
        `Stop \`supabase functions serve\` (deno task start), then re-run.\n` +
        `CI parity: supabase start -x edge-runtime`,
    );
  }
}

await assertNoRivalWorker(); // top-level: runs once, before any test registers
```

Only 503 is treated as clear, and that precision matters. A served worker
returns `401` when it's fail-closed on the internal secret, `500` when that
secret isn't set, and `502` when a `functions serve` process outlives its own
container. All four are states I hit while investigating this. Checking for one
of them would have shipped a guard with a hole in it.

The top-level `await` means it costs nothing at the call sites — no test bodies
change, and a failure aborts module load before a single row is seeded.

Be precise about what this is, though: it's detection, not isolation. The
structural answer is still a dedicated test stack. But it converts an
intermittent, self-disguising, quietly-billed failure into an immediate one that
names its own remedy, for about fifteen lines and one HTTP request per run.

## The Lesson I'm Actually Taking

I've been thinking about test isolation as a property of the process: mock the
network, own your fixtures, clean up in `finally`. This suite does all three,
carefully. It still wasn't isolated, because in an event-driven, database-native
architecture **the isolation boundary isn't the process — it's the database.**

The tests don't get an exemption from the architecture they're testing. Anything
listening is a participant, whether or not it's the thing under test.

That reframing generalizes past this one flag. Anything that watches your dev
database — a queue consumer, a CDC tailer, a `pg_cron` job, a colleague's branch
pointed at shared infrastructure — is a live participant in your test run. And
the ones running with real credentials are the ones to find first.

## Bottom Line

A test suite that was correct in every detail I'd thought to check was being
raced by a server I'd started days earlier and stopped thinking about. The
architecture wasn't wrong, the tests weren't wrong, and the concurrency control
was doing its job. The environment had a second worker in it, and nothing in the
setup docs told me that mattered.

The fix that shipped isn't the flag, though — it's the fifteen lines that refuse
to run when the condition is present, because I'm not going to remember this in
six months and neither is anyone who clones the repo. The finding worth keeping
is that in a database-native pipeline, "what else is connected to this database
right now" is part of your test configuration. It belongs in the prerequisites
list, and better still in a preflight check, rather than in a debugging session
four days later.
