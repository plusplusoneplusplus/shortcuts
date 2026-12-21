//! The Copilot per-token price table (`copilot_pricing.json`).
//!
//! Extracted from GitHub Copilot's model pricing docs; prices are USD per one
//! million tokens. Models that publish both a default and a long-context tier
//! are stored at their default-tier rates, so long-context requests are
//! under-estimated.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

/// One priced model.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CopilotModelPricing {
    pub model_id: String,
    pub display_name: String,
    /// `openai`, `anthropic`, `google`, `xai`, `github`, `microsoft` or `moonshot`.
    pub provider: String,
    /// `GA` or `Public preview`.
    pub release_status: String,
    /// `Lightweight`, `Versatile` or `Powerful`.
    pub category: String,
    pub usd_per_million_input_tokens: f64,
    pub usd_per_million_cached_input_tokens: f64,
    pub usd_per_million_output_tokens: f64,
    /// Absent: cache writes cost the input rate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd_per_million_cache_write_tokens: Option<f64>,
}

#[derive(Deserialize)]
struct Table {
    source: String,
    models: Vec<CopilotModelPricing>,
}

struct Loaded {
    table: Table,
    by_id: HashMap<String, usize>,
}

fn loaded() -> &'static Loaded {
    static LOADED: OnceLock<Loaded> = OnceLock::new();
    LOADED.get_or_init(|| {
        let table: Table = serde_json::from_str(include_str!("copilot_pricing.json"))
            .expect("copilot_pricing.json is valid");
        let mut by_id = HashMap::new();
        for (index, model) in table.models.iter().enumerate() {
            // The first row for an id wins, like `new Map(rows)` kept the last;
            // ids are unique, which a test checks.
            by_id.entry(model.model_id.clone()).or_insert(index);
        }
        Loaded { table, by_id }
    })
}

/// Where the prices come from (a docs URL).
pub fn copilot_pricing_source() -> &'static str {
    &loaded().table.source
}

/// Every priced model, in table order.
pub fn copilot_pricing_table() -> &'static [CopilotModelPricing] {
    &loaded().table.models
}

pub(crate) fn is_priced(model_id: &str) -> bool {
    loaded().by_id.contains_key(model_id)
}

/// The price row for a model name as a provider or the user wrote it.
pub fn copilot_model_pricing(model_id: &str) -> Option<&'static CopilotModelPricing> {
    let normalized = super::normalize_copilot_model_id(model_id);
    let loaded = loaded();
    loaded.by_id.get(&normalized).map(|&index| &loaded.table.models[index])
}
