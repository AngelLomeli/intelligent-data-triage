import { assertEquals, assertRejects } from "@std/assert";
import { TelegramAdapter } from "./telegram.ts";

// fetchMediaStream splits Telegram media failures in two: transient statuses
// (429/5xx) throw after fetchWithRetry exhausts its backoff, so the worker
// fails the row and the bounded retry redoes the transfer; permanent refusals
// (4xx or an ok:false payload, e.g. the 20 MB getFile ceiling) return null so
// the event still syncs without its attachment. These tests pin that split at
// the adapter boundary; stubFetch collapses fetchWithRetry's backoff so the
// transient cases don't spend real seconds sleeping between retries.

function stubFetch(handler: (url: string) => Response): () => void {
  const originalFetch = globalThis.fetch;
  // Collapse fetchWithRetry's exponential backoff to near-zero so the transient
  // cases (which exhaust 3 retries: ~1s + 2s + 4s of real sleeping) stay within
  // the offline tier's time budget. Deliberately done by zeroing setTimeout here
  // rather than making the delay a parameter of fetchWithRetry: the backoff is a
  // test-timing concern, and threading it through the production signature would
  // leak that concern into every caller. This shim changes only sleep duration,
  // not the retry count or control flow, and is restored in the teardown below.
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout =
    ((fn: (...args: unknown[]) => void) =>
      originalSetTimeout(fn, 0)) as typeof globalThis.setTimeout;

  globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    return Promise.resolve(handler(url));
  };
  return () => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  };
}

Deno.test("fetchMediaStream - permanent getFile refusal returns null (no attachment, event still syncs)", async () => {
  // The Bot API rejects an oversized file with 200 + ok:false, not an HTTP error.
  const restore = stubFetch((url) => {
    if (url.includes("/getFile")) {
      return new Response(
        JSON.stringify({ ok: false, description: "file is too big" }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected call: ${url}`);
  });

  try {
    const adapter = new TelegramAdapter("secret", "bot-token");
    const stream = await adapter.fetchMediaStream("big_file_id");
    assertEquals(stream, null);
  } finally {
    restore();
  }
});

Deno.test("fetchMediaStream - transient getFile status throws (row fails, retry redoes transfer)", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("/getFile")) {
      return new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
      });
    }
    throw new Error(`unexpected call: ${url}`);
  });

  try {
    const adapter = new TelegramAdapter("secret", "bot-token");
    await assertRejects(
      () => adapter.fetchMediaStream("rate_limited_id"),
      Error,
      "getFile failed after retries",
    );
  } finally {
    restore();
  }
});

Deno.test("fetchMediaStream - transient download status throws after a successful getFile", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("/getFile")) {
      return new Response(
        JSON.stringify({ ok: true, result: { file_path: "documents/x.pdf" } }),
        { status: 200 },
      );
    }
    if (url.includes("/file/bot")) {
      return new Response(null, { status: 503 });
    }
    throw new Error(`unexpected call: ${url}`);
  });

  try {
    const adapter = new TelegramAdapter("secret", "bot-token");
    await assertRejects(
      () => adapter.fetchMediaStream("ok_file_id"),
      Error,
      "media download failed after retries",
    );
  } finally {
    restore();
  }
});

Deno.test("fetchMediaStream - happy path returns the response body stream", async () => {
  const restore = stubFetch((url) => {
    if (url.includes("/getFile")) {
      return new Response(
        JSON.stringify({ ok: true, result: { file_path: "documents/x.pdf" } }),
        { status: 200 },
      );
    }
    if (url.includes("/file/bot")) {
      return new Response("file bytes", { status: 200 });
    }
    throw new Error(`unexpected call: ${url}`);
  });

  try {
    const adapter = new TelegramAdapter("secret", "bot-token");
    const stream = await adapter.fetchMediaStream("ok_file_id");
    assertEquals(stream instanceof ReadableStream, true);
    await stream?.cancel();
  } finally {
    restore();
  }
});
