import type { NormalizedEvent, SourceAdapter } from "../types.ts";
import JSONBig from "json-bigint";
import { fetchWithRetry, logger, timingSafeEqual } from "$shared/utils.ts";

/**
 * Splits media failures into the two cases that deserve opposite handling.
 *
 * Transient (429, 5xx): throw once `fetchWithRetry` has exhausted its backoff.
 * The worker marks the row failed and the bounded retry redoes only the media
 * transfer, since the extraction is already cached. Returning null here is what
 * previously let a rate limit destroy an attachment permanently and silently.
 *
 * Permanent (4xx, or an `ok: false` payload — most often the Bot API's 20 MB
 * getFile ceiling): return null so the event still reaches the CRM without its
 * attachment. Failing the row instead would burn the retry budget on a transfer
 * that can never succeed and strand the lead itself.
 */
function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

const JSONBigSafe = JSONBig({ storeAsString: true });

// Telegram Typings
export interface TelegramMessage {
  message_id: string | number;
  from?: {
    id: string | number;
    is_bot: boolean;
    first_name: string;
    last_name?: string;
    username?: string;
    language_code?: string;
  };
  chat: {
    id: string | number;
    type: string;
  };
  date: number;
  text?: string;
  caption?: string;
  photo?: Array<
    { file_id: string; file_size?: number; width?: number; height?: number }
  >;
  document?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
  };
}

export interface TelegramWebhookPayload {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
}

export class TelegramAdapter implements SourceAdapter {
  private webhookSecret: string;
  private botToken: string;

  constructor(webhookSecret: string, botToken: string) {
    this.webhookSecret = webhookSecret;
    this.botToken = botToken;
  }

  authenticate(req: Request): boolean | Response {
    const telegramToken = req.headers.get("x-telegram-bot-api-secret-token");

    // In production, we require the secret token.
    if (telegramToken && timingSafeEqual(telegramToken, this.webhookSecret)) {
      return true;
    }

    // Local development fallback (if no token provided by local proxy)
    const env = Deno.env.get("ENVIRONMENT") ?? "development";
    if (env !== "production" && !telegramToken) {
      const bearer = req.headers.get("authorization")?.replace("Bearer ", "") ??
        null;
      if (bearer && timingSafeEqual(bearer, this.webhookSecret)) return true;
    }

    logger({
      level: "warn",
      service: "TelegramAdapter",
      message: "Unauthorized webhook attempt rejected.",
    });

    return new Response(JSON.stringify({ error: "Access Denied" }), {
      status: 401,
    });
  }

  // Nothing to await here: the body arrives whole and parses in-process. The
  // contract stays async so an adapter needing I/O to normalize can implement it.
  // deno-lint-ignore require-await
  async normalizePayload(rawBody: string): Promise<NormalizedEvent | null> {
    if (!rawBody) {
      logger({
        level: "info",
        service: "TelegramAdapter",
        message: "Empty request encountered. Ignore.",
      });
      return null;
    }

    let payload: TelegramWebhookPayload;
    try {
      payload = JSONBigSafe.parse(rawBody);
    } catch (err: unknown) {
      const errorInstance = err instanceof Error
        ? err
        : new Error("Unknown payload parse error");
      logger({
        level: "error",
        service: "TelegramAdapter",
        message: errorInstance.message,
        context: { stack: errorInstance.stack },
      });
      return null;
    }

    const message = payload.message;
    if (
      !message ||
      (!message.text && !message.caption && !message.photo && !message.document)
    ) {
      return null;
    }

    const isStringOrNumber = (val: unknown): boolean =>
      typeof val === "string" || typeof val === "number";

    if (
      !isStringOrNumber(message.message_id) ||
      !isStringOrNumber(message.from?.id) || !isStringOrNumber(message.chat?.id)
    ) {
      logger({
        level: "error",
        service: "TelegramAdapter",
        message: "Missing required Telegram message identity fields.",
      });
      return null;
    }

    const source_actor_id = message.from!.id.toString();
    const source_channel_id = message.chat!.id.toString();
    const source_message_id = message.message_id.toString();

    // The parse result is untyped at runtime, so content fields get the same
    // treatment as the identity fields above: check, don't assert. Wrong-typed
    // content degrades to empty/absent rather than corrupting the row.
    const text = typeof message.text === "string" ? message.text : "";
    const caption = typeof message.caption === "string" ? message.caption : "";
    const username = typeof message.from!.username === "string"
      ? message.from!.username
      : "";
    const nativeName = [message.from!.first_name, message.from!.last_name]
      .filter((part): part is string =>
        typeof part === "string" && part.length > 0
      ).join(" ");
    // `??` was wrong twice here: `nativeName` is always a string, so the
    // unknown-user fallback was unreachable, and an empty username/name slid
    // through. `||` treats empty as absent.
    const source_actor_name = username || nativeName ||
      `unknown_user_${source_actor_id}`;

    let source_media_ref: string | null = null;
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const lastPhoto = message.photo[message.photo.length - 1];
      if (typeof lastPhoto?.file_id === "string") {
        source_media_ref = lastPhoto.file_id;
      }
    } else if (
      message.document && typeof message.document.file_id === "string"
    ) {
      source_media_ref = message.document.file_id;
    }

    let raw_payload = text || caption;
    if (source_media_ref) {
      if (typeof message.document?.file_name === "string") {
        raw_payload =
          `[MEDIA ATTACHED: ${message.document.file_name}] ${raw_payload}`
            .trim();
      } else {
        raw_payload = `[MEDIA ATTACHED] ${raw_payload}`.trim();
      }
    }

    return {
      source_actor_id,
      source_channel_id,
      source_message_id,
      source_actor_name,
      raw_payload,
      source_media_ref,
    };
  }

  async fetchMediaStream(
    mediaRef: string,
    signal?: AbortSignal,
  ): Promise<ReadableStream | null> {
    if (!this.botToken) {
      logger({
        level: "warn",
        service: "TelegramAdapter",
        message:
          `Skipping attachment ${mediaRef} because bot token is missing.`,
      });
      return null;
    }

    // mediaRef originates in the webhook payload; encode it so a crafted
    // value cannot inject extra query parameters into a token-bearing URL.
    const getFileRes = await fetchWithRetry(
      `https://api.telegram.org/bot${this.botToken}/getFile?file_id=${
        encodeURIComponent(mediaRef)
      }`,
      { signal },
    );

    if (!getFileRes.ok) {
      if (isTransientStatus(getFileRes.status)) {
        throw new Error(
          `Telegram getFile failed after retries (HTTP ${getFileRes.status})`,
        );
      }
      logger({
        level: "warn",
        service: "TelegramAdapter",
        message:
          `Telegram rejected getFile for ${mediaRef} (HTTP ${getFileRes.status}). Syncing without the attachment.`,
      });
      return null;
    }

    const getFileData: {
      ok?: boolean;
      result?: { file_path?: unknown };
      description?: unknown;
    } = await getFileRes.json();

    if (
      !getFileData.ok || typeof getFileData.result?.file_path !== "string"
    ) {
      // Reached only for permanent API-level refusals; transient ones are
      // 429/5xx and were handled above.
      logger({
        level: "warn",
        service: "TelegramAdapter",
        message:
          `Telegram declined to serve ${mediaRef}. Syncing without the attachment.`,
        context: { description: getFileData.description },
      });
      return null;
    }

    const filePath = getFileData.result.file_path;
    const downloadRes = await fetchWithRetry(
      `https://api.telegram.org/file/bot${this.botToken}/${filePath}`,
      { signal },
    );

    if (!downloadRes.ok) {
      if (isTransientStatus(downloadRes.status)) {
        throw new Error(
          `Telegram media download failed after retries (HTTP ${downloadRes.status})`,
        );
      }
      logger({
        level: "warn",
        service: "TelegramAdapter",
        message:
          `Telegram rejected the media download for ${mediaRef} (HTTP ${downloadRes.status}). Syncing without the attachment.`,
      });
      return null;
    }

    if (!downloadRes.body) {
      throw new Error("Failed to open stream from Telegram");
    }
    return downloadRes.body;
  }
}
