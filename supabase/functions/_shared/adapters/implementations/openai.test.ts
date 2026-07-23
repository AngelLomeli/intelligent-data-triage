import { assertEquals, assertRejects } from "@std/assert";
import { OpenAIAdapter } from "./openai.ts";

// Contract tests for the exact OpenAI SDK surface the adapter depends on:
// responses.create, the output_text accessor, and OpenAI.APIError + its .code
// property. They stub globalThis.fetch so the SDK's request building and
// response/error parsing run for real while nothing leaves the process, which
// keeps them in the offline unit tier. The point is drift detection: a future
// SDK bump that changes any of these surfaces fails here, fast, instead of
// surfacing as a production extraction failure.

const VALID_EXTRACTION = {
  triage_category: "sales_lead",
  urgency: "high",
  lead_pain_point: "Needs a cloud migration",
  confidence_score: 0.9,
  extracted_entities: {
    estimated_budget: 50000,
    estimated_timeline: "ASAP",
    company_name: "Acme",
    technical_tags: ["aws"],
    project_type: "cloud_architecture",
    is_recurring_revenue: true,
  },
};

// A Responses API payload whose output_text accessor resolves to `extraction`.
function responsesPayload(extraction: unknown): string {
  return JSON.stringify({
    id: "resp_mock",
    object: "response",
    created_at: 0,
    status: "completed",
    model: "gpt-5.4-mini",
    error: null,
    incomplete_details: null,
    output: [{
      id: "msg_mock",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{
        type: "output_text",
        text: JSON.stringify(extraction),
        annotations: [],
      }],
    }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

// A fresh Response per call (a Response body can only be read once, and the SDK
// may read more than once across its own handling).
function stubFetch(makeResponse: () => Response): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.resolve(makeResponse());
  return () => {
    globalThis.fetch = originalFetch;
  };
}

Deno.test("OpenAIAdapter.extract - parses output_text into a LeadExtraction", async () => {
  const restore = stubFetch(() =>
    new Response(responsesPayload(VALID_EXTRACTION), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  );
  try {
    const result = await new OpenAIAdapter("test-key").extract(
      "We need an AWS migration, budget ~50k, ASAP.",
    );
    assertEquals(result.triage_category, "sales_lead");
    assertEquals(result.confidence_score, 0.9);
    assertEquals(result.extracted_entities.company_name, "Acme");
  } finally {
    restore();
  }
});

Deno.test("OpenAIAdapter.extract - throws when the model returns no output_text", async () => {
  // A completed response carrying no output_text part -> output_text is empty.
  const emptyPayload = JSON.stringify({
    id: "resp_mock",
    object: "response",
    created_at: 0,
    status: "completed",
    model: "gpt-5.4-mini",
    error: null,
    incomplete_details: null,
    output: [],
    usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
  });
  const restore = stubFetch(() =>
    new Response(emptyPayload, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  );
  try {
    await assertRejects(
      () => new OpenAIAdapter("test-key").extract("hello"),
      Error,
      "OpenAI returned empty content",
    );
  } finally {
    restore();
  }
});

// The two error codes the adapter treats as "discard this event, don't retry"
// must be recognized on an OpenAI.APIError. This is the poison-pill path.
for (const code of ["content_policy_violation", "context_length_exceeded"]) {
  Deno.test(`OpenAIAdapter.extract - maps APIError code '${code}' to IGNORE_EVENT`, async () => {
    const restore = stubFetch(() =>
      new Response(
        JSON.stringify({
          error: { message: "blocked", code, type: "invalid_request_error" },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      )
    );
    try {
      await assertRejects(
        () => new OpenAIAdapter("test-key").extract("poison input"),
        Error,
        "IGNORE_EVENT",
      );
    } finally {
      restore();
    }
  });
}

Deno.test("OpenAIAdapter.extract - rethrows other API errors without IGNORE_EVENT", async () => {
  // A 400 with a code outside the ignore set is a real failure the row should
  // retry, not silently discard. (400 is not retried by the SDK, so no backoff.)
  const restore = stubFetch(() =>
    new Response(
      JSON.stringify({
        error: {
          message: "bad request",
          code: "invalid_request_error",
          type: "invalid_request_error",
        },
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    )
  );
  try {
    const error = await assertRejects(
      () => new OpenAIAdapter("test-key").extract("x"),
      Error,
    );
    assertEquals(
      error.message.includes("IGNORE_EVENT"),
      false,
      "a non-ignorable API error must propagate as a real failure, not IGNORE_EVENT",
    );
  } finally {
    restore();
  }
});
