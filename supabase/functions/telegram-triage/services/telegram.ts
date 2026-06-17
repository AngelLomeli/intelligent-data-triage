import { type LeadExtraction } from "./openai.ts";

export interface TelegramChat {
  id?: number;
};

export interface TelegramMessage {
  message_id: number;
  from?: {
    id: number;
    is_bot: boolean;
    first_name: string;
    last_name?: string;
    username?: string;
    language_code?: string;
  };
  chat: {
    id: number;
    type: string;
  };
  date: number;
  text?: string;
}

export interface TelegramUser {
  id?: number;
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

  return (message.from?.username ?? nativeName) || "unknown_user";
}

// Move the type guard here to keep index.ts focused on routing
export function hasRequiredTelegramFields(
  message: TelegramMessage,
): message is TelegramMessage & {
  message_id: number;
  text: string;
  from: { id: number; username?: string; first_name?: string; last_name?: string };
  chat: { id: number };
} {
  return typeof message.message_id === "number" &&
    typeof message.text === "string" &&
    typeof message.from?.id === "number" &&
    typeof message.chat?.id === "number";
}

export type LeadSyncState = "synced" | "ignored";

export function evaluateLeadSyncState(extraction: LeadExtraction): LeadSyncState {
  if (
    extraction.triage_category === "spam_or_noise" ||
    extraction.confidence_score < 0.5
  ) {
    return "ignored";
  }
  
  return "synced";
}