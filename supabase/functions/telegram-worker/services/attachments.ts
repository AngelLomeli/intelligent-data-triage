import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "$shared/database.types.ts";
import { logger } from "$shared/utils.ts";

const TEN_YEARS_IN_SECONDS = 315360000;

export type ProcessAttachmentArgs = {
  supabaseAdmin: SupabaseClient<Database>;
  telegramFileId: string;
  telegramBotToken: string;
  rowId: string;
  environment: string;
};

export async function processAttachment(
  args: ProcessAttachmentArgs
): Promise<string | null> {
  const { supabaseAdmin, telegramFileId, telegramBotToken, rowId, environment } = args;

  if (!telegramBotToken) {
    logger({ level: "warn", service: "TelegramTriage_Worker", message: `Skipping attachment ${telegramFileId} because TELEGRAM_BOT_TOKEN is missing from the environment.` });
    return null;
  }

  try {
    logger({ level: "info", service: "TelegramTriage_Worker", message: `Processing attachment ${telegramFileId}` });
    const getFileRes = await fetch(`https://api.telegram.org/bot${telegramBotToken}/getFile?file_id=${telegramFileId}`);
    const getFileData = await getFileRes.json();

    if (getFileData.ok && getFileData.result.file_path) {
      const filePath = getFileData.result.file_path;
      const downloadRes = await fetch(`https://api.telegram.org/file/bot${telegramBotToken}/${filePath}`);
      
      if (!downloadRes.body) {
        throw new Error("Failed to open stream from Telegram");
      }
      
      const storagePath = `${rowId}/${filePath.split('/').pop()}`;
      const { error: uploadError } = await supabaseAdmin
        .storage
        .from('lead_attachments')
        .upload(storagePath, downloadRes.body, {
          contentType: downloadRes.headers.get('content-type') || 'application/octet-stream',
          upsert: true,
          duplex: 'half'
        });

      if (uploadError) throw uploadError;

      const { data: signedUrlData, error: signedUrlError } = await supabaseAdmin
        .storage
        .from('lead_attachments')
        .createSignedUrl(storagePath, TEN_YEARS_IN_SECONDS);

      if (signedUrlError) throw signedUrlError;
      
      let attachmentUrl = signedUrlData.signedUrl;

      // Rewrite the internal docker network URL to localhost for Safari testing
      if (environment === "development") {
        attachmentUrl = attachmentUrl.replace("http://kong:8000", "http://127.0.0.1:54321");
      }

      return attachmentUrl;
    }
  } catch (err) {
     logger({ level: "warn", service: "TelegramTriage_Worker", message: `Failed to process attachment: ${err}` });
  }

  return null;
}
