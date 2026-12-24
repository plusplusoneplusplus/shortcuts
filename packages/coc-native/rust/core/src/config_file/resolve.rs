//! The config a file resolves to: each setting is the file's value, else the
//! base's, else its default. `null` in the file counts as not set, except for
//! where a value comes from ([`sources`]).

use std::sync::OnceLock;

use serde_json::Value;

use super::{is_editable, key_of, leaves, set_at};
use crate::ralph::json::Js;

/// Where a setting's value comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Default,
    File,
}

impl Source {
    pub fn as_str(self) -> &'static str {
        match self {
            Source::Default => "default",
            Source::File => "file",
        }
    }
}

fn is_custom_merge(leaf: &Value) -> bool {
    leaf["customMerge"] == true
}

/// The setting's value in a config, by its dotted key; `None` when not there.
pub fn value_at(config: &Js, key: &str) -> Option<Js> {
    let mut current = config;
    for segment in key.split('.') {
        current = current.get(segment)?;
    }
    (!matches!(current, Js::Undef)).then(|| current.clone())
}

/// The config without a file.
pub fn default_config() -> &'static Js {
    static DEFAULTS: OnceLock<Js> = OnceLock::new();
    DEFAULTS.get_or_init(|| {
        let mut config = Js::Obj(Vec::new());
        for leaf in leaves().iter().filter(|leaf| leaf["hasDefault"] == true) {
            let path: Vec<&str> = key_of(leaf).split('.').collect();
            set_at(&mut config, &path, Js::from_value(&leaf["default"]));
        }
        config
    })
}

/// The keys whose source is reported: the settings the dashboard may change
/// and the file-only ones, those outside a section first.
pub fn source_keys() -> &'static [&'static str] {
    static KEYS: OnceLock<Vec<&'static str>> = OnceLock::new();
    KEYS.get_or_init(|| {
        let editable = || leaves().iter().filter(|leaf| is_editable(leaf));
        let file_only = || {
            leaves().iter().filter(|leaf| {
                !is_editable(leaf) && !is_custom_merge(leaf) && leaf["sourceTracked"] != false
            })
        };
        let in_section = |leaf: &&'static Value| key_of(leaf).contains('.');
        let outside = |leaf: &&'static Value| !key_of(leaf).contains('.');
        editable()
            .filter(outside)
            .chain(file_only().filter(outside))
            .chain(editable().filter(in_section))
            .chain(file_only().filter(in_section))
            .map(key_of)
            .collect()
    })
}

/// Where each of the [`source_keys`] comes from, given the file's config.
pub fn sources(file: Option<&Js>) -> Vec<(&'static str, Source)> {
    let from_file = |key| file.is_some_and(|file| value_at(file, key).is_some());
    let source = |key| if from_file(key) { Source::File } else { Source::Default };
    source_keys().iter().map(|key| (*key, source(key))).collect()
}

/// The default of each of the [`source_keys`] that has one.
pub fn default_values() -> Vec<(&'static str, Js)> {
    source_keys().iter().filter_map(|key| Some((*key, value_at(default_config(), key)?))).collect()
}

/// The first of the values that is set.
fn first(values: [Option<Js>; 2]) -> Option<Js> {
    values.into_iter().flatten().find(|value| !value.is_nullish())
}

/// The config `file` makes of `base`.
pub fn merge(base: &Js, file: Option<&Js>) -> Js {
    let Some(file) = file else { return base.clone() };
    let either = |key: &str| first([value_at(file, key), value_at(base, key)]);
    let mut config = Js::Obj(Vec::new());
    for leaf in leaves().iter().filter(|leaf| !is_custom_merge(leaf)) {
        let default = (leaf["hasDefault"] == true && key_of(leaf).contains('.'))
            .then(|| Js::from_value(&leaf["default"]));
        if let Some(value) = either(key_of(leaf)).or(default) {
            let path: Vec<&str> = key_of(leaf).split('.').collect();
            set_at(&mut config, &path, value);
        }
    }
    const QUEUE: &[&str] =
        &["historyLimit", "restartPolicy", "restartPickupDelayMs", "quotaAutoPause"];
    const MODELS: &[&str] = &["enabled", "reasoningEfforts", "providers"];
    for (section, keys) in [("queue", QUEUE), ("models", MODELS)] {
        if file.prop(section).truthy() || base.prop(section).truthy() {
            let fields = keys
                .iter()
                .filter_map(|key| Some(((*key).to_owned(), either(&format!("{section}.{key}"))?)));
            config.set(section, Js::Obj(fields.collect()));
        }
    }
    if let Some(logging) = either("logging") {
        config.set("logging", logging);
    }
    let auto = auto_routing(
        value_at(base, "agentProviderRouting.auto").filter(|auto| !auto.is_nullish()),
        value_at(file, "agentProviderRouting.auto").filter(|auto| !auto.is_nullish()),
    );
    config.set("agentProviderRouting", Js::obj(vec![("auto", auto)]));
    config.set("store", Js::obj(vec![("backend", Js::str("sqlite"))]));
    config
}

fn auto_routing(base: Option<Js>, file: Option<Js>) -> Js {
    let base = base
        .or_else(|| value_at(default_config(), "agentProviderRouting.auto"))
        .unwrap_or(Js::Undef);
    let Some(file) = file else { return base };
    let or = |value: Js, other: Js| if value.is_nullish() { other } else { value };
    let rule = |rule: &Js| {
        let (minimum, guard) = (rule.prop("minimumRemainingPercent"), rule.prop("weeklyGuard"));
        let minimum = or(minimum, Js::Num(0.0));
        Js::obj(vec![
            ("provider", rule.prop("provider")),
            ("enabled", or(rule.prop("enabled"), Js::Bool(true))),
            ("minimumRemainingPercent", minimum.clone()),
            (
                "weeklyGuard",
                Js::obj(vec![
                    ("enabled", or(guard.prop("enabled"), Js::Bool(false))),
                    ("minimumRemainingPercent", or(guard.prop("minimumRemainingPercent"), minimum)),
                ]),
            ),
        ])
    };
    let rules = match file.prop("rules") {
        Js::Arr(rules) => Js::Arr(rules.iter().map(rule).collect()),
        _ => base.prop("rules"),
    };
    let fallback = or(file.prop("fallbackProvider"), base.prop("fallbackProvider"));
    Js::obj(vec![("fallbackProvider", fallback), ("rules", rules)])
}
