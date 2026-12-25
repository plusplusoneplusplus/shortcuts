//! CoC's config file (`~/.coc/config.yaml`): what it may hold, the config it
//! resolves to with the defaults, and changes to its settings.
//!
//! Both servers use this. coc's `config.ts` and `runtime-config-service.ts`
//! call it through [`run`]; coc-server answers `SettingService` with it. The
//! settings are the leaves of `shared_helpers/config-registry.json`: a new one
//! needs nothing here, unless its value is `custom` ([`schema`]) or a section
//! merges its fields by hand (`customMerge`, [`resolve`]).
//!
//! A value the file holds as a date is read as its ISO text, and as text it is
//! written back.

mod resolve;
mod schema;

use serde_json::Value;

use crate::js_yaml;
use crate::js_yaml_load;
use crate::ralph::json::Js;
use crate::shared_helpers::config::{refusal, registry, stored};
use crate::transcripts::json::Json;

pub use resolve::{default_config, default_values, merge, source_keys, sources, value_at, Source};
pub use schema::validate;

const RETIRED_PROVIDER: &str = "opencode";

pub fn is_valid_websocket_origin(origin: &str) -> bool {
    if origin.contains('*') || origin.trim() != origin {
        return false;
    }
    let Some((_, authority)) = origin.split_once("://") else { return false };
    if authority.is_empty() || authority.contains(['/', '?', '#', '@']) {
        return false;
    }
    let Ok(url) = url::Url::parse(origin) else { return false };
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == "/"
        && url.port_or_known_default().is_some()
}

/// The settings, in the registry's order.
fn leaves() -> &'static [Value] {
    registry()["leaves"].as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn key_of(leaf: &'static Value) -> &'static str {
    leaf["key"].as_str().unwrap_or_default()
}

/// Settings the dashboard may change.
fn is_editable(leaf: &Value) -> bool {
    leaf.get("runtime").is_some()
}

/// Whether `key` names a setting the dashboard may change.
pub fn is_editable_key(key: &str) -> bool {
    leaves().iter().any(|leaf| is_editable(leaf) && key_of(leaf) == key)
}

/// What a config file's text holds.
#[derive(Clone, Debug, PartialEq)]
pub struct Parsed {
    /// `None` for a file without settings.
    pub config: Option<Js>,
    /// It routed chats to the removed OpenCode provider, which was left out.
    pub dropped_retired_routing: bool,
}

/// Read a config file's text. The error names `file_path`.
pub fn parse(text: &str, file_path: &str) -> Result<Parsed, String> {
    let failed = |error: String| format!("Failed to parse {file_path}: {error}");
    let nothing = Parsed { config: None, dropped_retired_routing: false };
    let Some(document) = js_yaml_load::load(text).map_err(|e| failed(e.to_string()))? else {
        return Ok(nothing);
    };
    let config = document
        .to_json()
        .and_then(|json| Js::parse(&json.stringify()))
        .ok_or_else(|| failed("it holds a value that is not a setting".into()))?;
    if !matches!(config, Js::Obj(_) | Js::Arr(_)) {
        return Ok(nothing);
    }
    let (config, dropped_retired_routing) = without_retired_routing(config);
    let config =
        validate(&config).map_err(|error| format!("Failed to load {file_path}: {error}"))?;
    Ok(Parsed { config: Some(config), dropped_retired_routing })
}

fn without_retired_routing(mut config: Js) -> (Js, bool) {
    let retired = |provider: &Js| matches!(provider, Js::Str(name) if name == RETIRED_PROVIDER);
    let mut routing = config.prop("agentProviderRouting");
    let mut auto = routing.prop("auto");
    let mut dropped = false;
    if let Js::Arr(rules) = auto.prop("rules") {
        let kept: Vec<Js> =
            rules.iter().filter(|rule| !retired(&rule.prop("provider"))).cloned().collect();
        if kept.len() != rules.len() {
            auto.set("rules", Js::Arr(kept));
            dropped = true;
        }
    }
    if retired(&auto.prop("fallbackProvider")) {
        auto.remove("fallbackProvider");
        dropped = true;
    }
    if dropped {
        routing.set("auto", auto);
        config.set("agentProviderRouting", routing);
    }
    (config, dropped)
}

/// The config as the file's text.
pub fn dump(config: &Js) -> String {
    let json = config.stringify().and_then(|text| Json::parse(&text)).unwrap_or(Json::Null);
    js_yaml::dump(&json, -1)
}

/// A changed setting, and whether it needs a restart to apply.
#[derive(Clone, Debug, PartialEq)]
pub struct Effect {
    pub key: &'static str,
    pub runtime: &'static str,
}

impl Effect {
    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("field", Js::str(self.key)),
            ("runtime", Js::str(self.runtime)),
            ("requiresRestart", (self.runtime == "restartRequired").into()),
        ])
    }
}

/// Save `patch` into `config` and drop the settings in `remove`, which go back
/// to their defaults. Keys the dashboard may not change are passed over; a key
/// in both is saved. The error says what is wrong with the values, or with the
/// config they would make.
pub fn update(
    config: Option<Js>,
    patch: &[(String, Js)],
    remove: &[String],
) -> Result<(Js, Vec<Effect>), String> {
    let mut config = config.unwrap_or(Js::Obj(Vec::new()));
    let mut errors = Vec::new();
    let mut changes = Vec::new();
    let mut removed = Vec::new();
    for leaf in leaves().iter().filter(|leaf| is_editable(leaf)) {
        let key = key_of(leaf);
        if let Some((_, value)) = patch.iter().find(|(named, _)| named == key) {
            let value = value.stringify().and_then(|text| serde_json::from_str(&text).ok());
            let value = value.unwrap_or(Value::Null);
            match refusal(leaf, &value) {
                Some(error) => errors.push(error),
                None => changes.push((leaf, stored(leaf, &value))),
            }
        } else if remove.iter().any(|named| named == key) {
            removed.push((leaf, None));
        }
    }
    if !errors.is_empty() {
        return Err(errors.join("; "));
    }
    changes.append(&mut removed);
    if changes.is_empty() {
        return Err("No valid editable fields in patch".into());
    }
    let mut effects = Vec::with_capacity(changes.len());
    for (leaf, value) in changes {
        let path: Vec<&str> = key_of(leaf).split('.').collect();
        match value {
            Some(value) => set_at(&mut config, &path, Js::from_value(&value)),
            None => remove_at(&mut config, &path),
        }
        let runtime = leaf["runtime"].as_str().unwrap_or_default();
        effects.push(Effect { key: key_of(leaf), runtime });
    }
    validate(&config)?;
    Ok((config, effects))
}

fn set_at(target: &mut Js, path: &[&str], value: Js) {
    let [key, rest @ ..] = path else { return };
    if rest.is_empty() {
        return target.set(key, value);
    }
    let mut section = target.prop(key);
    if !matches!(section, Js::Obj(_)) {
        section = Js::Obj(Vec::new());
    }
    set_at(&mut section, rest, value);
    target.set(key, section);
}

fn remove_at(target: &mut Js, path: &[&str]) {
    let [key, rest @ ..] = path else { return };
    if rest.is_empty() {
        return target.remove(key);
    }
    let mut section = target.prop(key);
    if matches!(section, Js::Obj(_)) {
        remove_at(&mut section, rest);
        target.set(key, section);
    }
}

/// One operation for coc, by its `op` name.
pub fn run(op: &Js) -> Result<Js, String> {
    let given = |name: &str| Some(op.prop(name)).filter(|value| !value.is_nullish());
    let text = |name: &str| op.prop(name).js_string();
    Ok(match text("op").as_str() {
        "parse" => {
            let parsed = parse(&text("text"), &text("filePath"))?;
            Js::obj(vec![
                ("config", parsed.config.unwrap_or(Js::Undef)),
                ("droppedRetiredRouting", parsed.dropped_retired_routing.into()),
            ])
        }
        "validate" => validate(&op.prop("config"))?,
        "defaults" => default_config().clone(),
        "merge" => merge(&op.prop("base"), given("override").as_ref()),
        "sourceKeys" => Js::Arr(source_keys().iter().map(|key| Js::str(*key)).collect()),
        "sources" => {
            let sources = sources(given("config").as_ref()).into_iter();
            Js::obj(sources.map(|(key, source)| (key, Js::str(source.as_str()))).collect())
        }
        "update" => {
            let patch = op.prop("patch").spread_entries();
            let remove: Vec<String> =
                op.prop("remove").spread_entries().iter().map(|(_, key)| key.js_string()).collect();
            let (config, effects) = update(given("config"), &patch, &remove)?;
            let effects = Js::Arr(effects.iter().map(Effect::to_js).collect());
            Js::obj(vec![("config", config), ("effects", effects)])
        }
        other => return Err(format!("Unknown config file operation: {other}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    fn patch(text: &str) -> Vec<(String, Js)> {
        js(text).spread_entries()
    }

    #[test]
    fn a_change_keeps_the_rest_of_the_file() {
        let text = "mine: 1\nchat:\n  own: x\n  askUser:\n    enabled: false\nparallel: 3\n";
        let config = parse(text, "f").unwrap().config;
        let remove = ["chat.askUser.enabled".to_owned(), "nope".to_owned()];
        let (config, effects) = update(
            config,
            &patch(r#"{"parallel":7,"cron.enabled":false,"unknown":1,"serve.serverName":""}"#),
            &remove,
        )
        .unwrap();
        assert_eq!(
            dump(&config),
            "parallel: 7\nchat:\n  askUser: {}\n  own: x\nmine: 1\ncron:\n  enabled: false\n"
        );
        let named: Vec<_> = effects.iter().map(|e| (e.key, e.runtime)).collect();
        assert_eq!(
            named,
            [
                ("parallel", "live"),
                ("serve.serverName", "live"),
                ("cron.enabled", "restartRequired"),
                ("chat.askUser.enabled", "live"),
            ]
        );
    }

    #[test]
    fn refuses_values_and_configs_that_do_not_fit() {
        let error = update(None, &patch(r#"{"parallel":0,"output":"x"}"#), &[]).unwrap_err();
        assert_eq!(
            error,
            "parallel must be a number greater than 0; output must be one of: table, json, csv, markdown"
        );
        let error = update(None, &patch(r#"{"features.teamsReactionDelegation":true}"#), &[]);
        assert_eq!(
            error.unwrap_err(),
            "Invalid config file:\n  - teamsReactionDelegation.dispatcherSkill: Required when Teams reaction delegation is enabled: dispatcherSkill"
        );
        assert_eq!(update(None, &[], &[]).unwrap_err(), "No valid editable fields in patch");
    }

    #[test]
    fn reads_files() {
        let empty = Parsed { config: None, dropped_retired_routing: false };
        for text in ["", "# nothing\n", "null", "text", "5"] {
            assert_eq!(parse(text, "f").unwrap(), empty, "{text:?}");
        }
        let error = parse("parallel: x\nserve: { port: 0 }", "/c.yaml").unwrap_err();
        assert_eq!(
            error,
            "Failed to load /c.yaml: Invalid config file:\n  - parallel: Invalid input: expected number, received string\n  - serve.port: Too small: expected number to be >0"
        );
        assert!(parse("a: [", "/c.yaml").unwrap_err().starts_with("Failed to parse /c.yaml: "));
        let routed = parse(
            "agentProviderRouting:\n  auto:\n    fallbackProvider: opencode\n    rules: [{ provider: opencode }, { provider: codex }]\n",
            "f",
        )
        .unwrap();
        assert!(routed.dropped_retired_routing);
        assert_eq!(
            routed.config.unwrap().to_json(),
            r#"{"agentProviderRouting":{"auto":{"rules":[{"provider":"codex"}]}}}"#
        );
    }

    #[test]
    fn websocket_origins_are_exact_http_origins() {
        for origin in [
            "http://host.example.ts.net:4000",
            "https://host.example.ts.net:8443",
            "http://[::1]:4000",
        ] {
            assert!(is_valid_websocket_origin(origin), "{origin}");
        }
        for origin in [
            "",
            "*",
            "http://*.example.ts.net:4000",
            "ftp://host.example.ts.net:4000",
            "http://host.example.ts.net:4000/path",
            "http://host.example.ts.net:4000/",
            "http://user@host.example.ts.net:4000",
            "http://host.example.ts.net:4000?query",
            "http://host.example.ts.net:4000#fragment",
        ] {
            assert!(!is_valid_websocket_origin(origin), "{origin}");
        }

        let valid = parse(
            "serve:\n  webSocketOrigins:\n    - http://host.example.ts.net:4000\n",
            "/c.yaml",
        );
        assert!(valid.is_ok());
        let invalid = parse(
            "serve:\n  webSocketOrigins:\n    - http://host.example.ts.net:4000/path\n",
            "/c.yaml",
        );
        assert!(invalid.unwrap_err().contains("exact http(s) origins"));
    }
}
