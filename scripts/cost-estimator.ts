#!/usr/bin/env -S deno run

/**
 * IDTP Cost Estimator
 * Calculates estimated monthly operational costs based on expected lead volume.
 */

const args = Deno.args;
if (args.length !== 1) {
  console.error(
    "Usage: deno run scripts/cost-estimator.ts <monthly_lead_volume>",
  );
  Deno.exit(1);
}

const monthlyLeads = parseInt(args[0], 10);
if (isNaN(monthlyLeads) || monthlyLeads < 0) {
  console.error("Please provide a valid positive integer for lead volume.");
  Deno.exit(1);
}

// === Pricing Constants (2026 Estimates) ===

// OpenAI gpt-5.4-mini pricing (per 1M tokens)
const LLM_INPUT_COST_PER_1M = 0.15;
const LLM_OUTPUT_COST_PER_1M = 0.60;

// Estimated tokens per lead
const AVG_INPUT_TOKENS_PER_LEAD = 500;
const AVG_OUTPUT_TOKENS_PER_LEAD = 150;

// Supabase Pro Tier
const SUPABASE_BASE_COST = 25.00;
const SUPABASE_EDGE_FUNCTION_FREE_QUOTA = 2_000_000;
const SUPABASE_EDGE_FUNCTION_OVERAGE_COST_PER_1M = 2.00;
const SUPABASE_DB_FREE_QUOTA_GB = 8;
const SUPABASE_DB_OVERAGE_COST_PER_GB = 0.125;
const SUPABASE_STORAGE_FREE_QUOTA_GB = 100;
const SUPABASE_STORAGE_OVERAGE_COST_PER_GB = 0.021;

// Estimates
const AVG_DB_ROW_SIZE_KB = 2; // Postgres row + index + MVCC overhead
const PCT_WITH_ATTACHMENT = 0.10; // 10% of leads have media
const AVG_ATTACHMENT_SIZE_MB = 5; // 5MB avg media size

// === Calculations ===

// 1. LLM Costs
const totalInputTokens = monthlyLeads * AVG_INPUT_TOKENS_PER_LEAD;
const totalOutputTokens = monthlyLeads * AVG_OUTPUT_TOKENS_PER_LEAD;

const llmInputCost = (totalInputTokens / 1_000_000) * LLM_INPUT_COST_PER_1M;
const llmOutputCost = (totalOutputTokens / 1_000_000) * LLM_OUTPUT_COST_PER_1M;
const totalLlmCost = llmInputCost + llmOutputCost;

// 2. Supabase Costs
// A. Edge Invocations (2 per lead: ingest + worker)
const totalInvocations = monthlyLeads * 2;
let supabaseOverageCost = 0;

if (totalInvocations > SUPABASE_EDGE_FUNCTION_FREE_QUOTA) {
  const overageInvocations = totalInvocations -
    SUPABASE_EDGE_FUNCTION_FREE_QUOTA;
  supabaseOverageCost += (overageInvocations / 1_000_000) *
    SUPABASE_EDGE_FUNCTION_OVERAGE_COST_PER_1M;
}

// B. Database Storage (Projected at Month 12 for a run-rate estimate)
const monthlyDbGrowthGB = (monthlyLeads * AVG_DB_ROW_SIZE_KB) / 1_000_000;
const projectedDbSize12Mo = monthlyDbGrowthGB * 12;
if (projectedDbSize12Mo > SUPABASE_DB_FREE_QUOTA_GB) {
  const overageGB = (projectedDbSize12Mo - SUPABASE_DB_FREE_QUOTA_GB) / 12; // Monthly average overage cost for the year
  supabaseOverageCost += overageGB * SUPABASE_DB_OVERAGE_COST_PER_GB;
}

// C. Object Storage (Projected at Month 12)
const monthlyStorageGrowthGB =
  (monthlyLeads * PCT_WITH_ATTACHMENT * AVG_ATTACHMENT_SIZE_MB) / 1000;
const projectedStorageSize12Mo = monthlyStorageGrowthGB * 12;
if (projectedStorageSize12Mo > SUPABASE_STORAGE_FREE_QUOTA_GB) {
  const overageGB =
    (projectedStorageSize12Mo - SUPABASE_STORAGE_FREE_QUOTA_GB) / 12;
  supabaseOverageCost += overageGB * SUPABASE_STORAGE_OVERAGE_COST_PER_GB;
}

const totalSupabaseCost = SUPABASE_BASE_COST + supabaseOverageCost;

// 3. Make.com Comparison (Assuming 5 ops per lead, $10.59 per 10k ops on standard tiers)
const makeOperations = monthlyLeads * 5;
const makeBaseCost = Math.ceil(makeOperations / 10000) * 10.59; // Simplified generic pricing curve
const totalMakeCost = makeBaseCost + totalLlmCost; // Make.com still requires paying OpenAI

const tco = totalLlmCost + totalSupabaseCost;

// === Reporting ===

console.log(`\n=========================================`);
console.log(
  ` IDTP Cost Projection (${monthlyLeads.toLocaleString()} leads/mo)`,
);
console.log(`=========================================\n`);

console.log(`[OpenAI gpt-5.4-mini]`);
console.log(
  ` - Input Tokens:  ${totalInputTokens.toLocaleString()}  ($${
    llmInputCost.toFixed(2)
  })`,
);
console.log(
  ` - Output Tokens: ${totalOutputTokens.toLocaleString()}  ($${
    llmOutputCost.toFixed(2)
  })`,
);
console.log(` - Subtotal:      $${totalLlmCost.toFixed(2)}\n`);

console.log(`[Supabase Infrastructure]`);
console.log(` - Base Pro Tier: $${SUPABASE_BASE_COST.toFixed(2)}`);
console.log(
  ` - Edge Invocations: ${totalInvocations.toLocaleString()} / ${SUPABASE_EDGE_FUNCTION_FREE_QUOTA.toLocaleString()} limit`,
);
console.log(
  ` - 12-Mo DB Projection: ${
    projectedDbSize12Mo.toFixed(2)
  }GB / ${SUPABASE_DB_FREE_QUOTA_GB}GB limit`,
);
console.log(
  ` - 12-Mo Storage Projection: ${
    projectedStorageSize12Mo.toFixed(2)
  }GB / ${SUPABASE_STORAGE_FREE_QUOTA_GB}GB limit`,
);
console.log(
  ` - Est. Monthly Overages (Run-Rate): $${supabaseOverageCost.toFixed(2)}`,
);
console.log(` - Subtotal:      $${totalSupabaseCost.toFixed(2)}\n`);

console.log(`=========================================`);
console.log(` TOTAL ESTIMATED COST: $${tco.toFixed(2)} / month`);
console.log(` Cost per lead: $${(tco / monthlyLeads).toFixed(4)}`);
console.log(`=========================================\n`);

console.log(`[Comparison: Zapier/Make.com]`);
console.log(` - Estimated Middleware Cost: ~$${makeBaseCost.toFixed(2)}`);
console.log(` - LLM Usage:                 $${totalLlmCost.toFixed(2)}`);
console.log(` - Make.com Total:            ~$${totalMakeCost.toFixed(2)}`);

if (tco < totalMakeCost) {
  console.log(
    `\n -> IDTP saves you ~$${
      (totalMakeCost - tco).toFixed(2)
    } per month at this volume.`,
  );
} else {
  console.log(
    `\n -> At very low volumes, Supabase's flat $25 tier is slightly more expensive, but buys enterprise resilience.`,
  );
}
console.log(`\n`);
