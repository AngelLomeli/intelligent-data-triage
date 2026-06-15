# Engineering & Code Style Conventions

## 1. Deno & Supabase Edge Runtime
*   **Explicit Extensions:** All local imports must use explicit `.ts` extensions. No naked folder or file imports.
    *   *Good:* `import { crm } from "./services/hubspot.ts";`
    *   *Bad:* `import { crm } from "./services/hubspot";`
*   **Dependency Isolation:** Rely strictly on the imports mapped in `deno.json`. Do not introduce arbitrary external URLs or third-party CDNs unless specified in core context.

## 2. TypeScript & Type Safety
*   **Strict Typing:** Zero usage of `any`. If a structural type is volatile or unknown (e.g., catching errors, unparsed webhooks), default to `unknown` and assert types via Type Guards or explicit interfaces.
*   **Return Signatures:** Every exported function must declare explicit return types. Do not let the compiler infer architectural boundaries.

## 3. Asynchronous & Stateless Execution
*   **Zero Side-Effects:** Service modules must remain completely stateless. Pass database clients, secrets, and configuration explicitly through function arguments.
*   **Background Management:** Always return early responses to the client where appropriate, wrapping asynchronous downstream operations tightly in `EdgeRuntime.waitUntil()`.

## 4. Error Handling Boundaries
*   **No Silent Failures:** Wrap network requests and database updates in descriptive `try/catch` blocks that log explicit failure telemetry before throwing or resolving to a safe fallback state.
*   **Contextual Logs:** Prefix runtime errors with structural tags (e.g., `[Error] [HubSpot Sync]`) to simplify log ingestion profiling.

## 5. Configuration & Environment Isolation
*   **No Inline Environment Reads:** Do not call `Deno.env.get()` inside deep service layers (e.g., inside `hubspot.ts` or `openai.ts`). 
*   **Centralized Injection:** All environment keys, endpoints, and secrets must be read once inside `index.ts` and passed explicitly as a configuration object to downstream modules. This preserves local testability without needing a mock environment state.

## 6. Telemetry & Console Standards
*   **Unified Prefix Layout:** Avoid generic `console.log()` statements. Every structural log entry must adhere to this exact structural string layout:
    *   `[Info] [Context_Service] Action descriptives or payload traces.`
    *   `[Error] [Context_Service] Exception message | Error stack string.`
*   **Payload Sanitization:** Never log raw access tokens, service keys, or unredacted authentication strings.

## 7. Testing-Ready Code Architecture
*   **Pure Logic Separation:** Keep core parsing, extraction formatting, and payload transformations inside pure functions that do not perform network side-effects.
*   **Export for Mocking:** Export internal helper logic explicitly so that Deno's native unit testing framework (`Deno.test`) can target and mock them cleanly without executing real `fetch` hooks.
