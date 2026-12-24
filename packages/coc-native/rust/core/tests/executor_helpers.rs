//! Replays `fixtures/executor_helpers/golden.json` (what coc's pre-port
//! TypeScript skill folder resolution, chat-style decision and title text
//! answered) against `core::executors`. Title prompts and cleanup deliberately
//! differ to preserve punctuation inside generated titles.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_native_core::executors::{self, chat_style, skill_config, title};
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/executor_helpers/golden.json")).unwrap()
}

/// A string the golden wrote as text or as `{"$u16": [units]}`.
fn units(value: &Value) -> Vec<u16> {
    match value {
        Value::String(s) => s.encode_utf16().collect(),
        Value::Object(map) => {
            map["$u16"].as_array().unwrap().iter().map(|u| u.as_u64().unwrap() as u16).collect()
        }
        other => panic!("not a string: {other}"),
    }
}

fn map_strings(value: &Value, f: &dyn Fn(&str) -> String) -> Value {
    match value {
        Value::String(s) => Value::String(f(s)),
        Value::Array(items) => Value::Array(items.iter().map(|v| map_strings(v, f)).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (f(k), map_strings(v, f))).collect::<Map<_, _>>())
        }
        other => other.clone(),
    }
}

fn subst(value: &Value, root: &str) -> Value {
    map_strings(value, &|s| {
        let replaced = s.replace("<root>", root);
        if cfg!(windows) && replaced != s {
            replaced.replace('/', "\\")
        } else {
            replaced
        }
    })
}

fn scrub(value: &Value, root: &str) -> Value {
    let escaped = root.replace('\\', "\\\\");
    map_strings(value, &|s| {
        s.replace(&escaped, "<root>")
            .replace(root, "<root>")
            .replace("\\\\", "/")
            .replace('\\', "/")
    })
}

/// Staged folder names hash absolute paths; mask them when the root moved.
fn mask_hashes(value: &Value) -> Value {
    let re = regex::Regex::new(r"(skills-effective/|^)[0-9a-f]{16}(-claude-plugin)?").unwrap();
    map_strings(value, &|s| re.replace_all(s, "$1<hash>$2").into_owned())
}

#[test]
fn pure_operations_match_the_typescript() {
    let golden = golden();
    let mut failures = Vec::new();
    for case in golden["cases"].as_array().unwrap() {
        let out = executors::call(case["op"].as_str().unwrap(), &case["args"]).unwrap();
        // The golden was recorded with POSIX paths.
        if cfg!(windows) && case["op"] != "resolveEffectiveSkills" {
            continue;
        }
        if out.as_ref() != case.get("out") {
            failures.push(format!("{case}\n  got {out:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

fn seed(golden: &Value, root: &Path) {
    let _ = fs::remove_dir_all(root);
    for file in golden["files"].as_array().unwrap() {
        let path = root.join(file[0].as_str().unwrap());
        match &file[1] {
            Value::Null => fs::create_dir_all(&path).unwrap(),
            text => {
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(&path, text.as_str().unwrap()).unwrap();
            }
        }
    }
}

fn tree(dir: &Path) -> Value {
    if !dir.exists() {
        return Value::Null;
    }
    let mut names: Vec<_> =
        fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    let mut out = Map::new();
    for name in names {
        let path = dir.join(&name);
        let meta = fs::symlink_metadata(&path).unwrap();
        let value = if meta.file_type().is_symlink() {
            json!({ "link": fs::read_link(&path).unwrap().to_string_lossy() })
        } else if meta.is_dir() {
            tree(&path)
        } else {
            Value::String(fs::read_to_string(&path).unwrap())
        };
        out.insert(name, value);
    }
    Value::Object(out)
}

/// On Windows skills are copied, not linked: expect the linked folder's tree.
fn expected_tree(value: &Value, root: &str) -> Value {
    match value {
        Value::Object(map) if cfg!(windows) && map.contains_key("link") => {
            let target = subst(&map["link"], root);
            scrub(&tree(Path::new(target.as_str().unwrap())), root)
        }
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), expected_tree(v, root))).collect())
        }
        other => other.clone(),
    }
}

fn set_mtime(dir: &Path, when: SystemTime) {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().write(true).custom_flags(0x0200_0000).open(dir).unwrap()
    };
    #[cfg(not(windows))]
    let file = fs::File::open(dir).unwrap();
    file.set_times(fs::FileTimes::new().set_modified(when)).unwrap();
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

#[test]
fn skill_folders_match_the_typescript() {
    let golden = golden();
    let root_path =
        fs::canonicalize(std::env::temp_dir()).unwrap().join("coc-executor-skills-golden");
    let root = root_path.to_string_lossy().into_owned();
    let root = root.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(root);
    let root_path = PathBuf::from(&root);
    seed(&golden, &root_path);
    let exact = golden["root"].as_str() == Some(root.replace('\\', "/").as_str());
    let compare = |value: Value| if exact { value } else { mask_hashes(&value) };
    let mut failures = Vec::new();

    #[cfg(unix)]
    std::os::unix::fs::symlink(
        root_path.join("home/Library/CloudStorage/OneDrive-Business"),
        root_path.join("home/Library/CloudStorage/OneDrive-Linked"),
    )
    .ok();
    for case in golden["oneDrive"].as_array().unwrap() {
        let homedir = subst(&case["homedir"], &root);
        let homedir = homedir.as_str().unwrap();
        let roots = skill_config::list_onedrive_cloud_roots(
            &skill_config::onedrive_cloud_storage_dir(homedir),
        )
        .unwrap_or_default();
        let mut got = skill_config::onedrive_skill_candidates(homedir, &roots);
        // The linked root above is this replay's own addition.
        got.retain(|c| !c.contains("OneDrive-Linked"));
        let got = scrub(&json!(got), &root);
        if got != case["out"] {
            failures.push(format!("oneDrive {}\n  got {got}", case["homedir"]));
        }
    }
    #[cfg(unix)]
    {
        let roots =
            skill_config::list_onedrive_cloud_roots(&format!("{root}/home/Library/CloudStorage"))
                .unwrap();
        assert!(
            roots.contains(&"OneDrive-Linked".to_owned()),
            "a linked OneDrive root counts: {roots:?}"
        );
        fs::remove_file(root_path.join("home/Library/CloudStorage/OneDrive-Linked")).unwrap();
    }

    for case in golden["unified"].as_array().unwrap() {
        let input = subst(&case["input"], &root);
        if case.get("before").is_some() {
            let effective = Path::new(input["dataDir"].as_str().unwrap()).join("skills-effective");
            for i in 0..21 {
                let dir = effective.join(format!("old-{i:02}"));
                fs::create_dir_all(&dir).unwrap();
                fs::create_dir_all(effective.join(format!("old-{i:02}-claude-plugin"))).unwrap();
                let day = Duration::from_secs(86_400);
                // 2026-01-01T00:00:00Z plus `i` days, as the generator set.
                set_mtime(&dir, UNIX_EPOCH + Duration::from_secs(1_767_225_600) + day * i);
            }
        }
        let found = skill_config::unified_skills(
            input["dataDir"].as_str().unwrap(),
            &strings(&input["projectDirs"]),
            &strings(&input["pluginDirs"]),
            &strings(&input["globalDirs"]),
            &strings(&input["disabledSkills"]),
        )
        .unwrap();
        let got =
            compare(scrub(&json!({ "staged": found.staged, "shadowed": found.shadowed }), &root));
        let want = compare(case["out"].clone());
        if got != want {
            failures.push(format!("unified {}\n  want {want}\n  got  {got}", case["name"]));
        }
        let effective = Path::new(input["dataDir"].as_str().unwrap()).join("skills-effective");
        let got_tree = compare(scrub(&tree(&effective), &root));
        let want_tree = compare(expected_tree(&case["tree"], &root));
        if got_tree != want_tree {
            failures.push(format!(
                "unified tree {}\n  want {want_tree}\n  got  {got_tree}",
                case["name"]
            ));
        }
    }

    for case in golden["paths"].as_array().unwrap() {
        let input = subst(&case["input"], &root);
        let text = |key: &str| input.get(key).and_then(Value::as_str);
        let list = |key: &str| input.get(key).and_then(Value::as_array).map(Vec::as_slice);
        let args = skill_config::SkillPathsArgs {
            data_dir: text("dataDir"),
            homedir: text("homedir").unwrap(),
            repo_group_members: list("repoGroupMembers").unwrap_or_default(),
            workspace_root_path: text("workspaceRootPath"),
            extra_skill_folders: list("extraSkillFolders"),
            global_extra_folders: list("globalExtraFolders"),
            auto_detect_default_folders: input.get("autoDetectDefaultFolders")
                != Some(&Value::Bool(false)),
            bundled_dir: text("bundledDir"),
        };
        let got = scrub(&Value::Array(skill_config::effective_skill_paths(&args)), &root);
        if got != case["out"] {
            failures.push(format!("paths {}\n  want {}\n  got  {got}", case["name"], case["out"]));
        }
    }

    let _ = fs::remove_dir_all(&root_path);
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// The wrapper's slimming of a stored value read as `typeof … === 'number'`.
fn number(value: Option<&Value>) -> Value {
    match value {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => Value::Null,
    }
}

fn plain(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(s)) => Value::String(s.clone()),
        Some(v @ Value::Object(_)) if v.get("$u16").is_some() => {
            Value::String(String::from_utf16_lossy(&units(v)))
        }
        _ => Value::Null,
    }
}

#[test]
fn chat_style_decision_matches_the_typescript() {
    let golden = golden();
    let mut failures = Vec::new();
    for case in golden["chatStyle"].as_array().unwrap() {
        let block = case.get("block").map(units);
        let process = case.get("process");
        let context = process.and_then(|p| p["metadata"].get("chatStyleContext"));
        let context = context.filter(|c| c.is_object() || c.is_array());
        let fields = context.map(|c| {
            json!({
                "style": plain(c.get("style")),
                "turnIndex": number(c.get("turnIndex")),
                "throughTurnIndex": number(c.get("throughTurnIndex")),
                "injectedAt": plain(c.get("injectedAt")),
            })
        });
        let context_block =
            context.and_then(|c| c.get("block")).filter(|b| !b.is_null()).map(units);
        let empty = Vec::new();
        let turns = process.and_then(|p| p["conversationTurns"].as_array()).unwrap_or(&empty);
        let slim: Vec<Value> = turns
            .iter()
            .map(|t| {
                json!({
                    "turnIndex": number(t.get("turnIndex")),
                    "role": plain(t.get("role")),
                    "displayOnly": t.get("displayOnly") == Some(&Value::Bool(true)),
                    "timeline": t.get("timeline").and_then(Value::as_array).unwrap_or(&empty).iter()
                        .filter(|i| i["type"] == "compaction")
                        .map(|i| json!({ "type": "compaction", "compaction": { "phase": plain(i["compaction"].get("phase")) } }))
                        .collect::<Vec<_>>(),
                })
            })
            .collect();
        let len = block.as_ref().map_or(0, Vec::len);
        let openings: Vec<Vec<u16>> = turns
            .iter()
            .map(|t| {
                t.get("content")
                    .map(units)
                    .map(|u| u[..u.len().min(len)].to_vec())
                    .unwrap_or_default()
            })
            .collect();
        let compaction = process.and_then(|p| p["metadata"].get("compaction")).map(|c| {
            json!({
                "state": plain(c.get("state")),
                "completedAt": match c.get("completedAt") {
                    Some(Value::String(s)) => Value::String(s.clone()),
                    Some(Value::Bool(true)) => Value::Bool(true),
                    _ => Value::Null,
                },
            })
        });
        let got = chat_style::should_inject(
            case["selected"].as_str().unwrap(),
            block.as_deref(),
            case["canResume"].as_bool().unwrap(),
            &chat_style::StoredStyleContext {
                fields: fields.as_ref(),
                block: context_block.as_deref(),
            },
            &slim,
            &openings,
            compaction.as_ref(),
        );
        if Value::Bool(got) != case["out"] {
            failures.push(format!("{case}\n  got {got}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn titles_match_the_typescript() {
    let golden = golden();
    for case in golden["scriptTitles"].as_array().unwrap() {
        assert_eq!(
            title::derive_script_title(&units(&case["script"])),
            units(&case["out"]),
            "{case}"
        );
    }

    for case in golden["titlePrompts"].as_array().unwrap() {
        let prompt = title::title_prompt(&units(&case["user"]), &units(&case["assistant"]));
        assert_eq!(prompt, units(&case["prompt"]), "{case}");
        let cleaned = title::clean_title(&units(&case["answer"]));
        let want = if case["title"].is_null() { Vec::new() } else { units(&case["title"]) };
        assert_eq!(cleaned, want, "{case}");
    }
}

#[test]
fn generated_title_cleanup_preserves_inner_punctuation() {
    for (answer, expected) in [
        ("Created count.txt with lines 1, 2, 3", "Created count.txt with lines 1, 2, 3"),
        ("Update v3.5.", "Update v3.5"),
        ("  \"Quoted title.\"  ", "Quoted title"),
        ("Use e.g.", "Use e.g"),
        ("中文标题。", "中文标题"),
        ("Keep \"quoted\" text.", "Keep \"quoted\" text"),
        ("'Keep count.txt'", "Keep count.txt"),
        ("“Quoted title”。", "Quoted title"),
        ("Unmatched \"quote.", "Unmatched \"quote"),
        ("Wait..", "Wait."),
        ("Wait...", "Wait"),
        ("...", ""),
    ] {
        assert_eq!(
            title::clean_title(&answer.encode_utf16().collect::<Vec<_>>()),
            expected.encode_utf16().collect::<Vec<_>>(),
            "{answer:?}"
        );
    }
}
