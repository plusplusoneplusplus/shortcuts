//! Usage totals: per day and model for the admin stats view, per chat and
//! model for project usage, and plain sums.
//!
//! Inputs are stored `TokenUsage` records, read leniently: a missing count
//! is `NaN`, as `0 + undefined` was. Collections keep insertion order like
//! the `Map`s and `Set`s they replace; sorts compare UTF-16 code units like
//! `Array.prototype.sort`.

use std::cmp::Ordering;

use jiff::tz::TimeZone;
use jiff::Timestamp;

use crate::agent_contract::{AgentCostSource, PartialTokenUsage, TokenCostBreakdown, TokenUsage};

use super::cost::{estimate_copilot_token_cost, with_displayed_usd_cost, UsageCounts};

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

#[derive(Clone, Debug)]
struct Accumulator {
    input_tokens: f64,
    output_tokens: f64,
    cache_read_tokens: f64,
    cache_write_tokens: f64,
    total_tokens: f64,
    turn_count: f64,
    cost: Option<f64>,
    duration: Option<f64>,
    actual_usd_cost: Option<f64>,
    estimated_usd_cost: Option<f64>,
    displayed_usd_cost: Option<f64>,
    cost_breakdown: Option<TokenCostBreakdown>,
    pricing_sources: Vec<String>,
    displayed_sources: Vec<AgentCostSource>,
    pricing_unavailable: bool,
}

impl Accumulator {
    fn new() -> Self {
        Self {
            input_tokens: 0.0,
            output_tokens: 0.0,
            cache_read_tokens: 0.0,
            cache_write_tokens: 0.0,
            total_tokens: 0.0,
            turn_count: 0.0,
            cost: None,
            duration: None,
            actual_usd_cost: None,
            estimated_usd_cost: None,
            displayed_usd_cost: None,
            cost_breakdown: None,
            pricing_sources: Vec::new(),
            displayed_sources: Vec::new(),
            pricing_unavailable: false,
        }
    }

    fn add(&mut self, stored: &PartialTokenUsage) {
        let src = normalize_stored(stored);
        self.input_tokens += src.input;
        self.output_tokens += src.output;
        self.cache_read_tokens += src.cache_read;
        self.cache_write_tokens += src.cache_write;
        self.total_tokens += src.total;
        self.turn_count += stored.turn_count.unwrap_or(f64::NAN);
        let sum = |acc: &mut Option<f64>, value: Option<f64>| {
            if let Some(value) = value {
                *acc = Some(acc.unwrap_or(0.0) + value);
            }
        };
        sum(&mut self.cost, stored.cost);
        sum(&mut self.duration, stored.duration);
        sum(&mut self.actual_usd_cost, stored.actual_usd_cost);
        sum(&mut self.estimated_usd_cost, stored.estimated_usd_cost);
        sum(&mut self.displayed_usd_cost, stored.displayed_usd_cost);
        if let Some(add) = &stored.cost_breakdown {
            let existing = self.cost_breakdown.take().unwrap_or(TokenCostBreakdown {
                input_usd: 0.0,
                cached_input_usd: 0.0,
                cache_write_usd: 0.0,
                output_usd: 0.0,
            });
            self.cost_breakdown = Some(TokenCostBreakdown {
                input_usd: existing.input_usd + add.input_usd,
                cached_input_usd: existing.cached_input_usd + add.cached_input_usd,
                cache_write_usd: existing.cache_write_usd + add.cache_write_usd,
                output_usd: existing.output_usd + add.output_usd,
            });
        }
        if let Some(source) = &stored.pricing_source {
            if !self.pricing_sources.contains(source) {
                self.pricing_sources.push(source.clone());
            }
        }
        if let Some(source) = stored.displayed_usd_cost_source {
            if !self.displayed_sources.contains(&source) {
                self.displayed_sources.push(source);
            }
        }
        if stored.pricing_unavailable == Some(true) {
            self.pricing_unavailable = true;
        }
    }

    fn finish(&self) -> TokenUsage {
        let mut sources = self.pricing_sources.clone();
        sources.sort_by(|a, b| utf16_cmp(a, b));
        TokenUsage {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
            total_tokens: self.total_tokens,
            cost: self.cost,
            actual_usd_cost: self.actual_usd_cost,
            estimated_usd_cost: self.estimated_usd_cost,
            displayed_usd_cost: self.displayed_usd_cost,
            displayed_usd_cost_source: self.displayed_usd_cost.map(|_| {
                if self.displayed_sources.len() == 1 {
                    self.displayed_sources[0]
                } else {
                    AgentCostSource::Mixed
                }
            }),
            cost_breakdown: self.cost_breakdown.clone(),
            pricing_source: (!sources.is_empty()).then(|| sources.join(", ")),
            pricing_unavailable: self.pricing_unavailable.then_some(true),
            duration: self.duration,
            turn_count: self.turn_count,
            token_limit: None,
            current_tokens: None,
            system_tokens: None,
            tool_definitions_tokens: None,
            conversation_tokens: None,
        }
    }
}

struct Counts {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
    total: f64,
}

/// Records from before Claude counts were normalized left cache reads out
/// of `inputTokens` (so the reads can exceed it) and undercount the total;
/// consistent records come back unchanged.
fn normalize_stored(src: &PartialTokenUsage) -> Counts {
    let nan = |v: Option<f64>| v.unwrap_or(f64::NAN);
    let mut c = Counts {
        input: nan(src.input_tokens),
        output: nan(src.output_tokens),
        cache_read: nan(src.cache_read_tokens),
        cache_write: nan(src.cache_write_tokens),
        total: nan(src.total_tokens),
    };
    if c.cache_read > c.input {
        c.input = c.input + c.cache_read + c.cache_write;
        c.total = c.input + c.output;
    }
    if c.total < c.input + c.output {
        c.total = c.input + c.output;
    }
    c
}

pub(crate) fn to_partial(usage: &TokenUsage) -> PartialTokenUsage {
    PartialTokenUsage {
        input_tokens: Some(usage.input_tokens),
        output_tokens: Some(usage.output_tokens),
        cache_read_tokens: Some(usage.cache_read_tokens),
        cache_write_tokens: Some(usage.cache_write_tokens),
        total_tokens: Some(usage.total_tokens),
        cost: usage.cost,
        actual_usd_cost: usage.actual_usd_cost,
        estimated_usd_cost: usage.estimated_usd_cost,
        displayed_usd_cost: usage.displayed_usd_cost,
        displayed_usd_cost_source: usage.displayed_usd_cost_source,
        cost_breakdown: usage.cost_breakdown.clone(),
        pricing_source: usage.pricing_source.clone(),
        pricing_unavailable: usage.pricing_unavailable,
        duration: usage.duration,
        turn_count: Some(usage.turn_count),
        token_limit: usage.token_limit,
        current_tokens: usage.current_tokens,
        system_tokens: usage.system_tokens,
        tool_definitions_tokens: usage.tool_definitions_tokens,
        conversation_tokens: usage.conversation_tokens,
    }
}

/// Several usage records added up; a cost field is kept only when some
/// record has it.
pub fn sum_token_usage(usages: &[PartialTokenUsage]) -> TokenUsage {
    let mut acc = Accumulator::new();
    for usage in usages {
        acc.add(usage);
    }
    acc.finish()
}

/// `usage` priced at `model`'s rates (estimate and breakdown replace any
/// summed ones), or marked `pricingUnavailable`; then the displayed cost.
fn add_estimated_token_cost(model: &str, mut usage: TokenUsage) -> TokenUsage {
    match estimate_copilot_token_cost(model, UsageCounts::of(&usage)) {
        None => usage.pricing_unavailable = Some(true),
        Some(estimate) => {
            usage.estimated_usd_cost = Some(estimate.total_usd);
            usage.cost_breakdown = Some(estimate.breakdown());
            usage.pricing_source = Some(estimate.pricing_source);
        }
    }
    with_displayed_usd_cost(usage)
}

fn zone(time_zone: &str) -> Option<TimeZone> {
    jiff::tz::db().get(time_zone).ok()
}

/// True when `time_zone` names an IANA zone.
pub fn is_valid_time_zone(time_zone: &str) -> bool {
    zone(time_zone).is_some()
}

const MAX_TIME_MS: f64 = 8.64e15;

/// `YYYY-MM-DD` of an epoch-ms time in `time_zone`, or in UTC when none is
/// given or it is unknown. An invalid time is `Invalid time value`, as
/// `Date` threw.
pub fn usage_day(epoch_ms: f64, time_zone: Option<&str>) -> Result<String, String> {
    let ms = epoch_ms.trunc();
    if !ms.is_finite() || ms.abs() > MAX_TIME_MS {
        return Err("Invalid time value".to_owned());
    }
    // jiff's range is narrower than `Date`'s; years past ±9999 clamp.
    let timestamp = Timestamp::from_millisecond(ms as i64).unwrap_or(if ms < 0.0 {
        Timestamp::MIN
    } else {
        Timestamp::MAX
    });
    let tz = time_zone.and_then(zone).unwrap_or(TimeZone::UTC);
    let date = timestamp.to_zoned(tz).date();
    Ok(format!("{:04}-{:02}-{:02}", date.year(), date.month(), date.day()))
}

/// The name a process's usage is filed under: its model, else
/// `<provider> (default model)`, else `unknown` (blank names don't count).
pub fn usage_model_key(model: Option<&str>, provider: Option<&str>) -> String {
    if let Some(model) = model.filter(|m| !m.trim().is_empty()) {
        return model.to_owned();
    }
    if let Some(provider) = provider.filter(|p| !p.trim().is_empty()) {
        return format!("{provider} (default model)");
    }
    "unknown".to_owned()
}

/// One process's stored usage.
#[derive(Clone, Debug)]
pub struct UsageRecord {
    /// The process id (project usage lists chats by it).
    pub id: String,
    /// `startTime` as epoch ms (`NaN` when unparsable).
    pub start_ms: f64,
    /// From [`usage_model_key`].
    pub model_key: String,
    pub usage: PartialTokenUsage,
}

/// One day's totals.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageDay {
    pub date: String,
    /// Model -> usage, in first-seen order.
    pub by_model: Vec<(String, TokenUsage)>,
    pub day_total: TokenUsage,
}

/// Admin usage stats.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageStats {
    /// Newest day first.
    pub entries: Vec<UsageDay>,
    /// Every model seen, sorted.
    pub models: Vec<String>,
    /// The zone the days are in, when the request named a valid one.
    pub time_zone: Option<String>,
}

/// Per day and model, for processes started in the last `days` (all when
/// `None`), in `time_zone`'s calendar. Each day-model total is priced on its
/// model; the day total sums those.
pub fn aggregate_token_usage_stats(
    records: &[UsageRecord],
    days: Option<f64>,
    time_zone: Option<&str>,
    now_ms: f64,
) -> Result<UsageStats, String> {
    let cutoff = days.map(|days| now_ms - days * 24.0 * 60.0 * 60.0 * 1000.0);
    let mut by_date: Vec<(String, Vec<(String, Accumulator)>)> = Vec::new();
    let mut models: Vec<String> = Vec::new();

    for record in records {
        if cutoff.is_some_and(|cutoff| record.start_ms < cutoff) {
            continue;
        }
        let date = usage_day(record.start_ms, time_zone)?;
        if !models.contains(&record.model_key) {
            models.push(record.model_key.clone());
        }
        let day_index = match by_date.iter().position(|(d, _)| *d == date) {
            Some(index) => index,
            None => {
                by_date.push((date, Vec::new()));
                by_date.len() - 1
            }
        };
        let model_map = &mut by_date[day_index].1;
        let model_index = match model_map.iter().position(|(m, _)| *m == record.model_key) {
            Some(index) => index,
            None => {
                model_map.push((record.model_key.clone(), Accumulator::new()));
                model_map.len() - 1
            }
        };
        model_map[model_index].1.add(&record.usage);
    }

    let mut entries: Vec<UsageDay> = by_date
        .into_iter()
        .map(|(date, model_map)| {
            let mut day = Accumulator::new();
            let by_model = model_map
                .into_iter()
                .map(|(model, acc)| {
                    let priced = add_estimated_token_cost(&model, acc.finish());
                    day.add(&to_partial(&priced));
                    (model, priced)
                })
                .collect();
            UsageDay { date, by_model, day_total: day.finish() }
        })
        .collect();
    entries.sort_by(|a, b| b.date.cmp(&a.date));
    models.sort_by(|a, b| utf16_cmp(a, b));
    Ok(UsageStats {
        entries,
        models,
        time_zone: time_zone.filter(|tz| is_valid_time_zone(tz)).map(str::to_owned),
    })
}

/// One chat's usage, priced on its model.
#[derive(Clone, Debug, PartialEq)]
pub struct ChatTokenUsage {
    pub id: String,
    pub model: String,
    pub usage: TokenUsage,
}

/// A set of chats' usage.
#[derive(Clone, Debug, PartialEq)]
pub struct ChatUsageAggregate {
    pub total: TokenUsage,
    /// Model -> usage, in first-seen order.
    pub by_model: Vec<(String, TokenUsage)>,
    /// Most tokens first.
    pub chats: Vec<ChatTokenUsage>,
}

/// Usage of a set of chats (one project's): each chat priced on its own
/// model, then summed per model and overall.
pub fn aggregate_chat_usage(records: &[UsageRecord]) -> ChatUsageAggregate {
    let mut chats = Vec::new();
    let mut by_model: Vec<(String, Vec<PartialTokenUsage>)> = Vec::new();
    for record in records {
        let usage = add_estimated_token_cost(
            &record.model_key,
            sum_token_usage(std::slice::from_ref(&record.usage)),
        );
        match by_model.iter_mut().find(|(m, _)| *m == record.model_key) {
            Some((_, usages)) => usages.push(to_partial(&usage)),
            None => by_model.push((record.model_key.clone(), vec![to_partial(&usage)])),
        }
        chats.push(ChatTokenUsage {
            id: record.id.clone(),
            model: record.model_key.clone(),
            usage,
        });
    }
    // `b.totalTokens - a.totalTokens`; a NaN difference keeps the order.
    chats.sort_by(|a, b| {
        b.usage.total_tokens.partial_cmp(&a.usage.total_tokens).unwrap_or(Ordering::Equal)
    });
    let totals: Vec<PartialTokenUsage> = chats.iter().map(|c| to_partial(&c.usage)).collect();
    ChatUsageAggregate {
        total: sum_token_usage(&totals),
        by_model: by_model.into_iter().map(|(m, usages)| (m, sum_token_usage(&usages))).collect(),
        chats,
    }
}
