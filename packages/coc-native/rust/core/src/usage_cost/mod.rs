//! Token usage cost: the Copilot per-token price table, model id matching,
//! per-turn and per-conversation cost estimates, and the usage totals the
//! admin stats and project usage views show (layer 6 slice 1, was forge's
//! `ai/copilot-*`, `displayed-usd-cost`, `conversation-cost-estimate` and
//! `token-usage-stats`).
//!
//! Sums run in the same order as the TypeScript did, so the `f64` results are
//! the same to the last bit.

mod cost;
mod model_id;
mod pricing;
mod stats;

pub use cost::{
    conversation_cost_estimate, estimate_copilot_token_cost, resolve_displayed_usd_cost,
    with_displayed_usd_cost, ConversationCostEstimate, CopilotTokenCost, CostTurn,
    DisplayedUsdCost, UsageCounts,
};
pub use model_id::normalize_copilot_model_id;
pub use pricing::{
    copilot_model_pricing, copilot_pricing_source, copilot_pricing_table, CopilotModelPricing,
};
pub use stats::{
    aggregate_chat_usage, aggregate_token_usage_stats, is_valid_time_zone, sum_token_usage,
    usage_day, usage_model_key, ChatTokenUsage, ChatUsageAggregate, UsageDay, UsageRecord,
    UsageStats, UsageTurn,
};

#[cfg(test)]
mod tests;
