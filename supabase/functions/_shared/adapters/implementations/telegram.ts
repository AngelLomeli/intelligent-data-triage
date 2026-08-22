import type { NormalizationResult, SourceAdapter } from "../types.ts";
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
  media_group_id?: string;
  photo?: Array<
    { file_id: string; file_size?: number; width?: number; height?: number }
  >;
  document?: TelegramFile;
  video?: TelegramFile;
  voice?: TelegramFile;
  audio?: TelegramFile;
  animation?: TelegramFile;
  video_note?: TelegramFile;
}

export interface TelegramFile {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramWebhookPayload {
  /**
   * Present on every Update object Telegram sends, and stable across
   * redelivery of the same update. That makes it the only identity available
   * for updates that carry no message — a callback_query or a my_chat_member
   * has no message_id to key the idempotency constraint on.
   */
  update_id?: number | string;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  [key: string]: unknown;
}

/**
 * Non-photo attachments, in the order they are checked. Telegram nests each
 * under its own key with the same `file_id` shape, so coverage is a list, not
 * a branch per type. `photo` is handled separately because it arrives as an
 * array of resolutions rather than a single object.
 */
const MEDIA_KEYS = [
  "document",
  "video",
  "voice",
  "audio",
  "animation",
  "video_note",
] as const;

/**
 * Update types this adapter recognizes but cannot turn into a work item. Listed
 * explicitly so an unrecognized key is still reported by name rather than
 * flattened into a single "other" bucket -- the point of persisting these is to
 * learn which ones are worth supporting.
 */
const KNOWN_UPDATE_KEYS = [
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "callback_query",
  "inline_query",
  "chosen_inline_result",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
  "poll",
  "poll_answer",
  "message_reaction",
  "message_reaction_count",
  "shipping_query",
  "pre_checkout_query",
] as const;

/** Cap on the body stored for an unsupported update. */
const UNSUPPORTED_PAYLOAD_CAP = 4096;

export class TelegramAdapter implements SourceAdapter {
  private webhookSecret: string;
  private botToken: string;
  private allowedChatIds: Set<string>;

  /**
   * @param allowedChatIds Chats this bot will accept traffic from. **Empty means
   * open**, which is the pre-existing behavior and keeps upgrades from silently
   * breaking a working deployment. Authentication proves a request came from
   * Telegram; it says nothing about whether a given sender may spend OpenAI
   * budget, and an open bot in a public group has no other bound on either
   * extraction spend or table growth.
   */
  constructor(
    webhookSecret: string,
    botToken: string,
    allowedChatIds: readonly string[] = [],
  ) {
    this.webhookSecret = webhookSecret;
    this.botToken = botToken;
    this.allowedChatIds = new Set(allowedChatIds);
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

  /**
   * Identifies which update type a body carries, for the telemetry that
   * decides what to support next. Returns the first recognized key, or the
   * first non-`update_id` key so an update type newer than this list is still
   * named rather than lumped into "other".
   */
  private static describeUpdate(payload: TelegramWebhookPayload): string {
    for (const key of KNOWN_UPDATE_KEYS) {
      if (payload[key]) return key;
    }
    const unknown = Object.keys(payload).find((k) => k !== "update_id");
    return unknown ?? "empty_update";
  }

  // Nothing to await here: the body arrives whole and parses in-process. The
  // contract stays async so an adapter needing I/O to normalize can implement it.
  // deno-lint-ignore require-await
  async normalizePayload(rawBody: string): Promise<NormalizationResult> {
    if (!rawBody) {
      logger({
        level: "info",
        service: "TelegramAdapter",
        message: "Empty request encountered. Ignore.",
      });
      return { kind: "discard", reason: "empty_body" };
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
      return { kind: "discard", reason: "unparseable_body" };
    }

    if (typeof payload !== "object" || payload === null) {
      return { kind: "discard", reason: "unparseable_body" };
    }

    const message = payload.message;

    // The allowlist gates before anything is persisted, not after. Once every
    // update becomes a row, an open bot facing a public group is unbounded
    // table growth as well as unbounded extraction spend -- persisting hostile
    // traffic to make it observable would hand an attacker the write amplifier.
    //
    // Note the deliberate consequence: only `message` carries a chat we can
    // read, so once an allowlist is configured a message-less update
    // (callback_query, my_chat_member, poll_answer) has no verifiable origin
    // and is refused rather than recorded. That is fail-closed on purpose --
    // the cost is that enabling the allowlist narrows what
    // inbox_unsupported_summary can see to message-shaped traffic.
    const channelId = message?.chat?.id ?? null;
    if (this.allowedChatIds.size > 0) {
      const asString = channelId === null ? null : channelId.toString();
      if (!asString || !this.allowedChatIds.has(asString)) {
        logger({
          level: "warn",
          service: "TelegramAdapter",
          message: "Update refused: chat is not on the allowlist.",
          context: { channelId: asString },
        });
        return { kind: "discard", reason: "chat_not_allowlisted" };
      }
    }

    // Identity for an update carrying no message. Telegram guarantees
    // update_id on every Update and reuses it on redelivery, so this keeps the
    // (channel, message) idempotency constraint meaningful for rows that have
    // no message_id of their own. The `update:` prefix cannot collide with a
    // real message_id, which is always numeric.
    const updateId = payload.update_id;
    const unsupported = (reason: string): NormalizationResult => {
      if (updateId === undefined || updateId === null) {
        // Without a stable key a retry would insert a second row on every
        // redelivery, so this is the one recognized-but-unrecordable case.
        logger({
          level: "warn",
          service: "TelegramAdapter",
          message: "Unsupported update carries no update_id; cannot record it.",
          context: { reason },
        });
        return { kind: "discard", reason: "unsupported_without_update_id" };
      }
      return {
        kind: "record",
        reason,
        event: {
          source_actor_id: "unknown",
          source_channel_id: channelId === null ? "unknown" : `${channelId}`,
          source_message_id: `update:${updateId}`,
          source_actor_name: "unknown",
          raw_payload: rawBody.slice(0, UNSUPPORTED_PAYLOAD_CAP),
          source_media_ref: null,
        },
      };
    };

    if (!message) {
      return unsupported(
        `unsupported_update_type:${TelegramAdapter.describeUpdate(payload)}`,
      );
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
      return unsupported("malformed_message_identity");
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

    // Photo first: it arrives as an array of resolutions and the last entry is
    // the largest. Everything else is a single object under its own key, so a
    // video or voice note is now carried rather than dropped -- previously
    // source_media_ref was only ever set from photo/document, so a captioned
    // video synced its text to the CRM and lost the video with no log line.
    let source_media_ref: string | null = null;
    let mediaFileName: string | null = null;
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      const lastPhoto = message.photo[message.photo.length - 1];
      if (typeof lastPhoto?.file_id === "string") {
        source_media_ref = lastPhoto.file_id;
      }
    } else {
      for (const key of MEDIA_KEYS) {
        const candidate = message[key];
        if (candidate && typeof candidate.file_id === "string") {
          source_media_ref = candidate.file_id;
          mediaFileName = typeof candidate.file_name === "string"
            ? candidate.file_name
            : null;
          break;
        }
      }
    }

    const humanText = text || caption;

    // Neither words nor an attachment: a sticker, a location, a poll, or a
    // service message like a member joining. Recognized, but there is nothing
    // to enrich, so it becomes a terminal row rather than a silent 200.
    if (!humanText && !source_media_ref) {
      return unsupported("unsupported_message_content");
    }

    // The marker gives the cognitive layer context that words alone would not
    // carry -- but only when there are words. A media-only message keeps an
    // empty raw_payload, which is the signal the worker uses to skip extraction
    // entirely instead of paying for a request whose whole input is a marker.
    let raw_payload = "";
    if (humanText) {
      raw_payload = source_media_ref
        ? (mediaFileName
          ? `[MEDIA ATTACHED: ${mediaFileName}] ${humanText}`
          : `[MEDIA ATTACHED] ${humanText}`).trim()
        : humanText;
    }

    return {
      kind: "process",
      event: {
        source_actor_id,
        source_channel_id,
        source_message_id,
        source_actor_name,
        raw_payload,
        source_media_ref,
      },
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
