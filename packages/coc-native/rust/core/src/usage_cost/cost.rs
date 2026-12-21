//! Turn and conversation cost estimates from the Copilot price table.

use crate::agent_contract::{AgentCostSource, TokenCostBreakdown, TokenUsage};

use super::pricing::{copilot_model_pricing, copilot_pricing_source};

/// The token counts a cost needs.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct UsageCounts {
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub cache_read_tokens: f64,
    pub cache_write_tokens: f64,
}

impl UsageCounts {
    pub fn of(usage: &TokenUsage) -> Self {
        Self {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cache_read_tokens: usage.cache_read_tokens,
            cache_write_tokens: usage.cache_write_tokens,
        }
    }
}

/// One estimate: USD per billing category and in total.
#[derive(Clone, Debug, PartialEq)]
pub struct CopilotTokenCost {
    pub input_usd: f64,
    pub cached_input_usd: f64,
    pub cache_write_usd: f64,
    pub output_usd: f64,
    pub total_usd: f64,
    pub pricing_source: String,
}

impl CopilotTokenCost {
    pub fn breakdown(&self) -> TokenCostBreakdown {
        TokenCostBreakdown {
            input_usd: self.input_usd,
            cached_input_usd: self.cached_input_usd,
            cache_write_usd: self.cache_write_usd,
            output_usd: self.output_usd,
        }
    }
}

/// What `usage` costs on `model_id` at Copilot's published rates; `None` for
/// a model without a price. Input tokens count the whole prompt, so cache
/// reads and writes are taken out of them (never below zero); a model with
/// no cache-write rate charges cache writes at its input rate.
pub fn estimate_copilot_token_cost(model_id: &str, usage: UsageCounts) -> Option<CopilotTokenCost> {
    let pricing = copilot_model_pricing(model_id)?;
    let raw_input = usage.input_tokens - usage.cache_read_tokens - usage.cache_write_tokens;
    // `Math.max(0, NaN)` is NaN; `f64::max` would pick 0.
    let non_cached_input = if raw_input.is_nan() { raw_input } else { raw_input.max(0.0) };
    let cache_write_rate =
        pricing.usd_per_million_cache_write_tokens.unwrap_or(pricing.usd_per_million_input_tokens);
    let input_usd = non_cached_input / 1_000_000.0 * pricing.usd_per_million_input_tokens;
    let cached_input_usd =
        usage.cache_read_tokens / 1_000_000.0 * pricing.usd_per_million_cached_input_tokens;
    let cache_write_usd = usage.cache_write_tokens / 1_000_000.0 * cache_write_rate;
    let output_usd = usage.output_tokens / 1_000_000.0 * pricing.usd_per_million_output_tokens;
    Some(CopilotTokenCost {
        input_usd,
        cached_input_usd,
        cache_write_usd,
        output_usd,
        total_usd: input_usd + cached_input_usd + cache_write_usd + output_usd,
        pricing_source: copilot_pricing_source().to_owned(),
    })
}

/// The USD figure to show and where it came from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DisplayedUsdCost {
    pub usd: f64,
    /// `Native` or `Estimated`.
    pub source: AgentCostSource,
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite())
}

/// Native first: a finite provider-reported USD cost, else a finite estimate.
pub fn resolve_displayed_usd_cost(
    actual_usd_cost: Option<f64>,
    estimated_usd_cost: Option<f64>,
) -> Option<DisplayedUsdCost> {
    if let Some(usd) = finite(actual_usd_cost) {
        return Some(DisplayedUsdCost { usd, source: AgentCostSource::Native });
    }
    finite(estimated_usd_cost)
        .map(|usd| DisplayedUsdCost { usd, source: AgentCostSource::Estimated })
}

/// `usage` with `displayedUsdCost`/`displayedUsdCostSource` set from its own
/// costs, or both cleared when it has none.
pub fn with_displayed_usd_cost(mut usage: TokenUsage) -> TokenUsage {
    match resolve_displayed_usd_cost(usage.actual_usd_cost, usage.estimated_usd_cost) {
        Some(displayed) => {
            usage.displayed_usd_cost = Some(displayed.usd);
            usage.displayed_usd_cost_source = Some(displayed.source);
        }
        None => {
            usage.displayed_usd_cost = None;
            usage.displayed_usd_cost_source = None;
        }
    }
    usage
}

/// One stored conversation turn, as much as a cost needs.
#[derive(Clone, Debug, Default)]
pub struct CostTurn {
    /// `user`, `assistant`, ...
    pub role: String,
    /// The model a user turn asked for.
    pub model: Option<String>,
    /// An assistant turn's usage.
    pub token_usage: Option<TokenUsage>,
}

/// A whole conversation's cost.
#[derive(Clone, Debug, PartialEq)]
pub struct ConversationCostEstimate {
    /// Present when some turn had a native cost (or it summed above zero).
    pub actual_usd_cost: Option<f64>,
    pub estimated_usd_cost: f64,
    pub displayed_usd_cost: Option<f64>,
    /// One source, or `Mixed`.
    pub displayed_usd_cost_source: Option<AgentCostSource>,
    pub cost_breakdown: TokenCostBreakdown,
    pub pricing_source: Option<String>,
    pub unpriced_turn_count: f64,
    pub pricing_unavailable: bool,
}

fn has_usage(usage: &TokenUsage) -> bool {
    usage.input_tokens > 0.0
        || usage.output_tokens > 0.0
        || usage.cache_read_tokens > 0.0
        || usage.cache_write_tokens > 0.0
        || usage.total_tokens > 0.0
}

fn trimmed(model: Option<&str>) -> Option<String> {
    model.map(str::trim).filter(|m| !m.is_empty()).map(str::to_owned)
}

/// Prices each assistant turn's usage at the model active for it: the last
/// model a user turn named, else `default_model`. `None` when no assistant
/// turn has usage.
pub fn conversation_cost_estimate(
    turns: &[CostTurn],
    default_model: Option<&str>,
) -> Option<ConversationCostEstimate> {
    let mut current_model = trimmed(default_model);
    let mut breakdown = TokenCostBreakdown {
        input_usd: 0.0,
        cached_input_usd: 0.0,
        cache_write_usd: 0.0,
        output_usd: 0.0,
    };
    let mut actual_usd_cost = 0.0;
    let mut estimated_usd_cost = 0.0;
    let mut displayed_usd_cost = 0.0;
    let mut priced_turns = 0u32;
    let mut displayed_turns = 0u32;
    // Insertion order, like the `Set` it replaces.
    let mut displayed_sources: Vec<AgentCostSource> = Vec::new();
    let mut unpriced_turns = 0u32;
    let mut pricing_source: Option<String> = None;

    let mut add_displayed = |displayed: Option<DisplayedUsdCost>,
                             displayed_turns: &mut u32,
                             displayed_usd_cost: &mut f64| {
        if let Some(displayed) = displayed {
            *displayed_turns += 1;
            *displayed_usd_cost += displayed.usd;
            if !displayed_sources.contains(&displayed.source) {
                displayed_sources.push(displayed.source);
            }
        }
    };

    for turn in turns {
        if turn.role == "user" {
            if let Some(model) = trimmed(turn.model.as_deref()) {
                current_model = Some(model);
                continue;
            }
        }
        let Some(usage) =
            turn.token_usage.as_ref().filter(|u| turn.role == "assistant" && has_usage(u))
        else {
            continue;
        };
        let actual_turn_usd = finite(usage.actual_usd_cost);
        if let Some(actual) = actual_turn_usd {
            actual_usd_cost += actual;
        }
        let estimate = current_model
            .as_deref()
            .and_then(|model| estimate_copilot_token_cost(model, UsageCounts::of(usage)));
        let Some(estimate) = estimate else {
            unpriced_turns += 1;
            add_displayed(
                resolve_displayed_usd_cost(actual_turn_usd, None),
                &mut displayed_turns,
                &mut displayed_usd_cost,
            );
            continue;
        };
        priced_turns += 1;
        pricing_source.get_or_insert_with(|| estimate.pricing_source.clone());
        estimated_usd_cost += estimate.total_usd;
        breakdown.input_usd += estimate.input_usd;
        breakdown.cached_input_usd += estimate.cached_input_usd;
        breakdown.cache_write_usd += estimate.cache_write_usd;
        breakdown.output_usd += estimate.output_usd;
        add_displayed(
            resolve_displayed_usd_cost(actual_turn_usd, Some(estimate.total_usd)),
            &mut displayed_turns,
            &mut displayed_usd_cost,
        );
    }

    if priced_turns == 0 && unpriced_turns == 0 {
        return None;
    }
    let has_native = displayed_sources.contains(&AgentCostSource::Native);
    let (displayed_usd_cost, displayed_usd_cost_source) = if displayed_turns > 0 {
        let source = if displayed_sources.len() == 1 {
            displayed_sources[0]
        } else {
            AgentCostSource::Mixed
        };
        (Some(displayed_usd_cost), Some(source))
    } else {
        (None, None)
    };
    Some(ConversationCostEstimate {
        actual_usd_cost: (actual_usd_cost > 0.0 || has_native).then_some(actual_usd_cost),
        estimated_usd_cost,
        displayed_usd_cost,
        displayed_usd_cost_source,
        cost_breakdown: breakdown,
        pricing_source,
        unpriced_turn_count: f64::from(unpriced_turns),
        pricing_unavailable: displayed_turns == 0,
    })
}
