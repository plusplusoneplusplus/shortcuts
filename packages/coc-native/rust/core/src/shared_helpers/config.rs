use super::{array, number, object, string, text, truthy, undefined, units};
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

pub(crate) fn registry() -> &'static Value {
    static REGISTRY: OnceLock<Value> = OnceLock::new();
    REGISTRY.get_or_init(|| serde_json::from_str(include_str!("config-registry.json")).unwrap())
}

fn path<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    let mut current = value;
    for segment in key.split('.') {
        current = current.as_object()?.get(segment)?;
    }
    Some(current)
}

fn set_path(value: &mut Value, segments: &[&str], leaf: Value) {
    if !value.is_object() {
        *value = json!({});
    }
    if segments.len() == 1 {
        value[segments[0]] = leaf;
    } else {
        let child = value.as_object_mut().unwrap().entry(segments[0]).or_insert(json!({}));
        set_path(child, &segments[1..], leaf);
    }
}

fn default_tree(leaves: &[Value], nested: bool) -> Value {
    let mut sections: Vec<(String, Vec<Value>)> = Vec::new();
    let mut out = Map::new();
    for leaf in leaves {
        let key = leaf["key"].as_str().unwrap();
        if let Some((section, rest)) = key.split_once('.') {
            if let Some((_, children)) = sections.iter_mut().find(|(name, _)| name == section) {
                let mut child = leaf.clone();
                child["key"] = json!(rest);
                children.push(child);
            } else {
                let mut child = leaf.clone();
                child["key"] = json!(rest);
                sections.push((section.into(), vec![child]));
            }
        } else if leaf["hasDefault"] == true {
            out.insert(key.into(), leaf["default"].clone());
        } else if nested && leaf.get("runtime").is_none() && !truthy(&leaf["customMerge"]) {
            out.insert(key.into(), super::absent());
        }
    }
    for (section, children) in sections {
        let value = default_tree(&children, true);
        if value.as_object().unwrap().values().any(|value| !undefined(value)) {
            out.insert(section, value);
        }
    }
    Value::Object(out)
}

fn flatten_facts(facts: &Value, prefix: &str, out: &mut Vec<Value>) {
    for entry in array(facts) {
        let name = text(&entry[0]);
        let key = if prefix.is_empty() { name } else { format!("{prefix}.{name}") };
        if let Some(leaf) = entry[1].get("leaf") {
            let mut leaf = leaf.clone();
            leaf["key"] = json!(key);
            leaf["hasDefault"] = json!(leaf.get("default").is_some_and(|value| !undefined(value)));
            out.push(leaf);
        } else {
            flatten_facts(&entry[1], &key, out);
        }
    }
}

fn nullable(spec: &Value, value: &Value) -> bool {
    spec["nullable"] == true && (value.is_null() || undefined(value))
}

fn error_message(key: &str, spec: &Value) -> String {
    if truthy(&spec["message"]) {
        return text(&spec["message"]);
    }
    let base = match spec["kind"].as_str().unwrap_or("") {
        "string" if spec["nonEmpty"] == true => format!("{key} must be a non-empty string"),
        "string" if spec.get("maxLength").is_some() => {
            format!("{key} must be a string of at most {} characters", spec["maxLength"])
        }
        "string" => format!("{key} must be a string"),
        "number"
            if spec["integer"] == true
                && spec.get("min").is_some()
                && spec.get("max").is_some() =>
        {
            format!("{key} must be an integer between {} and {}", spec["min"], spec["max"])
        }
        "number" if spec["integer"] == true && spec.get("min").is_some() => {
            format!("{key} must be a positive integer (\u{2265} {})", spec["min"])
        }
        "number" if spec.get("gt").is_some() => {
            format!("{key} must be a number greater than {}", spec["gt"])
        }
        "number" => format!("{key} must be a number"),
        "enum" => format!(
            "{key} must be one of: {}",
            array(&spec["values"]).iter().map(text).collect::<Vec<_>>().join(", ")
        ),
        _ => format!("{key} must be a boolean"),
    };
    if spec["nullable"] == true {
        format!("{base}, or null to clear")
    } else {
        base
    }
}

fn validate_auto(value: &Value) -> Option<String> {
    let prefix = "agentProviderRouting.auto";
    if !object(value) {
        return Some(format!("{prefix} must be an object"));
    }
    if let Some(rules) = value.get("rules").filter(|value| !undefined(value)) {
        if !rules.is_array() {
            return Some(format!("{prefix}.rules must be an array"));
        }
        for (index, rule) in array(rules).iter().enumerate() {
            let key = format!("{prefix}.rules[{index}]");
            if !object(rule) {
                return Some(format!("{key} must be an object"));
            }
            if !super::provider::concrete(&rule["provider"]) {
                return Some(format!(
                    "{key}.provider must be one of: copilot, codex, claude, freehand"
                ));
            }
            if rule.get("enabled").is_some_and(|value| !undefined(value) && !value.is_boolean()) {
                return Some(format!("{key}.enabled must be a boolean"));
            }
            if let Some(value) =
                rule.get("minimumRemainingPercent").filter(|value| !undefined(value))
            {
                if !percent(value) {
                    return Some(format!(
                        "{key}.minimumRemainingPercent must be an integer between 0 and 100"
                    ));
                }
            }
            if let Some(guard) = rule.get("weeklyGuard").filter(|value| !undefined(value)) {
                if !object(guard) {
                    return Some(format!("{key}.weeklyGuard must be an object"));
                }
                if guard
                    .get("enabled")
                    .is_some_and(|value| !undefined(value) && !value.is_boolean())
                {
                    return Some(format!("{key}.weeklyGuard.enabled must be a boolean"));
                }
                if let Some(value) =
                    guard.get("minimumRemainingPercent").filter(|value| !undefined(value))
                {
                    if !percent(value) {
                        return Some(format!("{key}.weeklyGuard.minimumRemainingPercent must be an integer between 0 and 100"));
                    }
                }
            }
        }
    }
    if value
        .get("fallbackProvider")
        .is_some_and(|value| !undefined(value) && !super::provider::concrete(value))
    {
        return Some(format!(
            "{prefix}.fallbackProvider must be one of: copilot, codex, claude, freehand"
        ));
    }
    None
}

fn percent(value: &Value) -> bool {
    let number = number(value);
    number.is_finite() && number.fract() == 0.0 && (0.0..=100.0).contains(&number)
}

fn validate_style_overrides(value: &Value, ordered_keys: &Value) -> Option<String> {
    use crate::shared_reference::validate_chat_style_prompt_overrides;
    if value.is_null() || undefined(value) {
        return validate_chat_style_prompt_overrides(&Value::Null);
    }
    if !object(value) {
        return validate_chat_style_prompt_overrides(&json!(false));
    }
    let keys: Vec<_> = if ordered_keys.is_array() {
        array(ordered_keys).iter().map(text).collect()
    } else {
        value.as_object().unwrap().keys().cloned().collect()
    };
    for style in keys {
        let prompt = &value[&style];
        // Validation reads type and UTF-16 length, not prompt text.
        let prompt = if string(prompt) {
            json!(text(prompt))
        } else if undefined(prompt) {
            Value::Null
        } else {
            prompt.clone()
        };
        if let Some(error) = validate_chat_style_prompt_overrides(&json!({style: prompt})) {
            return Some(error);
        }
    }
    None
}

fn normalize_style_overrides(value: &Value) -> Value {
    use crate::shared_reference::{normalize_chat_style_prompt_overrides, normalize_style_units};
    let Some(object) = value.as_object().filter(|_| object(value)) else {
        return normalize_chat_style_prompt_overrides(&Value::Null);
    };
    let entries: Vec<_> = object
        .iter()
        .filter(|(_, value)| string(value))
        .map(|(style, value)| (style.clone(), units(value)))
        .collect();
    let json_entries = entries
        .iter()
        .map(|(style, prompt)| {
            String::from_utf16(prompt).map(|prompt| (style.clone(), json!(prompt)))
        })
        .collect::<Result<Map<_, _>, _>>();
    match json_entries {
        Ok(entries) => normalize_chat_style_prompt_overrides(&Value::Object(entries)),
        // The public unit API preserves lone surrogates that JSON strings cannot carry.
        Err(_) => Value::Object(
            normalize_style_units(entries)
                .into_iter()
                .map(|(style, prompt)| (style, super::wire("utf16", json!(prompt))))
                .collect(),
        ),
    }
}

fn custom(key: &str, value: &Value, ordered_keys: &Value) -> Option<String> {
    match key {
        "agentProviderRouting.auto" => validate_auto(value),
        "serve.webSocketOrigins" => {
            let valid = value.as_array().is_some_and(|origins| {
                origins.iter().all(|origin| {
                    origin.as_str().is_some_and(crate::config_file::is_valid_websocket_origin)
                })
            });
            (!valid).then(|| {
                "serve.webSocketOrigins must be a list of exact http(s) origins without paths, user info, or wildcards".into()
            })
        }
        "teamsIc3OwnCommands.workspaceId"
        | "teamsRouting.workspaceId"
        | "teamsReactionDelegation.workspaceId" => {
            let valid = string(value)
                && units(value).len() <= 256
                && text(value)
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte));
            (!valid).then(|| "Select a local workspace ID registered on this server.".into())
        }
        "teamsReactionDelegation.dispatcherSkill" => {
            let text = text(value);
            (!string(value)
                || units(value).len() > 256
                || (!text.is_empty()
                    && (!text.as_bytes()[0].is_ascii_alphanumeric()
                        || !text
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)))))
            .then(|| "Select one dispatcher skill by name, not a file path.".into())
        }
        "features.chatStylePrompts" => validate_style_overrides(value, ordered_keys),
        "claude.baseUrl" => {
            // Shared with coc-server's SettingService.CheckClaudeProxy.
            let valid = string(value) && coc_base::claude_proxy::is_valid_base_url(&text(value));
            (!valid).then(|| coc_base::claude_proxy::INVALID_BASE_URL.into())
        }
        "codex.baseUrl" => {
            let valid =
                string(value) && coc_base::claude_proxy::is_valid_codex_base_url(&text(value));
            (!valid).then(|| coc_base::claude_proxy::INVALID_CODEX_BASE_URL.into())
        }
        _ => None,
    }
}

fn validate(def: &Value, value: &Value, ordered_keys: &Value) -> Option<String> {
    let spec = &def["value"];
    let key = text(&def["key"]);
    let valid = match spec["kind"].as_str().unwrap_or("") {
        "boolean" => value.is_boolean(),
        "string" => {
            nullable(spec, value)
                || (string(value)
                    && (!truthy(&spec["nonEmpty"]) || !units(value).is_empty())
                    && spec
                        .get("maxLength")
                        .is_none_or(|max| units(value).len() as f64 <= number(max)))
        }
        "number" => {
            let n = number(value);
            nullable(spec, value)
                || ((value.is_number() || super::tag(value, "number").is_some())
                    && (!truthy(&spec["integer"]) || (n.is_finite() && n.fract() == 0.0))
                    && spec.get("gt").is_none_or(|bound| n > number(bound))
                    && spec.get("min").is_none_or(|bound| n >= number(bound))
                    && spec.get("max").is_none_or(|bound| n <= number(bound)))
        }
        "enum" => {
            nullable(spec, value)
                || (string(value)
                    && array(&spec["values"])
                        .iter()
                        .any(|candidate| units(candidate) == units(value)))
        }
        "custom" => return custom(&key, value, ordered_keys),
        _ => return None,
    };
    (!valid).then(|| {
        if spec["kind"] == "enum" && spec.get("message").is_some() {
            let base = text(&spec["message"]);
            if spec["nullable"] == true {
                format!("{base}, or null to clear")
            } else {
                base
            }
        } else {
            error_message(&key, spec)
        }
    })
}

/// Why `value` can't be saved as this setting (a registry leaf), if it can't.
pub(crate) fn refusal(leaf: &Value, value: &Value) -> Option<String> {
    validate(leaf, value, &Value::Null)
}

/// Whether saving `value` clears the setting instead.
fn clears(leaf: &Value, value: &Value) -> bool {
    let spec = &leaf["value"];
    spec["nullable"] == true
        && ((matches!(spec["kind"].as_str(), Some("number" | "string" | "enum"))
            && value.is_null())
            || (spec["kind"] == "string" && spec["clearOnEmpty"] == true && value == ""))
}

/// The value the config file keeps for an accepted one; `None` clears the setting.
pub(crate) fn stored(leaf: &Value, value: &Value) -> Option<Value> {
    if clears(leaf, value) {
        return None;
    }
    Some(match leaf["normalizer"].as_str() {
        Some(_) => normalize_style_overrides(value),
        None => value.clone(),
    })
}

pub(super) fn call(operation: &str, args: &Value) -> Result<Value, String> {
    Ok(match operation {
        "configDefaults" | "flattenConfig" => {
            let leaves = if args[0].is_array() {
                let mut leaves = Vec::new();
                flatten_facts(&args[0], "", &mut leaves);
                leaves
            } else {
                array(&registry()["leaves"]).to_vec()
            };
            if operation == "configDefaults" {
                default_tree(&leaves, args[1] == true)
            } else {
                json!(leaves)
            }
        }
        "validateSetting" => json!(validate(&args[0], &args[1], &args[2])),
        "configPath" => {
            let key = text(&args[1]);
            json!(path(&args[0], &key).is_some_and(|value| !undefined(value)))
        }
        "settingRead" => {
            let def = &args[0];
            let raw = path(&args[1], &text(&def["key"]));
            json!(if raw.is_some_and(
                |value| !undefined(value) && validate(def, value, &Value::Null).is_none()
            ) {
                "raw"
            } else if def.get("absentFallback").is_some_and(|value| !undefined(value)) {
                "absentFallback"
            } else {
                "default"
            })
        }
        "adminKeys" => json!(array(&registry()["leaves"])
            .iter()
            .filter(|leaf| leaf.get("runtime").is_some())
            .filter(|leaf| match args[0].as_str() {
                Some("namespace") => text(&leaf["key"]).contains('.'),
                Some("top") => !text(&leaf["key"]).contains('.'),
                _ => true,
            })
            .map(|leaf| leaf["key"].clone())
            .collect::<Vec<_>>()),
        "adminDefinitionIndex" => {
            json!(array(&args[0]).iter().position(|def| def["key"] == args[1]))
        }
        "featureTab" => args[0]["ui"].get("tab").cloned().unwrap_or(json!("features")),
        "featureSettings" => {
            let mut indexes: Vec<_> = array(&args[0])
                .iter()
                .enumerate()
                .filter(|(_, def)| {
                    def["ui"]["group"] == args[1]
                        && (undefined(&args[2])
                            || def["ui"].get("tab").unwrap_or(&json!("features")) == &args[2])
                })
                .map(|(index, _)| index)
                .collect();
            indexes.sort_by(|left, right| {
                (number(&args[0][*left]["ui"]["order"]) - number(&args[0][*right]["ui"]["order"]))
                    .partial_cmp(&0.0)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
            json!(indexes)
        }
        "settingApply" => json!({ "clear": clears(&args[0], &args[1]) }),
        "setPathPlan" => {
            let segments: Vec<_> = args[1].as_str().unwrap_or("").split('.').collect();
            let mut create = Vec::new();
            let mut current = Some(&args[0]);
            for (index, segment) in segments.iter().take(segments.len() - 1).enumerate() {
                current = current.and_then(|value| value.get(*segment));
                if current.is_none_or(|value| !value.is_object() || undefined(value)) {
                    create.push(index);
                    current = None;
                }
            }
            json!({"segments":segments,"create":create})
        }
        "deletePathPlan" => {
            let segments: Vec<_> = args[1].as_str().unwrap_or("").split('.').collect();
            json!({"segments":segments,"valid":segments.iter().take(segments.len()-1)
                .try_fold(&args[0],|current,segment| current.as_object()?.get(*segment))
                .is_some_and(|value| value.is_object())})
        }
        "normalizeCustomSetting" => normalize_style_overrides(&args[1]),
        "runtimeFlags" => {
            let mut flags = json!({});
            for leaf in array(&registry()["leaves"]) {
                if let Some(flag) = leaf["runtimeFlag"].as_str() {
                    let raw = path(&args[0], leaf["key"].as_str().unwrap());
                    let value = raw
                        .filter(|value| {
                            !undefined(value) && validate(leaf, value, &Value::Null).is_none()
                        })
                        .or_else(|| leaf.get("absentFallback"))
                        .or_else(|| leaf.get("default"))
                        .cloned()
                        .unwrap_or_else(super::absent);
                    set_path(&mut flags, &[flag], value);
                }
            }
            flags
        }
        _ => return Err(format!("Unknown config helper: {operation}")),
    })
}
