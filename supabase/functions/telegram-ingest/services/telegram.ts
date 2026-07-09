export interface TelegramChat {
  id?: string | number;
}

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
  date: number; // Leave date as number (standard 32-bit Unix timestamp is perfectly safe)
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

export interface TelegramUser {
  id?: string | number;
  username?: string;
  first_name?: string;
  last_name?: string;
}

export interface TelegramWebhookPayload {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
}

export function buildTelegramUsername(message: TelegramMessage): string {
  const nativeName = [message.from?.first_name, message.from?.last_name]
    .filter((value): value is string => Boolean(value))
    .join(" ");

  const fallbackId = message.from?.id || message.chat?.id || "unknown";
  return (message.from?.username ?? nativeName) || `unknown_user_${fallbackId}`;
}

const isStringOrNumber = (val: unknown): boolean =>
  typeof val === "string" || typeof val === "number";

export function hasRequiredTelegramFields(
  message: TelegramMessage,
): message is TelegramMessage & {
  message_id: string | number;
  from: {
    id: string | number;
    first_name: string;
    username?: string;
    last_name?: string;
  };
  chat: { id: string | number };
} {
  const hasTextOrCaption = typeof message.text === "string" ||
    typeof message.caption === "string";
  const hasMedia = Array.isArray(message.photo) ||
    typeof message.document === "object";

  return isStringOrNumber(message.message_id) &&
    (hasTextOrCaption || hasMedia) &&
    isStringOrNumber(message.from?.id) &&
    typeof message.from?.first_name === "string" &&
    isStringOrNumber(message.chat?.id);
}

export function getTelegramFileId(message: TelegramMessage): string | null {
  if (message.photo && message.photo.length > 0) {
    return message.photo[message.photo.length - 1].file_id;
  }
  if (message.document) {
    return message.document.file_id;
  }
  return null;
}
