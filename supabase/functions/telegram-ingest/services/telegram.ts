export interface TelegramChat {
  id?: string | number;
};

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
}

export interface TelegramUser {
  id?: string | number;
  username?: string;
  first_name?: string;
  last_name?: string;
};

export interface TelegramWebhookPayload  {
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
};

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
  text: string;
  from: { id: string | number; first_name: string; username?: string; last_name?: string };
  chat: { id: string| number };
} {
  return isStringOrNumber(message.message_id) &&
    typeof message.text === "string" &&
    isStringOrNumber(message.from?.id) &&
    typeof message.from?.first_name === "string" &&
    isStringOrNumber(message.chat?.id);
}