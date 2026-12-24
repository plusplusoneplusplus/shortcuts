//! Replays `fixtures/repo_groups/golden.json` (what coc's pre-port TypeScript
//! did to `group.json` and `project-order.json`, files on disk included) and
//! `context-golden.json` (project context, access requests, chat context,
//! extensions and remote repo mentions) against `core::repo_groups`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::{access, extensions, ops, values, GroupError};

fn golden() -> Js {
    Js::parse(include_str!("fixtures/repo_groups/golden.json")).unwrap()
}

fn items(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn map_strings(value: &Js, change: &dyn Fn(&str) -> String) -> Js {
    match value {
        Js::Str(s) => Js::Str(change(s)),
        Js::Arr(items) => Js::Arr(items.iter().map(|v| map_strings(v, change)).collect()),
        Js::Obj(entries) => {
            Js::Obj(entries.iter().map(|(k, v)| (k.clone(), map_strings(v, change))).collect())
        }
        other => other.clone(),
    }
}

/// Text for comparison; the same text for the same value in the same key order.
fn text(value: &Js) -> String {
    value.to_pretty_json().unwrap_or_default()
}

fn snapshot(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
    for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            snapshot(root, &entry.path(), out);
        } else if kind.is_file() {
            let path = entry.path();
            let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            out.insert(name, fs::read_to_string(entry.path()).unwrap());
        }
    }
}

#[cfg(unix)]
fn link(target: &Path, at: &Path) -> bool {
    std::os::unix::fs::symlink(target, at).is_ok()
}

/// Making links needs a privilege on Windows; without it the scenario is skipped.
#[cfg(windows)]
fn link(target: &Path, at: &Path) -> bool {
    std::os::windows::fs::symlink_dir(target, at).is_ok()
}

fn error_js(error: &GroupError) -> Js {
    let js = error.to_js();
    let name = match error {
        GroupError::Validation(_) => "RepoGroupValidationError",
        GroupError::AccessPolicy(_) => "RepoGroupAccessPolicyError",
        GroupError::Conflict { .. } => "APIError",
        _ => "Error",
    };
    let status = matches!(error, GroupError::Conflict { .. });
    Js::obj(vec![
        ("name", Js::str(name)),
        ("message", js.prop("message")),
        ("statusCode", if status { Js::Num(409.0) } else { Js::Undef }),
        ("code", js.prop("code")),
        ("details", js.prop("details")),
    ])
}

fn replay(scenario: &Js) {
    let dir = tempfile::tempdir().unwrap();
    let real = fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
    let real = real.strip_prefix(r"\\?\").unwrap_or(&real).to_owned();
    let root = Path::new(&real);
    let fill = |value: &Js| map_strings(value, &|s| s.replace("<DATA>", &real));
    let mask = |value: &Js| {
        map_strings(value, &|s| {
            if s.contains(&real) {
                s.replace(&real, "<DATA>").replace('\\', "/")
            } else {
                s.into()
            }
        })
    };
    for (name, body) in scenario.prop("files").spread_entries() {
        let path = root.join(&name);
        if name.ends_with('/') {
            fs::create_dir_all(&path).unwrap();
        } else {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, body.js_string()).unwrap();
        }
    }
    for (name, target) in scenario.prop("links").spread_entries() {
        if !link(&root.join(target.js_string()), &root.join(name)) {
            return;
        }
    }
    let name = scenario.prop("name").js_string();
    let data_dir = match scenario.prop("dataDir") {
        Js::Str(dir) => root.join(dir).to_string_lossy().into_owned(),
        _ => real.clone(),
    };
    let home = root.join("home").to_string_lossy().into_owned();
    let mut workspaces = items(&fill(&scenario.prop("workspaces")));
    let mut before = BTreeMap::new();
    snapshot(root, root, &mut before);
    for (at, step) in items(&scenario.prop("ops")).iter().enumerate() {
        let label = format!("{name}, op {at}: {}", text(&step.prop("op")));
        let op = fill(&step.prop("op")).spread(vec![
            ("workspaces", Js::Arr(workspaces.clone())),
            ("hostname", Js::str("test-host")),
            ("home", Js::str(&home)),
        ]);
        let kind = op.prop("op").js_string();
        let outcome = match kind.as_str() {
            "pack" | "save" => {
                extensions::run(&data_dir, &op).map_err(|error| GroupError::Plain(error.message))
            }
            _ => ops::run(&data_dir, &op, &step.prop("now").js_string()),
        };
        let (result, error) = match outcome {
            // The wrapper answers a missing group with no reminders.
            Ok(Js::Undef) if kind == "clearDueReminders" => (Js::Arr(Vec::new()), Js::Undef),
            Ok(value) => (value, Js::Undef),
            Err(error) => (Js::Undef, error_js(&error)),
        };
        if kind == "create" && result != Js::Undef {
            workspaces.push(result.clone());
        }
        assert_eq!(sorted(&mask(&error)), sorted(&step.prop("error")), "{label}");
        assert_eq!(sorted(&mask(&result)), sorted(&step.prop("result")), "{label}");

        let mut after = BTreeMap::new();
        snapshot(root, root, &mut after);
        let changed: BTreeMap<String, String> = after
            .iter()
            .filter(|(k, v)| before.get(*k) != Some(*v))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let expected: BTreeMap<String, String> = step
            .prop("changed")
            .spread_entries()
            .into_iter()
            .map(|(k, v)| (k, v.js_string()))
            .collect();
        assert_eq!(changed, expected, "{label}");
        before = after;
    }
}

/// Text with object keys sorted: results are compared as values, files as bytes.
fn sorted(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> =
                    entries.iter().map(|(k, v)| (k.clone(), sort(v))).collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    text(&sort(value))
}

#[test]
fn groups_change_as_the_typescript_changed_them() {
    let scenarios = items(&golden().prop("scenarios"));
    assert!(scenarios.len() >= 15);
    scenarios.iter().for_each(replay);
}

#[test]
fn project_context_works_as_the_typescript_did() {
    let golden = Js::parse(include_str!("fixtures/repo_groups/context-golden.json")).unwrap();
    let scenarios = items(&golden.prop("scenarios"));
    assert!(scenarios.len() >= 10);
    scenarios.iter().for_each(replay);
}

#[test]
fn values_parse_as_the_typescript_parsed_them() {
    let null = |value: Js| if value == Js::Undef { Js::Null } else { value };
    for case in items(&golden().prop("values")) {
        let args = items(&case.prop("args"));
        let arg = args[0].js_string();
        let name = case.prop("fn").js_string();
        let result = match name.as_str() {
            "isRepoGroupWorkspaceId" => Js::Bool(values::is_group_id(&arg)),
            "isEnvironmentId" => Js::Bool(values::is_environment_id(&arg)),
            "isProjectAppearanceKey" => Js::Bool(values::is_appearance_key(&arg)),
            "isSafeBranchName" => Js::Bool(values::is_safe_branch_name(&arg)),
            "repoUrlHasCredentials" => Js::Bool(values::url_has_credentials(&arg)),
            "redactUrlCredentials" => Js::Str(values::redact_url_credentials(&arg)),
            "normalizeProjectFilePath" => {
                values::normalize_file_path(&arg).map_or(Js::Null, Js::Str)
            }
            "parseModelChoice" => null(values::parse_model_choice(&args[0])),
            "parseSandboxSetupEntry" => null(values::parse_sandbox_setup_entry(&args[0])),
            "repoGroupRootsOverlap" => {
                Js::Bool(access::roots_overlap(&arg, &args[1].js_string(), &args[2].js_string()))
            }
            other => panic!("unknown function {other}"),
        };
        assert_eq!(
            text(&result),
            text(&case.prop("result")),
            "{name}({})",
            text(&case.prop("args"))
        );
    }
}
