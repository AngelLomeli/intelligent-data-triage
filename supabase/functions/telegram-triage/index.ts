import "@supabase/functions-js/edge-runtime.d.ts";
import { withSupabase } from "@supabase/server";

const DB_TIMEOUT = "DB_TIMEOUT"; // Define the constant at the top of the file

export default {
  fetch: withSupabase({ auth: "none" }, async (req, ctx) => {

    // isLocal logic ensures that the named "authorization" header is only considered in the local environment.
    // ENVIRONMENT is set by Supabase for deployments.
    const isLocal = Deno.env.get("ENVIRONMENT") !== "production";
    const incomingToken = req.headers.get("x-telegram-bot-api-secret-token") || (isLocal ? req.headers.get("authorization")?.replace("Bearer ", "") : null);
    const localSecretToken = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");

    // 2. Fast-fail immediately if the tokens do not match
    if (!incomingToken || incomingToken !== localSecretToken) {
      return new Response(
        JSON.stringify({ error: "Access Denied: Invalid Secret Token" }), 
        { 
          status: 403, 
          headers: { "Content-Type": "application/json" } 
        }
      );
    }

    let payload;
    try {
      payload = await req.json();
    } catch (e) {
      console.error("Failed to parse request body as JSON:", e.message);
      return new Response(
        JSON.stringify({ error: "Malformed or missing JSON payload" }), 
        { 
          status: 400, 
          headers: { "Content-Type": "application/json" } 
        }
      );
    }

    const message = payload.message || payload.edited_message;

    // Downstream logic can now safely use 'payload'
    console.log("Successfully parsed payload:", payload);

    // Core LLM and Database triage operations continue seamlessly below...
    return Response.json({ success: true });
  }),
};
