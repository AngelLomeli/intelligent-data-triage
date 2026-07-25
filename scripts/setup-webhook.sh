#!/bin/sh
#
# Registers a publicly reachable URL as the Telegram bot's webhook endpoint,
# pointed at this project's ingest-webhook function. Works for a deployed
# Supabase project URL or a local dev tunnel (ngrok, pinggy, Cloudflare
# Tunnel, or any other tunnel of your choice) — this script doesn't care how
# the URL became public, only that it is.
#
# Usage:
#   TELEGRAM_BOT_TOKEN=... TELEGRAM_BOT_WEBHOOK_SECRET=... \
#     ./scripts/setup-webhook.sh <public-base-url>
#
# Example:
#   ./scripts/setup-webhook.sh https://your-project-ref.supabase.co
#   ./scripts/setup-webhook.sh https://abcd1234.ngrok-free.app

set -eu

PUBLIC_BASE_URL="${1:?Usage: $0 <public-base-url> (e.g. https://your-project-ref.supabase.co)}"
: "${TELEGRAM_BOT_TOKEN:?Missing TELEGRAM_BOT_TOKEN in environment}"
: "${TELEGRAM_BOT_WEBHOOK_SECRET:?Missing TELEGRAM_BOT_WEBHOOK_SECRET in environment}"

TELEGRAM_API_URL="https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook"
WEBHOOK_URL="${PUBLIC_BASE_URL}/functions/v1/ingest-webhook"

echo "Registering webhook..."
echo "Public base URL: $PUBLIC_BASE_URL"
echo "----------------------------------------"

# --data-urlencode ensures special characters in the URL/secret don't break
# the query string.
curl -s -X GET "$TELEGRAM_API_URL" \
    --data-urlencode "url=${WEBHOOK_URL}" \
    --data-urlencode "secret_token=${TELEGRAM_BOT_WEBHOOK_SECRET}" \
    | grep -q '"ok":true' && echo "Success: Webhook registered!" || echo "Error: Failed to register webhook."
