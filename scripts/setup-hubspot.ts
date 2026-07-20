/**
 * HubSpot Custom Property Provisioning Script
 *
 * Run with:
 * deno run --allow-net --allow-env scripts/setup-hubspot.ts
 */

const HUBSPOT_ACCESS_TOKEN = Deno.env.get("HUBSPOT_ACCESS_TOKEN");

if (!HUBSPOT_ACCESS_TOKEN) {
  console.error("Missing HUBSPOT_ACCESS_TOKEN in environment variables.");
  Deno.exit(1);
}

// Deliberately the legacy v3 path, unlike the runtime adapter's date-versioned
// base (crm/objects/2026-03): HubSpot's 2026-03 Properties endpoint 404s (a
// known issue on their community forum), while v3 remains supported until its
// announced end-of-life. Revisit when migrating API versions.
const BASE_URL = "https://api.hubapi.com/crm/v3/properties";

type HubSpotProperty = {
  name: string;
  label: string;
  type: string;
  fieldType: string;
  groupName: string;
  description?: string;
  hasUniqueValue?: boolean;
  options?: Array<
    { label: string; value: string; displayOrder: number; hidden: boolean }
  >;
};

const CONTACT_PROPERTIES: HubSpotProperty[] = [
  {
    name: "telegram_user_id",
    label: "Telegram User ID",
    type: "string",
    fieldType: "text",
    groupName: "contactinformation",
    hasUniqueValue: true,
  },
];

const DEAL_PROPERTIES: HubSpotProperty[] = [
  {
    name: "telegram_chat_id",
    label: "Telegram Chat ID",
    type: "string",
    fieldType: "text",
    groupName: "dealinformation",
  },
  {
    name: "telegram_message_id",
    label: "Telegram Message ID",
    type: "string",
    fieldType: "text",
    groupName: "dealinformation",
  },
  {
    name: "tech_stack",
    label: "Tech Stack",
    type: "string",
    fieldType: "textarea",
    groupName: "dealinformation",
  },
  {
    name: "estimated_timeline",
    label: "Estimated Timeline",
    type: "string",
    fieldType: "text",
    groupName: "dealinformation",
  },
  {
    name: "is_recurring_revenue",
    label: "Is Recurring Revenue",
    type: "enumeration",
    fieldType: "booleancheckbox",
    groupName: "dealinformation",
    options: [
      { label: "Yes", value: "true", displayOrder: 1, hidden: false },
      { label: "No", value: "false", displayOrder: 2, hidden: false },
    ],
  },
  {
    name: "urgency",
    label: "Urgency",
    type: "enumeration",
    fieldType: "select",
    groupName: "dealinformation",
    options: [
      { label: "High", value: "high", displayOrder: 1, hidden: false },
      { label: "Medium", value: "medium", displayOrder: 2, hidden: false },
      { label: "Low", value: "low", displayOrder: 3, hidden: false },
    ],
  },
];

const TICKET_PROPERTIES: HubSpotProperty[] = [
  {
    name: "telegram_chat_id",
    label: "Telegram Chat ID",
    type: "string",
    fieldType: "text",
    groupName: "ticketinformation",
  },
  {
    name: "telegram_message_id",
    label: "Telegram Message ID",
    type: "string",
    fieldType: "text",
    groupName: "ticketinformation",
  },
];

async function ensureProperty(
  objectType: "contacts" | "deals" | "tickets",
  property: HubSpotProperty,
) {
  console.log(`Checking ${objectType} property: ${property.name}...`);

  const headers = {
    "Authorization": `Bearer ${HUBSPOT_ACCESS_TOKEN}`,
    "Content-Type": "application/json",
  };

  const getResponse = await fetch(
    `${BASE_URL}/${objectType}/${property.name}`,
    {
      method: "GET",
      headers,
    },
  );

  if (getResponse.ok) {
    console.log(
      `✅ Property ${property.name} already exists for ${objectType}.`,
    );
    return;
  }

  if (getResponse.status === 404) {
    console.log(`Creating ${objectType} property: ${property.name}...`);
    const createResponse = await fetch(`${BASE_URL}/${objectType}`, {
      method: "POST",
      headers,
      body: JSON.stringify(property),
    });

    if (createResponse.ok) {
      console.log(
        `✅ Successfully created property ${property.name} for ${objectType}.`,
      );
    } else {
      const errorText = await createResponse.text();
      console.error(
        `❌ Failed to create property ${property.name}: ${errorText}`,
      );
    }
  } else {
    const errorText = await getResponse.text();
    console.error(`❌ Error checking property ${property.name}: ${errorText}`);
  }
}

async function main() {
  console.log("Starting HubSpot Custom Property Provisioning...");

  console.log("\n--- Contact Properties ---");
  for (const prop of CONTACT_PROPERTIES) {
    await ensureProperty("contacts", prop);
  }

  console.log("\n--- Deal Properties ---");
  for (const prop of DEAL_PROPERTIES) {
    await ensureProperty("deals", prop);
  }

  console.log("\n--- Ticket Properties ---");
  for (const prop of TICKET_PROPERTIES) {
    await ensureProperty("tickets", prop);
  }

  console.log("\nProvisioning complete!");
}

main();
