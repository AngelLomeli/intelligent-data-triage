import type { NormalizedEvent, SourceAdapter } from "../types.ts";
import JSONBig from "json-bigint";
import { logger, timingSafeEqual } from "$shared/utils.ts";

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

  async normalizePayload(req: Request): Promise<NormalizedEvent | null> {
    let payload: TelegramWebhookPayload;

    try {
      const rawText = await req.text();
      payload = JSONBigSafe.parse(rawText);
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
      // Ignore edited messages or unsupported types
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

    const nativeName = [message.from!.first_name, message.from!.last_name]
      .filter(Boolean).join(" ");
    const source_actor_name = message.from!.username ?? nativeName ??
      `unknown_user_${source_actor_id}`;

    let source_media_ref: string | null = null;
    if (message.photo && message.photo.length > 0) {
      source_media_ref = message.photo[message.photo.length - 1].file_id;
    } else if (message.document) {
      source_media_ref = message.document.file_id;
    }

    let raw_payload = message.text || message.caption || "";
    if (source_media_ref) {
      if (message.document?.file_name) {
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

    const getFileRes = await fetch(
      `https://api.telegram.org/bot${this.botToken}/getFile?file_id=${mediaRef}`,
      { signal },
    );
    const getFileData = await getFileRes.json();

    if (getFileData.ok && getFileData.result.file_path) {
      const filePath = getFileData.result.file_path;
      const downloadRes = await fetch(
        `https://api.telegram.org/file/bot${this.botToken}/${filePath}`,
        { signal },
      );

      if (!downloadRes.body) {
        throw new Error("Failed to open stream from Telegram");
      }
      return downloadRes.body;
    }

    return null;
  }
}
