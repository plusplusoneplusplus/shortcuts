//! Which model a provider can run, its context window and its effort tiers.

use std::sync::LazyLock;

use regex::Regex;

use super::{list, text, trimmed};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Known context windows, used until the provider reports the live one. The
/// GPT-5.x numbers come from Codex's own model catalog.
const CONTEXT_WINDOWS: &[(&str, f64)] = &[
    ("claude-sonnet-4.6", 200_000.0),
    ("claude-haiku-4.5", 200_000.0),
    ("claude-opus-4.6", 200_000.0),
    ("gpt-5.4", 272_000.0),
    ("gpt-5.3-codex", 272_000.0),
    ("gemini-3-pro-preview", 128_000.0),
];

pub fn context_window(model: &Js) -> Js {
    let id = text(model).unwrap_or_default();
    Js::opt_num(CONTEXT_WINDOWS.iter().find(|(known, _)| *known == id).map(|(_, size)| *size))
}

/// Claude Code's context window for a model, used until the CLI reports the
/// live one (first turns): 1M for a `[1m]` model, else the 200K it runs
/// every other model at, the provider default included.
pub fn claude_context_window(model: &Js) -> Js {
    let id = text(model).unwrap_or_default();
    Js::Num(if id.ends_with("[1m]") { 1_000_000.0 } else { 200_000.0 })
}

const TIERS: [&str; 4] = ["very-low", "low", "medium", "high"];

pub fn is_effort_tier(value: &Js) -> bool {
    text(value).is_some_and(|tier| TIERS.contains(&tier))
}

/// `(model, effort)` per tier, in [`TIERS`] order. No effort means the
/// provider chooses.
type TierDefaults = [(&'static str, Option<&'static str>); 4];

fn tier_defaults(provider: &Js) -> Option<TierDefaults> {
    let medium = Some("medium");
    Some(match text(provider)? {
        "copilot" => [
            ("gpt-6-luna", medium),
            ("gpt-6.1-terra", medium),
            ("gpt-6.1-sol", medium),
            ("gpt-6-astra", medium),
        ],
        "codex" => [
            ("gpt-5.6-luna", Some("xhigh")),
            ("gpt-6.1-terra", medium),
            ("gpt-6.1-sol", medium),
            ("gpt-6-astra", medium),
        ],
        // The Claude CLI's catalog aliases. Haiku has no effort levels.
        "claude" => {
            [("haiku", None), ("sonnet", Some("high")), ("opus", medium), ("fable", medium)]
        }
        _ => return None,
    })
}

fn tier_entry((model, effort): (&str, Option<&str>)) -> Vec<(&'static str, Js)> {
    vec![("model", Js::str(model)), ("reasoningEffort", effort.map_or(Js::Null, Js::str))]
}

/// A provider's default tiers, `null` for a provider without any.
pub fn effort_tiers(provider: &Js) -> Js {
    match tier_defaults(provider) {
        Some(defaults) => Js::obj(
            TIERS
                .into_iter()
                .zip(defaults)
                .map(|(tier, d)| (tier, Js::obj(tier_entry(d))))
                .collect(),
        ),
        None => Js::Null,
    }
}

/// The stored tiers, with the provider's defaults for the ones not set.
pub fn merge_effort_tiers(provider: &Js, stored: &Js) -> Js {
    let defaults = tier_defaults(provider);
    let mut merged = Vec::new();
    for (at, tier) in TIERS.into_iter().enumerate() {
        let entry = stored.prop(tier);
        if text(&entry.prop("model")).is_some_and(|model| !model.is_empty()) {
            let effort = entry.prop("reasoningEffort");
            merged.push((
                tier,
                Js::obj(vec![
                    ("model", entry.prop("model")),
                    ("reasoningEffort", if effort.is_nullish() { Js::Null } else { effort }),
                    ("source", Js::str("config")),
                ]),
            ));
        } else if let Some(defaults) = defaults {
            let mut entry = tier_entry(defaults[at]);
            entry.push(("source", Js::str("default")));
            merged.push((tier, Js::obj(entry)));
        }
    }
    Js::obj(merged)
}

const CLAUDE_FAMILIES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];
static DOTTED_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new("([0-9])\\.([0-9])").unwrap());
static CLAUDE_ALIAS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A(opus|sonnet|haiku|fable)(\[[^\]]+\])?\z").unwrap());

/// The index of the Claude catalog entry for a requested model id, matched
/// loosely: the CLI lists short aliases with their efforts, while settings
/// hold family names, dotted ids or dashed ids. A family the catalog lacks
/// takes the `default` entry; `undefined` means the id matches nothing.
pub fn find_claude_model(models: &Js, id: &Js) -> Js {
    let models = list(models);
    let by_id = |id: &str| models.iter().position(|m| trimmed(&m.prop("id")).to_lowercase() == id);
    let id = trimmed(id).to_lowercase();
    let found =
        if matches!(id.as_str(), "" | "default" | "provider-default" | "claude-provider-default") {
            by_id("default")
        } else {
            by_id(&id).or_else(|| by_id(&DOTTED_VERSION.replace_all(&id, "$1-$2"))).or_else(|| {
                let family = CLAUDE_FAMILIES.into_iter().find(|family| id.contains(family))?;
                let mentions = |m: &Js| {
                    ["id", "name", "description"].iter().any(|key| {
                        text(&m.prop(key))
                            .is_some_and(|value| value.to_lowercase().contains(family))
                    })
                };
                models.iter().position(mentions).or_else(|| by_id("default"))
            })
        };
    Js::opt_num(found.map(|at| at as f64))
}

/// Whether `provider` can be sent the requested model. A name it cannot run
/// is dropped (`coerced`); its own "default" names mean no model.
pub fn resolve_for_provider(provider: &Js, requested: &Js) -> Result<Js, String> {
    let provider = text(provider).unwrap_or_default();
    if !matches!(provider, "copilot" | "codex" | "claude" | "freehand") {
        return Err(format!("unknown provider: {provider}"));
    }
    let requested = trimmed(requested);
    let answer = |model: bool, coerced: bool| {
        let mut entries = Vec::new();
        if model {
            entries.push(("model", Js::str(requested)));
        }
        entries.push(("coerced", Js::Bool(coerced)));
        if !requested.is_empty() {
            entries.push(("requestedModel", Js::str(requested)));
        }
        Ok(Js::obj(entries))
    };
    let id = requested.to_lowercase();
    let own_default = if provider == "claude" { "claude-provider-default" } else { "" };
    if id.is_empty()
        || id == "default"
        || id == "provider-default"
        || id == own_default
        || (provider != "claude" && id.strip_suffix("-default") == Some(provider))
    {
        return answer(false, false);
    }
    let runs = match provider {
        "codex" => id.starts_with("gpt-"),
        "claude" => id.starts_with("claude-") || CLAUDE_ALIAS.is_match(&id),
        // Freehand passes the model to whichever API it is signed in to.
        "freehand" => true,
        _ => !id.starts_with("codex-") && !id.starts_with("claude-provider-"),
    };
    answer(runs, !runs)
}

/// The refusal for a model somebody chose that `provider` cannot run, `None`
/// when it can (or is no model).
pub fn mismatch(provider: &str, requested: &str) -> Option<String> {
    let answer = resolve_for_provider(&Js::str(provider), &Js::str(requested)).ok()?;
    if answer.prop("coerced") != Js::Bool(true) {
        return None;
    }
    let agent = match provider {
        "claude" => "Claude",
        "codex" => "Codex",
        "copilot" => "Copilot",
        _ => "Freehand",
    };
    let model = js_trim(requested);
    Some(format!(
        "The model {model} can't be used with {agent}. Pick one of {agent}'s models, or leave the model out."
    ))
}

/// [`resolve_for_provider`] for a model that somebody chose: one `provider`
/// cannot run is an error, not a drop.
pub fn resolve_chosen(provider: &Js, requested: &Js) -> Result<Js, String> {
    let answer = resolve_for_provider(provider, requested)?;
    if answer.prop("coerced") == Js::Bool(true) {
        let model = answer.prop("requestedModel");
        let refusal =
            mismatch(text(provider).unwrap_or_default(), text(&model).unwrap_or_default());
        return Err(refusal.unwrap_or_default());
    }
    Ok(answer)
}

/// The long-context window a Copilot model's tiered billing advertises, in the
/// SDK's camelCase or the runtime's snake_case names. Asking for that tier on
/// any other model leaves the session on normal limits.
pub fn long_context_limit(billing: &Js) -> Js {
    let record = |parent: &Js, names: [&str; 2]| {
        names
            .iter()
            .map(|name| if matches!(parent, Js::Obj(_)) { parent.prop(name) } else { Js::Undef })
            .find(|value| matches!(value, Js::Obj(_)))
            .unwrap_or(Js::Undef)
    };
    let tier =
        record(&record(billing, ["tokenPrices", "token_prices"]), ["longContext", "long_context"]);
    let limit = match tier.prop("contextMax") {
        Js::Undef | Js::Null => tier.prop("context_max"),
        limit => limit,
    };
    match limit {
        Js::Num(n) if n.is_finite() && n > 0.0 => limit,
        _ => Js::Undef,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_context_window_reads_the_1m_suffix() {
        let window = |id: Js| match claude_context_window(&id) {
            Js::Num(n) => n,
            other => panic!("{other:?}"),
        };
        assert_eq!(window(Js::str("sonnet[1m]")), 1_000_000.0);
        assert_eq!(window(Js::str("opus")), 200_000.0);
        assert_eq!(window(Js::Undef), 200_000.0);
    }

    #[test]
    fn a_chosen_model_that_does_not_fit_names_both() {
        let refused =
            |provider: &str, model: &str| resolve_chosen(&Js::str(provider), &Js::str(model));
        assert_eq!(
            refused("claude", "no-such-model-xyz").unwrap_err(),
            "The model no-such-model-xyz can't be used with Claude. Pick one of Claude's models, or leave the model out."
        );
        assert!(refused("codex", "claude-sonnet-4.6").unwrap_err().contains("with Codex"));
        assert!(refused("copilot", "claude-provider-default")
            .unwrap_err()
            .contains("with Copilot"));
        for (provider, model) in [
            ("claude", "claude-something-new"),
            ("claude", "sonnet"),
            ("codex", "gpt-9-new"),
            ("copilot", "no-such-model-xyz"),
            ("claude", "default"),
            ("codex", "provider-default"),
            ("copilot", ""),
        ] {
            assert!(refused(provider, model).is_ok(), "{provider} {model}");
        }
    }
}
