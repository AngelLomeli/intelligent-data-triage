import { assertEquals } from "@std/assert";
import AppRouter from "./index.ts";

function setupTestEnvironment() {
  const originalSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET");
  const originalUrl = Deno.env.get("SUPABASE_URL");
  const originalServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", "expected-test-secret");
  Deno.env.set("SUPABASE_URL", "https://mock-project.supabase.co");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "mock-service-role-key");

  const originalFetch = globalThis.fetch;

  return function teardown() {
    globalThis.fetch = originalFetch;
    if (originalSecret) {
      Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", originalSecret);
    } else Deno.env.delete("TELEGRAM_BOT_WEBHOOK_SECRET");

    if (originalUrl) Deno.env.set("SUPABASE_URL", originalUrl);
    else Deno.env.delete("SUPABASE_URL");

    if (originalServiceKey) {
      Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", originalServiceKey);
    } else Deno.env.delete("SUPABASE_SERVICE_ROLE_KEY");
  };
}

/**
 * Intercepts the PostgREST insert so a test can assert what the boundary chose
 * to persist — including, for the allowlist cases, that it persisted nothing.
 */
function interceptInserts() {
  const originalFetch = globalThis.fetch;
  const inserts: Record<string, unknown>[] = [];

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("/rest/v1/inbox_events")) {
      if (init?.body) inserts.push(JSON.parse(init.body as string));
      return Promise.resolve(
        new Response(JSON.stringify({ id: "mock-uuid-123" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }
    return originalFetch(input, init);
  };

  return {
    inserts,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

function telegramRequest(body: string): Request {
  return new Request("http://localhost/ingest-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "expected-test-secret",
    },
    body,
  });
}

Deno.test("Ingest Router - Rejects Unauthorized Webhook", async (): Promise<void> => {
  const originalSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET");
  Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", "expected-test-secret");

  const request = new Request("http://localhost/ingest-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "wrong-secret",
    },
    body: JSON.stringify({ message: { text: "Hello" } }),
  });

  try {
    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 401);
  } finally {
    if (originalSecret) {
      Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", originalSecret);
    } else Deno.env.delete("TELEGRAM_BOT_WEBHOOK_SECRET");
  }
});

// --- Boundary 2: The Memory Perimeter ---
Deno.test("Ingest Router - Rejects Bloated Payloads", async (): Promise<void> => {
  const originalSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET");
  Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", "expected-test-secret");

  const request = new Request("http://localhost/ingest-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "expected-test-secret",
      "content-length": "6000000", // > 5MB
    },
    body: "fake-body", // The parser should never reach this
  });

  try {
    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 413);
  } finally {
    if (originalSecret) {
      Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", originalSecret);
    } else Deno.env.delete("TELEGRAM_BOT_WEBHOOK_SECRET");
  }
});

Deno.test("Ingest Router - Rejects Oversized Chunked Body (no Content-Length)", async (): Promise<void> => {
  const originalSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET");
  Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", "expected-test-secret");

  // A streamed body carries no Content-Length, so it bypasses the fast-path
  // header check and must be stopped by the streamed byte cap. Emit up to 7 x
  // 1 MiB chunks (> 5 MiB); the cap should abort partway rather than buffer it.
  const oneMiB = new Uint8Array(1024 * 1024);
  let chunksSent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunksSent >= 7) {
        controller.close();
        return;
      }
      controller.enqueue(oneMiB);
      chunksSent++;
    },
  });

  // `duplex: "half"` is required for a streaming request body but is not in
  // Deno's RequestInit type yet, so widen the type locally.
  const init: RequestInit & { duplex: "half" } = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "expected-test-secret",
    },
    body,
    duplex: "half",
  };
  const request = new Request("http://localhost/ingest-webhook", init);

  try {
    assertEquals(request.headers.get("content-length"), null);
    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 413);
  } finally {
    if (originalSecret) {
      Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", originalSecret);
    } else Deno.env.delete("TELEGRAM_BOT_WEBHOOK_SECRET");
  }
});

// --- Boundary 3: The Data Precision Perimeter (The BigInt Defense) ---
Deno.test("Ingest Router - Safely Coerces 64-bit Identifiers", async (): Promise<void> => {
  const teardown = setupTestEnvironment();

  const massiveId = "9007199254740999";
  const rawPayload =
    `{"message": {"message_id": 101, "text": "Test", "from": {"id": ${massiveId}, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  const originalFetch = globalThis.fetch;
  let interceptedInsertPayload: Record<string, unknown> | null = null;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("/rest/v1/inbox_events")) {
      if (init?.body) {
        interceptedInsertPayload = JSON.parse(init.body as string);
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "mock-uuid-123" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    return originalFetch(input, init);
  };

  try {
    const request = new Request("http://localhost/ingest-webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-telegram-bot-api-secret-token": "expected-test-secret",
      },
      body: rawPayload,
    });

    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 200);
    assertEquals(interceptedInsertPayload!.source_actor_id, massiveId);
  } finally {
    globalThis.fetch = originalFetch;
    teardown();
  }
});

Deno.test("Ingest Router - Correctly parses 32-bit IDs", async (): Promise<void> => {
  const teardown = setupTestEnvironment();

  const tinyId = "93";
  const rawPayload =
    `{"message": {"message_id": 101, "text": "Test", "from": {"id": ${tinyId}, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  let interceptedInsertPayload: Record<string, unknown> | null = null;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("/rest/v1/inbox_events")) {
      if (init?.body) {
        interceptedInsertPayload = JSON.parse(init.body as string);
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "mock-uuid-123" }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        }),
      );
    }

    return originalFetch(input, init);
  };

  try {
    const request = new Request("http://localhost/ingest-webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-telegram-bot-api-secret-token": "expected-test-secret",
      },
      body: rawPayload,
    });

    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 200);
    assertEquals(interceptedInsertPayload!.source_actor_id, tinyId);
  } finally {
    globalThis.fetch = originalFetch;
    teardown();
  }
});

// --- Boundary 4: Ingest accountability ---
//
// An update this adapter cannot turn into a work item used to get HTTP 200 and
// no row, which made the loss both unmeasurable and unrecoverable. These pin
// the replacement: recognized-but-unprocessable updates become terminal rows.

Deno.test("Ingest Router - Records Edited Messages as Unsupported", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  const rawPayload =
    `{"update_id": 55501, "edited_message": {"message_id": 101, "text": "Test", "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);

    const row = intercept.inserts[0];
    assertEquals(row.sync_status, "unsupported");
    assertEquals(row.sync_error_log, "unsupported_update_type:edited_message");
    // update_id, not message_id: an edit carries the id of the message it
    // edits, so keying on that would collide with the original row.
    assertEquals(row.source_message_id, "update:55501");
    assertEquals(row.source_channel_id, "unknown");
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Records an Unknown Update Type by Name", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  const rawPayload =
    `{"update_id": 55502, "callback_query": {"id": "abc", "data": "clicked"}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);

    const row = intercept.inserts[0];
    assertEquals(row.sync_status, "unsupported");
    // Named, not bucketed as "other" — the whole point of persisting these is
    // to rank which update types are worth supporting next.
    assertEquals(row.sync_error_log, "unsupported_update_type:callback_query");
    assertEquals(row.raw_payload, rawPayload);
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Records a Message With Neither Text Nor Media", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  // A sticker: a real message, but nothing this pipeline can enrich.
  const rawPayload =
    `{"update_id": 55503, "message": {"message_id": 102, "sticker": {"file_id": "CAACAg"}, "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);
    assertEquals(intercept.inserts[0].sync_status, "unsupported");
    assertEquals(
      intercept.inserts[0].sync_error_log,
      "unsupported_message_content",
    );
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Discards an Unsupported Update With No update_id", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  // Without update_id there is no stable idempotency key, so a redelivery
  // would insert a second row every time. Discarding is the honest outcome —
  // and it is the only recognized-but-unrecordable case.
  const rawPayload = `{"callback_query": {"id": "abc", "data": "clicked"}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 0);
    const data = await response.json();
    assertEquals(data.note, "Discarded: unsupported_without_update_id");
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Carries Media Types Beyond Photo and Document", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  // A captioned video previously synced its caption to the CRM and dropped the
  // video with no log line, because source_media_ref was only ever set from
  // photo or document.
  const rawPayload =
    `{"update_id": 55504, "message": {"message_id": 103, "caption": "Here is the brief", "video": {"file_id": "VID_123", "file_name": "brief.mp4"}, "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);

    const row = intercept.inserts[0];
    assertEquals(row.sync_status, "pending");
    assertEquals(row.source_media_ref, "VID_123");
    assertEquals(
      row.raw_payload,
      "[MEDIA ATTACHED: brief.mp4] Here is the brief",
    );
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Media Without a Caption Persists With Empty Text", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();

  const rawPayload =
    `{"update_id": 55505, "message": {"message_id": 104, "voice": {"file_id": "VOICE_9"}, "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);

    const row = intercept.inserts[0];
    // Actionable — the attachment is worth transferring — but with no words in
    // it. The empty raw_payload is the signal the worker reads to skip a
    // cognitive call whose entire input would be a marker.
    assertEquals(row.sync_status, "pending");
    assertEquals(row.source_media_ref, "VOICE_9");
    assertEquals(row.raw_payload, "");
  } finally {
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Allowlist Refuses an Unlisted Chat Before Persisting", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();
  Deno.env.set("TELEGRAM_ALLOWED_CHAT_IDS", "999, 1000");

  const rawPayload =
    `{"update_id": 55506, "message": {"message_id": 105, "text": "spam", "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    // Nothing written. Persisting refused traffic to make it observable would
    // hand an attacker the write amplifier the allowlist exists to deny.
    assertEquals(intercept.inserts.length, 0);
    const data = await response.json();
    assertEquals(data.note, "Discarded: chat_not_allowlisted");
  } finally {
    Deno.env.delete("TELEGRAM_ALLOWED_CHAT_IDS");
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Allowlist Admits a Listed Chat", async (): Promise<void> => {
  const teardown = setupTestEnvironment();
  const intercept = interceptInserts();
  // Whitespace around entries is tolerated; operators paste these from a list.
  Deno.env.set("TELEGRAM_ALLOWED_CHAT_IDS", " 12345 ,999 ");

  const rawPayload =
    `{"update_id": 55507, "message": {"message_id": 106, "text": "real lead", "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  try {
    const response = await AppRouter.fetch(telegramRequest(rawPayload));
    assertEquals(response.status, 200);
    assertEquals(intercept.inserts.length, 1);
    assertEquals(intercept.inserts[0].sync_status, "pending");
  } finally {
    Deno.env.delete("TELEGRAM_ALLOWED_CHAT_IDS");
    intercept.restore();
    teardown();
  }
});

Deno.test("Ingest Router - Idempotency (Unique Constraint)", async (): Promise<void> => {
  const teardown = setupTestEnvironment();

  const rawPayload =
    `{"message": {"message_id": 101, "text": "Test", "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  const originalFetch = globalThis.fetch;

  globalThis.fetch = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;

    if (url.includes("/rest/v1/inbox_events")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            code: "23505",
            message: "duplicate key value violates unique constraint",
          }),
          {
            status: 409,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );
    }

    return originalFetch(input, init);
  };

  try {
    const request = new Request("http://localhost/ingest-webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-telegram-bot-api-secret-token": "expected-test-secret",
      },
      body: rawPayload,
    });

    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(data.note, "Duplicate accepted");
  } finally {
    globalThis.fetch = originalFetch;
    teardown();
  }
});
