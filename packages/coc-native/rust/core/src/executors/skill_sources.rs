//! The pure decisions of coc's `server/executors/skill-config-resolver.ts`
//! `resolveSkillConfig`: the global disabled-skill list read from
//! `preferences.json` (with the strict check), merging disabled-skill
//! lists, and the unified project > plugin > Global folder layers. coc keeps
//! the store and file reads (and `JSON.parse`), the per-folder checks and
//! the auto-detect deadline.

use serde_json::Value as Json;

pub const INVALID_GLOBAL_DISABLED_MESSAGE: &str = "Invalid global disabled skill configuration.";

/// The `globalDisabledSkills` of a parsed `preferences.json`, or the strict
/// check's error. Non-strict, any array is taken as is (its entries are not
/// checked) and anything else counts as none.
pub fn global_disabled_skills(prefs: &Json, strict: bool) -> Result<Vec<Json>, &'static str> {
    let listed = match prefs {
        Json::Object(map) => map.get("globalDisabledSkills"),
        _ => None,
    };
    if strict {
        let valid_prefs = prefs.is_object();
        let valid_list = match listed {
            None => true,
            Some(Json::Array(items)) => items.iter().all(Json::is_string),
            Some(_) => false,
        };
        if !valid_prefs || !valid_list {
            return Err(INVALID_GLOBAL_DISABLED_MESSAGE);
        }
    }
    Ok(match listed {
        Some(Json::Array(items)) => items.clone(),
        _ => Vec::new(),
    })
}

/// `SameValueZero` for values `JSON.parse` made: primitives by value, every
/// array or object distinct.
fn same_value_zero(a: &Json, b: &Json) -> bool {
    match (a, b) {
        (Json::Array(_) | Json::Object(_), _) | (_, Json::Array(_) | Json::Object(_)) => false,
        (Json::Number(x), Json::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

/// `[...new Set([...(existing ?? []), ...extra])]`.
pub fn merge_names(existing: Option<&[Json]>, extra: &[Json]) -> Vec<Json> {
    let mut merged: Vec<Json> = Vec::new();
    for value in existing.unwrap_or_default().iter().chain(extra) {
        if !merged.iter().any(|seen| same_value_zero(seen, value)) {
            merged.push(value.clone());
        }
    }
    merged
}

fn first_occurrences(dirs: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for dir in dirs {
        if !out.contains(&dir) {
            out.push(dir);
        }
    }
    out
}

/// The unified skill layers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnifiedLayers {
    /// Plugin folders, without empty and repeated entries.
    pub plugin_dirs: Vec<String>,
    /// Global folders, empty when the Global plugin is off.
    pub global_dirs: Vec<String>,
    /// Project, plugin and Global folders in that order, first occurrence wins.
    pub unified_dirs: Vec<String>,
}

pub fn unified_layers(
    project_dirs: &[String],
    plugin_dirs: &[String],
    global_dirs: &[String],
    global_enabled: bool,
) -> UnifiedLayers {
    let plugin_dirs = first_occurrences(plugin_dirs.iter().filter(|d| !d.is_empty()).cloned());
    let global_dirs = if global_enabled { global_dirs.to_vec() } else { Vec::new() };
    let unified_dirs =
        first_occurrences(project_dirs.iter().chain(&plugin_dirs).chain(&global_dirs).cloned());
    UnifiedLayers { plugin_dirs, global_dirs, unified_dirs }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strict_refuses_bad_shapes() {
        for prefs in [
            json!(null),
            json!([]),
            json!(7),
            json!("x"),
            json!({ "globalDisabledSkills": "a" }),
            json!({ "globalDisabledSkills": null }),
            json!({ "globalDisabledSkills": ["a", 1] }),
        ] {
            assert_eq!(
                global_disabled_skills(&prefs, true),
                Err(INVALID_GLOBAL_DISABLED_MESSAGE),
                "{prefs}"
            );
            assert!(global_disabled_skills(&prefs, false).is_ok());
        }
        assert_eq!(
            global_disabled_skills(&json!({ "globalDisabledSkills": ["a", 1] }), false),
            Ok(vec![json!("a"), json!(1)])
        );
        assert_eq!(global_disabled_skills(&json!({}), true), Ok(vec![]));
    }

    #[test]
    fn merge_keeps_first_occurrences() {
        let merged = merge_names(
            Some(&[json!("a"), json!("b")]),
            &[json!("b"), json!("c"), json!("a"), json!({}), json!({})],
        );
        assert_eq!(merged, vec![json!("a"), json!("b"), json!("c"), json!({}), json!({})]);
        assert_eq!(merge_names(None, &[]), Vec::<Json>::new());
    }

    #[test]
    fn unified_layers_dedupe_in_precedence_order() {
        let s = |v: &[&str]| v.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>();
        let layers =
            unified_layers(&s(&["p"]), &s(&["x", "", "x", "p", "y"]), &s(&["g", "y"]), true);
        assert_eq!(layers.plugin_dirs, s(&["x", "p", "y"]));
        assert_eq!(layers.unified_dirs, s(&["p", "x", "y", "g"]));
        let off = unified_layers(&s(&["p"]), &[], &s(&["g"]), false);
        assert_eq!(off.global_dirs, Vec::<String>::new());
        assert_eq!(off.unified_dirs, s(&["p"]));
    }
}
