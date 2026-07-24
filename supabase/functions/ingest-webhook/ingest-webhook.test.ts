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
    // Premise: a stream body has no Content-Length, so only the byte cap applies.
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
  const teardown = setupTestEnvironment(); // 1. Setup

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
  const teardown = setupTestEnvironment(); // 1. Use the unified setup!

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
    teardown(); // 2. Guarantee the environment is scrubbed clean
  }
});

Deno.test("Ingest Router - Ignores Edited Messages", async (): Promise<void> => {
  const originalSecret = Deno.env.get("TELEGRAM_BOT_WEBHOOK_SECRET");
  Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", "expected-test-secret");

  const rawPayload =
    `{"edited_message": {"message_id": 101, "text": "Test", "from": {"id": 123, "first_name": "TestUser"}, "chat": {"id": 12345}, "date": 1700000000}}`;

  const request = new Request("http://localhost/ingest-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-telegram-bot-api-secret-token": "expected-test-secret",
    },
    body: rawPayload,
  });

  try {
    const response = await AppRouter.fetch(request);
    assertEquals(response.status, 200);
    const data = await response.json();
    assertEquals(data.note, "Ignored event (unsupported or edited)");
  } finally {
    if (originalSecret) {
      Deno.env.set("TELEGRAM_BOT_WEBHOOK_SECRET", originalSecret);
    } else Deno.env.delete("TELEGRAM_BOT_WEBHOOK_SECRET");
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
      // Simulate Postgres unique constraint violation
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
