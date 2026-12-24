//! N-API binding for token usage cost (`core::usage_cost`): the Copilot
//! price table, turn and conversation cost estimates, and the usage totals
//! behind admin stats and project usage. `src/usage-cost.ts` wraps it.

use coc_native_core::agent_contract::{
    AgentCostSource, PartialTokenUsage, TokenCostBreakdown, TokenUsage,
};
use coc_native_core::usage_cost::{self, CostTurn, UsageCounts, UsageRecord, UsageTurn};
use napi_derive::napi;

/// What `usage` costs at a model's Copilot rates.
#[napi(object)]
pub struct CopilotTokenCostBreakdown {
    pub input_usd: f64,
    pub cached_input_usd: f64,
    pub cache_write_usd: f64,
    pub output_usd: f64,
    pub total_usd: f64,
    pub pricing_source: String,
}

/// The token counts a cost needs.
#[napi(object)]
pub struct CopilotTokenCounts {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
}

/// Cost of `usage` on `modelId` at Copilot's published per-token rates, or
/// undefined for a model without a price.
#[napi]
pub fn estimate_copilot_token_cost(
    model_id: String,
    usage: CopilotTokenCounts,
) -> Option<CopilotTokenCostBreakdown> {
    usage_cost::estimate_copilot_token_cost(
        &model_id,
        UsageCounts {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_write_tokens: usage.cache_write_tokens,
        },
    )
    .map(|c| CopilotTokenCostBreakdown {
        input_usd: c.input_usd,
        cached_input_usd: c.cached_input_usd,
        cache_write_usd: c.cache_write_usd,
        output_usd: c.output_usd,
        total_usd: c.total_usd,
        pricing_source: c.pricing_source,
    })
}

/// The price-table id for a model name.
#[napi]
pub fn normalize_copilot_model_id(model_id: String) -> String {
    usage_cost::normalize_copilot_model_id(&model_id)
}

/// A missing count reads as `NaN`, as `undefined` did in arithmetic.
fn lenient(usage: &PartialTokenUsage) -> TokenUsage {
    let n = |v: Option<f64>| v.unwrap_or(f64::NAN);
    TokenUsage {
        input_tokens: n(usage.input_tokens),
        output_tokens: n(usage.output_tokens),
        cache_read_tokens: n(usage.cache_read_tokens),
        cache_write_tokens: n(usage.cache_write_tokens),
        total_tokens: n(usage.total_tokens),
        cost: usage.cost,
        actual_usd_cost: usage.actual_usd_cost,
        estimated_usd_cost: usage.estimated_usd_cost,
        displayed_usd_cost: usage.displayed_usd_cost,
        displayed_usd_cost_source: usage.displayed_usd_cost_source,
        cost_breakdown: usage.cost_breakdown.clone(),
        pricing_source: usage.pricing_source.clone(),
        pricing_unavailable: usage.pricing_unavailable,
        duration: usage.duration,
        turn_count: n(usage.turn_count),
        token_limit: usage.token_limit,
        current_tokens: usage.current_tokens,
        system_tokens: usage.system_tokens,
        tool_definitions_tokens: usage.tool_definitions_tokens,
        conversation_tokens: usage.conversation_tokens,
    }
}

/// One stored turn, as much as a cost needs.
#[napi(object)]
pub struct CostTurnInput {
    pub role: String,
    /// The model a user turn asked for (strings only).
    pub model: Option<String>,
    pub token_usage: Option<PartialTokenUsage>,
}

/// A conversation's cost.
#[napi(object)]
pub struct ConversationCostEstimate {
    pub actual_usd_cost: Option<f64>,
    pub estimated_usd_cost: f64,
    pub displayed_usd_cost: Option<f64>,
    pub displayed_usd_cost_source: Option<AgentCostSource>,
    pub cost_breakdown: TokenCostBreakdown,
    pub pricing_source: Option<String>,
    pub unpriced_turn_count: f64,
    pub pricing_unavailable: bool,
}

/// Each assistant turn priced at the model active for it (the last one a
/// user turn named, else `defaultModel`); undefined when no turn has usage.
#[napi]
pub fn compute_conversation_cost_estimate(
    turns: Vec<CostTurnInput>,
    default_model: Option<String>,
) -> Option<ConversationCostEstimate> {
    let turns: Vec<CostTurn> = turns
        .iter()
        .map(|t| CostTurn {
            role: t.role.clone(),
            model: t.model.clone(),
            token_usage: t.token_usage.as_ref().map(lenient),
        })
        .collect();
    usage_cost::conversation_cost_estimate(&turns, default_model.as_deref()).map(|e| {
        ConversationCostEstimate {
            actual_usd_cost: e.actual_usd_cost,
            estimated_usd_cost: e.estimated_usd_cost,
            displayed_usd_cost: e.displayed_usd_cost,
            displayed_usd_cost_source: e.displayed_usd_cost_source,
            cost_breakdown: e.cost_breakdown,
            pricing_source: e.pricing_source,
            unpriced_turn_count: e.unpriced_turn_count,
            pricing_unavailable: e.pricing_unavailable,
        }
    })
}

/// One process's stored usage.
#[napi(object)]
pub struct UsageRecordInput {
    pub id: String,
    /// `startTime` as epoch ms (`NaN` when unparsable).
    pub start_ms: f64,
    /// `metadata.model` when a string.
    pub model: Option<String>,
    /// `metadata.provider` when a string.
    pub provider: Option<String>,
    pub usage: Option<PartialTokenUsage>,
    pub turns: Option<Vec<UsageTurnInput>>,
}

/// One stored turn's usage and attribution fields.
#[napi(object)]
pub struct UsageTurnInput {
    pub timestamp_ms: f64,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub usage: PartialTokenUsage,
}

/// Usage filed under one model.
#[napi(object)]
pub struct ModelUsage {
    pub model: String,
    pub usage: TokenUsage,
}

/// One day's totals; `byModel` in first-seen order.
#[napi(object)]
pub struct UsageDayTotals {
    pub date: String,
    pub by_model: Vec<ModelUsage>,
    pub day_total: TokenUsage,
}

/// Admin usage stats.
#[napi(object)]
pub struct UsageStatsTotals {
    /// Newest day first.
    pub entries: Vec<UsageDayTotals>,
    pub models: Vec<String>,
    /// The zone the days are in, when the request named a valid one.
    pub time_zone: Option<String>,
}

fn records(input: &[UsageRecordInput]) -> Vec<UsageRecord> {
    input
        .iter()
        .map(|r| UsageRecord {
            id: r.id.clone(),
            start_ms: r.start_ms,
            model_key: usage_cost::usage_model_key(r.model.as_deref(), r.provider.as_deref()),
            usage: r.usage.clone(),
            turns: r
                .turns
                .as_deref()
                .unwrap_or_default()
                .iter()
                .map(|turn| {
                    let model = turn
                        .model
                        .as_deref()
                        .filter(|model| !model.trim().is_empty())
                        .or_else(|| r.model.as_deref());
                    let provider = turn
                        .provider
                        .as_deref()
                        .filter(|provider| !provider.trim().is_empty())
                        .or_else(|| r.provider.as_deref());
                    UsageTurn {
                        timestamp_ms: turn.timestamp_ms,
                        model_key: usage_cost::usage_model_key(model, provider),
                        usage: turn.usage.clone(),
                    }
                })
                .collect(),
        })
        .collect()
}

fn model_rows(rows: Vec<(String, TokenUsage)>) -> Vec<ModelUsage> {
    rows.into_iter().map(|(model, usage)| ModelUsage { model, usage }).collect()
}

/// Usage per day and model for turns in the last `days` (all
/// when undefined), days in `timeZone` (UTC when absent or unknown). Chat-total
/// usage not represented by retained turns stays on the chat's start day. Throws
/// `Invalid time value` for an unparsable start time.
#[napi]
pub fn aggregate_token_usage_stats(
    records_in: Vec<UsageRecordInput>,
    days: Option<f64>,
    time_zone: Option<String>,
    now_ms: f64,
) -> napi::Result<UsageStatsTotals> {
    let stats = usage_cost::aggregate_token_usage_stats(
        &records(&records_in),
        days,
        time_zone.as_deref(),
        now_ms,
    )
    .map_err(napi::Error::from_reason)?;
    Ok(UsageStatsTotals {
        entries: stats
            .entries
            .into_iter()
            .map(|d| UsageDayTotals {
                date: d.date,
                by_model: model_rows(d.by_model),
                day_total: d.day_total,
            })
            .collect(),
        models: stats.models,
        time_zone: stats.time_zone,
    })
}

/// One chat's usage, priced on its model.
#[napi(object)]
pub struct ChatUsage {
    pub id: String,
    pub model: String,
    pub usage: TokenUsage,
}

/// A set of chats' usage.
#[napi(object)]
pub struct ChatUsageTotals {
    pub total: TokenUsage,
    /// First-seen order.
    pub by_model: Vec<ModelUsage>,
    /// Most tokens first.
    pub chats: Vec<ChatUsage>,
}

/// Usage of a set of chats, each priced on its own model.
#[napi]
pub fn aggregate_chat_usage(records_in: Vec<UsageRecordInput>) -> ChatUsageTotals {
    let agg = usage_cost::aggregate_chat_usage(&records(&records_in));
    ChatUsageTotals {
        total: agg.total,
        by_model: model_rows(agg.by_model),
        chats: agg
            .chats
            .into_iter()
            .map(|c| ChatUsage { id: c.id, model: c.model, usage: c.usage })
            .collect(),
    }
}

/// Usage records added up; a cost field is kept only when some record has it.
#[napi]
pub fn sum_token_usage(usages: Vec<PartialTokenUsage>) -> TokenUsage {
    usage_cost::sum_token_usage(&usages)
}
