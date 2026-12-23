//! Replays `fixtures/notes_roots/golden.json`, recorded from the TypeScript
//! notes root and task root resolvers before the port (see
//! `fixtures/notes_roots/generate-golden.cjs`): path-only functions and
//! in-memory file system scenarios in both `path` flavours, then real temp
//! directory scenarios with this host's rules.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;

use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::notes_roots::{
    add_notes_root, canonicalize_existing_notes_directory, discover_task_derived_notes_roots,
    encode_root_path, list_notes_roots, remove_notes_root, resolve_all_task_roots,
    resolve_existing_task_roots, resolve_notes_root, resolve_task_root, task_derived_root_id,
    task_root_path_comparison_key, validate_notes_root_path, HostFs, RootFs, TaskRootOptions,
    MAX_ADDITIONAL_NOTES_ROOTS,
};
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/notes_roots/golden.json")).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

fn opt_s(v: &Value) -> Option<&str> {
    v.as_str()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| s(x).to_owned()).collect()
}

fn flavour(name: &str) -> NodePath<'static> {
    match name {
        "posix" => NodePath::new(false, "/cwd-unused"),
        "win32" => NodePath::new(true, "C:\\cwd-unused"),
        other => panic!("unknown flavour {other}"),
    }
}

fn options(v: &Value) -> TaskRootOptions<'_> {
    TaskRootOptions {
        data_dir: s(&v["dataDir"]),
        root_path: s(&v["rootPath"]),
        workspace_id: s(&v["workspaceId"]),
    }
}

fn to_json<T: serde::Serialize>(v: T) -> Value {
    serde_json::to_value(v).unwrap()
}

#[test]
fn pure_functions_match_typescript() {
    let golden = golden();
    let records = golden["pure"].as_array().unwrap();
    assert!(records.len() > 300);
    for r in records {
        let np = flavour(s(&r["flavour"]));
        let a = r["args"].as_array().unwrap();
        let actual = match s(&r["fn"]) {
            "resolveTaskRoot" => to_json(resolve_task_root(np, options(&a[0]))),
            "resolveAllTaskRoots" => {
                to_json(resolve_all_task_roots(np, options(&a[0]), &strings(&a[1])))
            }
            "taskRootPathComparisonKey" => {
                json!(task_root_path_comparison_key(np, s(&a[1]) == "win32", s(&a[0])))
            }
            "validateNotesRootPath" => json!(validate_notes_root_path(s(&a[0]))),
            "encodeRootPath" => json!(encode_root_path(s(&a[0]))),
            other => panic!("unknown fn {other}"),
        };
        assert_eq!(actual, r["result"], "{} {} {}", r["fn"], r["flavour"], r["args"]);
    }
}

#[test]
fn task_derived_ids_match_typescript() {
    let golden = golden();
    for r in golden["ids"].as_array().unwrap() {
        let id = task_derived_root_id(
            flavour("posix"),
            false,
            s(&r["workspaceId"]),
            s(&r["canonicalPath"]),
        );
        assert_eq!(id, s(&r["rootId"]));
    }
}

// ── Scenario driver ─────────────────────────────────────────────────────────

/// The generator's in-memory fs: exact keys only.
struct FakeFs(HashMap<String, Value>);

impl RootFs for FakeFs {
    fn is_dir(&self, path: &str) -> bool {
        self.0.get(path).is_some_and(|e| e["kind"] == "dir")
    }
    fn realpath(&self, path: &str) -> Option<String> {
        self.0.get(path).map(|e| opt_s(&e["real"]).unwrap_or(path).to_owned())
    }
    fn read_to_string(&self, path: &str) -> Option<String> {
        self.0.get(path).filter(|e| e["kind"] == "file").map(|e| s(&e["content"]).to_owned())
    }
}

struct Driver<'a> {
    np: NodePath<'a>,
    fs: &'a dyn RootFs,
    data_dir: String,
    workspaces: Vec<(String, String)>,
    prefs: RefCell<HashMap<String, Map<String, Value>>>,
    discovered: RefCell<Vec<String>>,
}

impl Driver<'_> {
    fn task_ids(&self, v: &Value) -> Value {
        match v {
            Value::Array(items) => Value::Array(items.iter().map(|x| self.task_ids(x)).collect()),
            Value::Object(o) if o.contains_key("$taskId") => {
                json!(self.discovered.borrow()[o["$taskId"].as_u64().unwrap() as usize])
            }
            other => other.clone(),
        }
    }

    fn workspace_root(&self, id: &str) -> Option<String> {
        self.workspaces.iter().find(|(w, _)| w == id).map(|(_, root)| root.clone())
    }

    fn additional(&self, id: &str) -> Vec<String> {
        self.prefs
            .borrow()
            .get(id)
            .and_then(|p| p.get("additionalNotesRoots"))
            .map(strings)
            .unwrap_or_default()
    }

    fn set_additional(&self, id: &str, roots: Vec<String>) {
        let mut prefs = self.prefs.borrow_mut();
        let entry = prefs.entry(id.to_owned()).or_default();
        entry.insert("additionalNotesRoots".into(), json!(roots));
    }

    /// One call, as `{ ok }` / `{ err: { kind, message } }` (+ `prefs`).
    fn call(&self, function: &str, args: &Value) -> Map<String, Value> {
        let a = self.task_ids(args);
        let a = a.as_array().unwrap();
        let np = self.np;
        let ok = |v: Value| -> Map<String, Value> {
            let mut m = Map::new();
            m.insert("ok".into(), v);
            m
        };
        let err = |kind: &str, message: &str| -> Map<String, Value> {
            let mut m = Map::new();
            m.insert("err".into(), json!({ "kind": kind, "message": message }));
            m
        };
        let mut rec;
        match function {
            "resolveExistingTaskRoots" => {
                rec = ok(to_json(resolve_existing_task_roots(
                    np,
                    self.fs,
                    options(&a[0]),
                    &strings(&a[1]),
                )));
            }
            "discoverTaskDerivedNotesRoots" => {
                let roots = discover_task_derived_notes_roots(
                    np,
                    self.fs,
                    &self.data_dir,
                    s(&a[0]),
                    opt_s(&a[1]),
                );
                *self.discovered.borrow_mut() = roots.iter().map(|r| r.root_id.clone()).collect();
                rec = ok(to_json(roots));
            }
            "canonicalizeExistingNotesDirectory" => {
                rec = ok(json!(canonicalize_existing_notes_directory(self.fs, s(&a[0]))));
            }
            "resolveNotesRoot" => {
                let additional = a[3].as_array().map(|_| strings(&a[3]));
                let result = resolve_notes_root(
                    np,
                    self.fs,
                    &self.data_dir,
                    s(&a[0]),
                    opt_s(&a[1]),
                    opt_s(&a[2]),
                    additional.as_deref(),
                );
                rec = ok(match result {
                    Ok(root) => to_json(root),
                    Err(e) => to_json(e),
                });
            }
            "setPrefs" => {
                self.prefs
                    .borrow_mut()
                    .insert(s(&a[0]).to_owned(), a[1].as_object().unwrap().clone());
                rec = ok(Value::Null);
            }
            "list" | "add" | "remove" => {
                let id = s(&a[0]);
                rec = match self.workspace_root(id) {
                    None => err("not-found", "Workspace not found"),
                    Some(root) => {
                        let existing = self.additional(id);
                        match function {
                            "list" => ok(json!({
                                "roots": list_notes_roots(np, self.fs, &self.data_dir, id, &root, &existing),
                                "maxAdditionalRoots": MAX_ADDITIONAL_NOTES_ROOTS,
                            })),
                            "add" => match add_notes_root(s(&a[1]), &existing) {
                                Ok(normalized) => {
                                    let mut next = existing.clone();
                                    next.push(normalized.clone());
                                    self.set_additional(id, next);
                                    ok(
                                        json!({ "rootId": normalized, "label": normalized, "isDefault": false }),
                                    )
                                }
                                Err(e) => err(e.kind.as_str(), &e.message),
                            },
                            _ => match remove_notes_root(
                                np,
                                self.fs,
                                &self.data_dir,
                                id,
                                &root,
                                s(&a[1]),
                                &existing,
                            ) {
                                Ok(normalized) => {
                                    self.set_additional(
                                        id,
                                        existing.into_iter().filter(|r| *r != normalized).collect(),
                                    );
                                    ok(Value::Null)
                                }
                                Err(e) => err(e.kind.as_str(), &e.message),
                            },
                        }
                    }
                };
                let prefs = self.prefs.borrow().get(id).cloned().unwrap_or_default();
                rec.insert("prefs".into(), Value::Object(prefs));
            }
            other => panic!("unknown call {other}"),
        }
        rec
    }
}

fn workspaces(v: &Value, map: impl Fn(&str) -> String) -> Vec<(String, String)> {
    v.as_array().unwrap().iter().map(|w| (s(&w["id"]).to_owned(), map(s(&w["rootPath"])))).collect()
}

fn expected(record: &Value) -> Map<String, Value> {
    let mut m = record.as_object().unwrap().clone();
    m.remove("fn");
    m.remove("args");
    m
}

#[test]
fn fake_fs_scenarios_match_typescript() {
    let golden = golden();
    let scenarios = golden["fakeFs"].as_array().unwrap();
    assert!(scenarios.len() > 10);
    for scenario in scenarios {
        let fs = FakeFs(
            scenario["fs"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect(),
        );
        let driver = Driver {
            np: flavour(s(&scenario["flavour"])),
            fs: &fs,
            data_dir: s(&scenario["dataDir"]).to_owned(),
            workspaces: workspaces(&scenario["workspaces"], str::to_owned),
            prefs: RefCell::default(),
            discovered: RefCell::default(),
        };
        for (i, record) in scenario["records"].as_array().unwrap().iter().enumerate() {
            let actual = driver.call(s(&record["fn"]), &record["args"]);
            assert_eq!(
                Value::Object(actual),
                Value::Object(expected(record)),
                "{} #{i} {} {}",
                scenario["name"],
                record["fn"],
                record["args"]
            );
        }
    }
}

// ── Host scenarios ──────────────────────────────────────────────────────────

const ROOT: &str = "<root>";

fn host_path(root: &str, value: &str) -> String {
    if value == ROOT {
        return root.to_owned();
    }
    match value.strip_prefix("<root>/") {
        Some(rest) => {
            let mut p = PathBuf::from(root);
            p.extend(rest.split('/'));
            p.to_string_lossy().into_owned()
        }
        None => value.to_owned(),
    }
}

fn resolve_args(v: &Value, root: &str) -> Value {
    match v {
        Value::String(x) => json!(host_path(root, x)),
        Value::Array(items) => Value::Array(items.iter().map(|x| resolve_args(x, root)).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, x)| (k.clone(), resolve_args(x, root))).collect())
        }
        other => other.clone(),
    }
}

/// `scenarios.cjs`'s `normalize`: `<root>`, `/` separators, `task:<n>` ids.
fn normalize(v: &Value, root: &str, ids: &mut Vec<String>) -> Value {
    match v {
        Value::String(x) => {
            let mut out = x.replace(root, ROOT);
            if out.starts_with(ROOT) {
                out = out.replace('\\', "/");
            }
            let re = regex::Regex::new("task:[0-9a-f]{64}").unwrap();
            let out = re
                .replace_all(&out, |c: &regex::Captures| {
                    let id = c[0].to_owned();
                    if !ids.contains(&id) {
                        ids.push(id.clone());
                    }
                    format!("task:<{}>", ids.iter().position(|x| *x == id).unwrap())
                })
                .into_owned();
            json!(out)
        }
        Value::Array(items) => {
            Value::Array(items.iter().map(|x| normalize(x, root, ids)).collect())
        }
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, x)| (k.clone(), normalize(x, root, ids))).collect())
        }
        other => other.clone(),
    }
}

fn canonical_temp(dir: &std::path::Path) -> String {
    let p = std::fs::canonicalize(dir).unwrap().to_string_lossy().into_owned();
    p.strip_prefix("\\\\?\\").map(str::to_owned).unwrap_or(p)
}

/// Creates the scenario's tree; false when the host refuses symlinks.
fn materialize(root: &str, setup: &Value) -> bool {
    for d in setup["dirs"].as_array().into_iter().flatten() {
        std::fs::create_dir_all(host_path(root, s(d))).unwrap();
    }
    for (f, content) in setup["files"].as_object().into_iter().flatten() {
        let path = PathBuf::from(host_path(root, f));
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, s(content)).unwrap();
    }
    for (link, target) in setup["symlinks"].as_object().into_iter().flatten() {
        let (link, target) = (host_path(root, link), host_path(root, s(target)));
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&target, &link);
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(&target, &link);
        if made.is_err() {
            return false;
        }
    }
    true
}

#[test]
fn host_scenarios_match_typescript() {
    let golden = golden();
    let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
    let np = NodePath::new(cfg!(windows), &cwd);
    for scenario in golden["host"].as_array().unwrap() {
        let temp = tempfile::tempdir().unwrap();
        let root = canonical_temp(temp.path());
        let name = s(&scenario["name"]);
        if !materialize(&root, &scenario["setup"]) {
            assert!(scenario["needsSymlinks"] == true, "{name}: setup failed");
            eprintln!("skipping {name}: symlinks unavailable on this host");
            continue;
        }
        let driver = Driver {
            np,
            fs: &HostFs,
            data_dir: host_path(&root, "<root>/data"),
            workspaces: workspaces(&scenario["workspaces"], |p| host_path(&root, p)),
            prefs: RefCell::default(),
            discovered: RefCell::default(),
        };
        let mut ids = Vec::new();
        for (i, record) in scenario["records"].as_array().unwrap().iter().enumerate() {
            let args = resolve_args(&record["args"], &root);
            let actual =
                normalize(&Value::Object(driver.call(s(&record["fn"]), &args)), &root, &mut ids);
            assert_eq!(
                actual,
                Value::Object(expected(record)),
                "{name} #{i} {} {}",
                record["fn"],
                record["args"]
            );
        }
    }
}
