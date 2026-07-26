import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./database.types.ts";

export function getSupabaseAdmin(
  url: string,
  key: string,
): SupabaseClient<Database> {
  return createClient<Database>(url, key);
}

export const DB_TIMEOUT_ERROR = "DB_TIMEOUT";
export const PG_UNIQUE_VIOLATION = "23505";

/**
 * Constant-time string comparison for webhook secrets. A plain `===` returns
 * at the first differing character, letting an attacker probe a secret
 * byte-by-byte via response timing. Only the length check short-circuits;
 * length is not considered sensitive here.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);

  if (aBytes.length !== bBytes.length) return false;

  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

export type LogLevel = "info" | "warn" | "error";

export type LogPayload = {
  level: LogLevel;
  service: string;
  message: string;
  context?: Record<string, unknown>;
};

export function logger(payload: LogPayload) {
  const serialized = JSON.stringify(payload);
  switch (payload.level) {
    case "info":
      console.log(serialized);
      break;
    case "warn":
      console.warn(serialized);
      break;
    case "error":
      console.error(serialized);
      break;
  }
}

export async function withTimeout<T>(
  promise: PromiseLike<T>,
  timeoutMs: number,
  controller?: AbortController,
): Promise<T> {
  let timerId: number | NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      // Abort the losing branch's in-flight I/O. Without this, the abandoned
      // promise keeps running in the warm isolate and can write row state
      // long after the batch handler already marked the row failed.
      controller?.abort();
      reject(new Error(DB_TIMEOUT_ERROR));
    }, timeoutMs);
  });

  // A PostgREST query builder is a bare thenable whose then() starts a fresh
  // HTTP request on every subscription, so subscribe to the input exactly once
  // and share that native promise between the swallow and the race.
  const wrapped = Promise.resolve(promise);

  try {
    wrapped.catch(() => {}); // Swallow late rejections
    return await Promise.race([wrapped, timeoutPromise]);
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Strips the query string and masks Telegram-style `/bot<token>` path
 * segments so a credential embedded in a URL can never reach the logs.
 */
export function redactUrl(url: string): string {
  return url.split("?")[0].replace(/\/bot[^/]+/g, "/bot<redacted>");
}

export async function fetchWithRetry(
  url: string,
  options?: RequestInit,
  maxRetries: number = 3,
): Promise<Response> {
  let attempt = 0;

  while (true) {
    let response: Response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      // An abort is a deliberate cancellation, not a transient failure:
      // surface it instead of converting it into a retryable 503.
      if (options?.signal?.aborted) throw error;
      // Treat network layer exceptions (e.g. DNS failure) as transient 503s
      // to trigger backoff. A real Response object so callers can safely use
      // .ok, .headers, .text(), etc. on the exhausted-retries return value.
      response = new Response(null, {
        status: 503,
        statusText: "Network Error (synthesized by fetchWithRetry)",
      });
    }

    // Retry on 429 Too Many Requests or 5xx Server Errors
    if (response.status !== 429 && response.status < 500) {
      return response;
    }
    if (attempt === maxRetries) {
      return response;
    }

    attempt++;
    const baseDelay = 1000 * Math.pow(2, attempt - 1);
    const jitter = Math.random() * 1000;
    const delay = baseDelay + jitter;

    logger({
      level: "warn",
      service: "Shared_Utils",
      message: `HTTP ${response.status} from ${redactUrl(url)}. Retrying in ${
        Math.round(delay)
      }ms... (Attempt ${attempt}/${maxRetries})`,
    });
    // The backoff sleep must be cancellable: once the caller's AbortController
    // fires, sleeping on retries would silently eat the timeout budget the
    // abort exists to protect.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    if (options?.signal?.aborted) return response;
  }
}
