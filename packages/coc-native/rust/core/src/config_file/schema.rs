//! What a config file may hold: every setting's type and range from the
//! registry, looser than what the dashboard accepts (no length limits), so
//! files that were fine stay fine. Unknown keys are kept, except in the Teams
//! task sections, which refuse them: they hold no credentials.

use std::sync::OnceLock;

use serde_json::Value;

use super::{key_of, leaves};
use crate::js_schema::{
    any, boolean, either, list, literal, map, number, object, one_of, text, Schema,
};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

const PROVIDERS: &[&str] = &["copilot", "codex", "claude", "freehand"];
const LOG_LEVELS: &[&str] = &["trace", "debug", "info", "warn", "error", "fatal"];
const STRICT_SECTIONS: &[&str] =
    &["teamsIc3OwnCommands", "teamsReactionDelegation", "teamsRouting"];

/// The config with its known keys first. The error lists every problem.
pub fn validate(config: &Js) -> Result<Js, String> {
    static SCHEMA: OnceLock<Schema> = OnceLock::new();
    SCHEMA.get_or_init(config_schema).parse(config).map_err(|issues| {
        let lines: Vec<String> = issues
            .iter()
            .map(|issue| format!("  - {}: {}", issue.dotted_path(), issue.message()))
            .collect();
        format!("Invalid config file:\n{}", lines.join("\n"))
    })
}

fn config_schema() -> Schema {
    let settings: Vec<_> =
        leaves().iter().map(|leaf| (key_of(leaf), leaf_schema(key_of(leaf), leaf))).collect();
    section(settings).open().field_rule(cross_rules)
}

/// An object of the settings, each by its key inside this section; the ones
/// with a dot are in sections of their own.
fn section(settings: Vec<(&'static str, Schema)>) -> Schema {
    type Group = (&'static str, Vec<(&'static str, Schema)>);
    enum Field {
        Leaf(&'static str, Schema),
        Section(Group),
    }
    let mut fields: Vec<Field> = Vec::new();
    for (key, schema) in settings {
        let Some((name, rest)) = key.split_once('.') else {
            fields.push(Field::Leaf(key, schema));
            continue;
        };
        let known = fields.iter_mut().find_map(|field| match field {
            Field::Section(group) if group.0 == name => Some(&mut group.1),
            _ => None,
        });
        match known {
            Some(group) => group.push((rest, schema)),
            None => fields.push(Field::Section((name, vec![(rest, schema)]))),
        }
    }
    let field = |field| match field {
        Field::Leaf(key, schema) => (key, schema.optional()),
        Field::Section((name, settings)) => {
            let inner = section(settings);
            let strict = STRICT_SECTIONS.contains(&name);
            (name, if strict { inner.strict() } else { inner.open() }.optional())
        }
    };
    object(fields.into_iter().map(field).collect())
}

fn leaf_schema(key: &str, leaf: &'static Value) -> Schema {
    let spec = &leaf["value"];
    match spec["kind"].as_str().unwrap_or_default() {
        "boolean" => boolean(),
        "string" => text(),
        "enum" => {
            let values = spec["values"].as_array().into_iter().flatten();
            let values: Vec<&'static str> = values.filter_map(Value::as_str).collect();
            // Built once per process, like the registry it comes from.
            let schema = one_of(Vec::leak(values));
            if spec["nullable"] == true {
                schema.nullable()
            } else {
                schema
            }
        }
        "number" => {
            let mut schema = number();
            if spec["integer"] == true {
                schema = schema.int();
            }
            if let Some(limit) = spec["gt"].as_f64() {
                schema = schema.above(limit);
            }
            if let Some(limit) = spec["min"].as_f64() {
                schema = schema.at_least(limit);
            }
            if let Some(limit) = spec["max"].as_f64() {
                schema = schema.at_most(limit);
            }
            schema
        }
        _ => custom(key),
    }
}

/// The settings whose type the registry can't say.
fn custom(key: &str) -> Schema {
    match key {
        "models.enabled" | "skills.defaultSkills" | "skills.globalExtraFolders" => list(text()),
        "serve.webSocketOrigins" => list(text().must(
            crate::config_file::is_valid_websocket_origin,
            "serve.webSocketOrigins entries must be exact http(s) origins without paths, user info, or wildcards",
        )),
        // Checked where they are read.
        "models.reasoningEfforts" | "models.providers" => any(),
        "logging" => logging(),
        "kusto.azureCli.account" => {
            text().max(2048).must(is_kusto_account, "Invalid Kusto Azure CLI account format").must(
                |value| js_trim(value) == value,
                "Kusto Azure CLI account must not contain surrounding whitespace",
            )
        }
        "kusto.azureCli.tenant" | "kusto.azureCli.subscription" => {
            either(vec![literal(Js::str("")), text().refine(is_guid)])
        }
        "agentProviderRouting.auto" => auto_routing(),
        "claude.baseUrl" => text().must(
            coc_base::claude_proxy::is_valid_base_url,
            "Expected an https:// URL, or http:// for this computer",
        ),
        "codex.baseUrl" => text().must(
            coc_base::claude_proxy::is_valid_codex_base_url,
            "Expected an http:// URL on this computer",
        ),
        "features.chatStylePrompts" => {
            let prompt = || text().nullable().optional();
            object(vec![
                ("human", prompt()),
                ("direct", prompt()),
                ("terse", prompt()),
                ("structured", prompt()),
            ])
            .open()
        }
        "teamsIc3OwnCommands.workspaceId"
        | "teamsRouting.workspaceId"
        | "teamsReactionDelegation.workspaceId" => {
            text().max(256).must(is_workspace_id, "Expected a local workspace ID")
        }
        "teamsReactionDelegation.dispatcherSkill" => {
            text().max(256).must(is_skill_name, "Expected a dispatcher skill name, not a file path")
        }
        other => unreachable!("no file schema for the custom setting {other}"),
    }
}

fn logging() -> Schema {
    let level = || one_of(LOG_LEVELS).optional();
    let store = object(vec![("level", level()), ("file", boolean().optional())]).open();
    object(vec![
        ("level", level()),
        ("dir", text().optional()),
        ("pretty", either(vec![literal(Js::str("auto")), boolean()]).optional()),
        ("stores", map(store.optional()).optional()),
    ])
    .open()
}

fn auto_routing() -> Schema {
    let percent = || number().int().at_least(0.0).at_most(100.0).optional();
    let guard =
        object(vec![("enabled", boolean().optional()), ("minimumRemainingPercent", percent())]);
    let rule = object(vec![
        ("provider", one_of(PROVIDERS)),
        ("enabled", boolean().optional()),
        ("minimumRemainingPercent", percent()),
        ("weeklyGuard", guard.open().optional()),
    ]);
    object(vec![
        ("rules", list(rule.open()).optional()),
        ("fallbackProvider", one_of(PROVIDERS).optional()),
    ])
    .open()
}

/// Settings that need another one.
fn cross_rules(config: &Js) -> Vec<(Vec<&'static str>, &'static str)> {
    let mut broken = Vec::new();
    let on = |name: &str| matches!(config.prop("features").prop(name), Js::Bool(true));
    let filled = |section: &str, name: &str| match config.prop(section).prop(name) {
        Js::Str(value) => !js_trim(&value).is_empty(),
        _ => false,
    };
    if on("teamsOutboundCompliance") && !filled("teamsOutboundCompliance", "prompt") {
        broken.push((
            vec!["teamsOutboundCompliance", "prompt"],
            "A nonblank decision prompt is required when outbound compliance check is enabled",
        ));
    }
    if on("teamsReactionDelegation") && !filled("teamsReactionDelegation", "dispatcherSkill") {
        broken.push((
            vec!["teamsReactionDelegation", "dispatcherSkill"],
            "Required when Teams reaction delegation is enabled: dispatcherSkill",
        ));
    }
    broken
}

fn is_kusto_account(value: &str) -> bool {
    !value.starts_with('-')
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/@-".contains(&b))
}

/// A UUID of any version.
fn is_guid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn is_workspace_id(value: &str) -> bool {
    value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

fn is_skill_name(value: &str) -> bool {
    value.bytes().next().is_none_or(|b| b.is_ascii_alphanumeric())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
