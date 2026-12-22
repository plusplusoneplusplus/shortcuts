//! Replays `fixtures/language_servers/golden.json` (what the TypeScript
//! language-server definition code answered) against `language_servers`.
//! Definitions and validation results compare as JSON text, byte for byte.

use std::collections::HashMap;
use std::fs;

use coc_native_core::language_servers::{
    best_matching_pattern, built_in_definitions_json, detect_workspace_languages, file_extension,
    language_server_path_entry, matches_pattern, merge_with_built_ins_json,
    normalize_relative_path, pattern_specificity, resolve_language_id, select_for_file,
    select_for_workspace, validate_definition_json, validate_definitions_json,
    validate_search_paths_json, DetectionCandidate, SelectionCandidate,
    DETECTION_EXCLUDED_DIRECTORIES, DETECTION_MAX_DEPTH, DETECTION_MAX_ENTRIES, MAX_SEARCH_PATHS,
    MAX_SEARCH_PATH_LENGTH, TOOLCHAIN_PRESET_IDS,
};
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/language_servers/golden.json")).unwrap()
}

fn rows<'a>(g: &'a Value, key: &str) -> &'a Vec<Value> {
    g[key].as_array().unwrap_or_else(|| panic!("golden has no {key}"))
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().map(|x| s(x).to_owned()).collect()).unwrap_or_default()
}

#[test]
fn normalizes_paths_and_reads_extensions() {
    let g = golden();
    for row in rows(&g, "normalize") {
        assert_eq!(normalize_relative_path(s(&row["input"])), s(&row["out"]), "{row}");
    }
    for row in rows(&g, "extension") {
        assert_eq!(file_extension(s(&row["input"])), s(&row["out"]), "{row}");
    }
}

#[test]
fn matches_glob_patterns() {
    let g = golden();
    for row in rows(&g, "match") {
        assert_eq!(
            matches_pattern(s(&row["pattern"]), s(&row["path"])),
            row["out"].as_bool().unwrap(),
            "{row}"
        );
    }
    for row in rows(&g, "specificity") {
        assert_eq!(
            pattern_specificity(s(&row["pattern"])) as u64,
            row["out"].as_u64().unwrap(),
            "{row}"
        );
    }
    for row in rows(&g, "best") {
        let patterns = strings(&row["patterns"]);
        assert_eq!(best_matching_pattern(&patterns, s(&row["path"])), row["out"].as_str(), "{row}");
    }
}

fn candidates(v: &Value) -> Vec<SelectionCandidate> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|c| SelectionCandidate {
            id: s(&c["id"]).to_owned(),
            file_patterns: strings(&c["filePatterns"]),
            priority: c["priority"].as_f64(),
        })
        .collect()
}

fn indexes(v: &Value) -> Vec<usize> {
    v.as_array().unwrap().iter().map(|i| i.as_u64().unwrap() as usize).collect()
}

#[test]
fn selects_definitions_in_preference_order() {
    let g = golden();
    for row in rows(&g, "selectFile") {
        assert_eq!(
            select_for_file(&candidates(&row["candidates"]), s(&row["path"])),
            indexes(&row["out"]),
            "{row}"
        );
    }
    for row in rows(&g, "selectWorkspace") {
        assert_eq!(
            select_for_workspace(&candidates(&row["candidates"])),
            indexes(&row["out"]),
            "{row}"
        );
    }
}

#[test]
fn resolves_language_ids() {
    let g = golden();
    for row in rows(&g, "languageId") {
        let map: Option<HashMap<String, String>> = row
            .get("extensionLanguageIds")
            .and_then(Value::as_object)
            .map(|o| o.iter().map(|(k, v)| (k.clone(), s(v).to_owned())).collect());
        let out = resolve_language_id(map.as_ref(), &strings(&row["languageIds"]), s(&row["path"]));
        assert_eq!(out.as_deref(), row["out"].as_str(), "{row}");
    }
}

/// `path.resolve` follows the host flavour; the golden was recorded on POSIX.
#[cfg(unix)]
#[test]
fn walks_to_the_nearest_server_root() {
    use coc_native_core::language_servers::{resolve_server_root, server_root_probes};
    let g = golden();
    let cwd = s(&g["serverRootCwd"]);
    for row in rows(&g, "serverRoot") {
        let markers = strings(&row["markers"]);
        let existing = strings(&row["existing"]);
        let (_, probes) = server_root_probes(&markers, s(&row["root"]), s(&row["rel"]), cwd);
        let expected = strings(&row["probes"]);
        let walked: Vec<String> =
            probes.iter().take(expected.len()).map(|p| p.candidate.clone()).collect();
        assert_eq!(walked, expected, "{row}");
        let out = resolve_server_root(&markers, s(&row["root"]), s(&row["rel"]), cwd, |c| {
            existing.iter().any(|e| e == c)
        });
        assert_eq!(out, s(&row["out"]), "{row}");
    }
}

#[test]
fn ships_the_same_presets_and_layers_them() {
    let g = golden();
    assert_eq!(built_in_definitions_json(), s(&g["builtIns"]));
    assert_eq!(TOOLCHAIN_PRESET_IDS.to_vec(), strings(&g["toolchainIds"]));
    for row in rows(&g, "merge") {
        assert_eq!(merge_with_built_ins_json(s(&row["configured"])), s(&row["out"]), "{row}");
    }
}

#[test]
fn validates_definitions_like_the_schema() {
    let g = golden();
    for row in rows(&g, "validate") {
        let input = row["input"].as_str().unwrap_or("null");
        assert_eq!(validate_definition_json(input), s(&row["out"]), "{input}");
    }
    for row in rows(&g, "validateList") {
        let input = row["input"].as_str().unwrap_or("null");
        assert_eq!(validate_definitions_json(input), s(&row["out"]), "{input}");
    }
}

#[test]
fn validates_search_paths_and_builds_the_path_entry() {
    let g = golden();
    assert_eq!(MAX_SEARCH_PATHS as u64, g["maxSearchPaths"].as_u64().unwrap());
    assert_eq!(MAX_SEARCH_PATH_LENGTH as u64, g["maxSearchPathLength"].as_u64().unwrap());
    for row in rows(&g, "validateSearchPaths") {
        let win32 = s(&row["platform"]) == "win32";
        let input = row["input"].as_str().unwrap_or("null");
        assert_eq!(validate_search_paths_json(input, win32), s(&row["out"]), "{row}");
    }
    for row in rows(&g, "buildEnv") {
        let win32 = s(&row["platform"]) == "win32";
        let env: Vec<(String, Option<String>)> = strings(&row["envKeys"])
            .into_iter()
            .map(|k| {
                let v = row["env"][&k].as_str().map(str::to_owned);
                (k, v)
            })
            .collect();
        let entry =
            language_server_path_entry(&strings(&row["paths"]), win32, &env, s(&row["homeDir"]));
        match row["out"].as_object() {
            None => assert!(entry.is_none(), "{row}"),
            Some(out) => {
                let entry = entry.unwrap_or_else(|| panic!("no entry for {row}"));
                // The wrapper spreads the inherited environment and sets this key.
                assert_eq!(
                    out.get(&entry.key).and_then(Value::as_str),
                    Some(entry.value.as_str()),
                    "{row}"
                );
                let mut expected_keys = strings(&row["envKeys"]);
                if !expected_keys.contains(&entry.key) {
                    expected_keys.push(entry.key.clone());
                }
                assert_eq!(out.len(), expected_keys.len(), "{row}");
            }
        }
    }
}

fn detection_candidates(v: Option<&Value>) -> Vec<DetectionCandidate> {
    let built_ins: Value = serde_json::from_str(built_in_definitions_json()).unwrap();
    let list = v.unwrap_or(&built_ins);
    list.as_array()
        .unwrap()
        .iter()
        .map(|d| DetectionCandidate {
            id: s(&d["id"]).to_owned(),
            root_markers: strings(&d["rootMarkers"]),
            file_patterns: strings(&d["filePatterns"]),
        })
        .collect()
}

#[test]
fn detects_workspace_languages_in_temp_trees() {
    let g = golden();
    assert_eq!(DETECTION_EXCLUDED_DIRECTORIES.to_vec(), strings(&g["detectionExcluded"]));
    assert_eq!(DETECTION_MAX_DEPTH, g["detectionMaxDepth"].as_f64().unwrap());
    assert_eq!(DETECTION_MAX_ENTRIES, g["detectionMaxEntries"].as_f64().unwrap());
    for row in rows(&g, "detection") {
        let temp = tempfile::tempdir().unwrap();
        let ws = temp.path().join("ws");
        fs::create_dir(&ws).unwrap();
        let options = row.get("options").filter(|o| o.is_object());
        let definitions = options.and_then(|o| o.get("definitions"));
        if definitions.is_some_and(|d| d.as_array().unwrap().iter().any(|d| d["id"] == "up")) {
            fs::write(temp.path().join("outside"), "").unwrap();
        }
        for dir in strings(&row["dirs"]) {
            fs::create_dir_all(ws.join(dir)).unwrap();
        }
        for file in strings(&row["files"]) {
            let target = ws.join(&file);
            fs::create_dir_all(target.parent().unwrap()).unwrap();
            fs::write(target, "").unwrap();
        }
        let target = match row["root"].as_str() {
            Some(root) => ws.join(root),
            None => ws.clone(),
        };
        let out = detect_workspace_languages(
            target.to_str().unwrap(),
            &detection_candidates(definitions),
            options.and_then(|o| o["maxDepth"].as_f64()),
            options.and_then(|o| o["maxEntries"].as_f64()),
        );
        assert_eq!(out, strings(&row["out"]), "{}", s(&row["name"]));
    }
}
