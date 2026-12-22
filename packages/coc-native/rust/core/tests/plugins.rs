//! coc's plugin store logic, replayed against what the TypeScript it replaced
//! did. `fixtures/plugins/golden.json` was recorded by
//! `fixtures/plugins/generate-golden.cjs` over the pre-port
//! `packages/coc/src/server/plugins` build: pure parsing cases, state files,
//! enablement sequences, catalog browsing, records, and folder cases (plugin
//! manifests, marketplaces, tarballs, preview outlines) that each build their
//! tree in a fresh temp folder (`<ROOT>`).
//!
//! Path-shaped cases and folder cases run on Unix only: the golden's paths
//! use `/`, and the trees hold symlinks.

use std::fs;
use std::path::Path;

use coc_native_core::plugins::{manifest, spec, state, Json, PluginError, PluginErrorKind};
use serde_json::{json, Value};

fn golden_text() -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/plugins/golden.json");
    fs::read_to_string(path).unwrap()
}

#[cfg(unix)]
fn golden() -> Value {
    serde_json::from_str(&golden_text()).unwrap()
}

/// One golden case: as a `serde_json` value for reading fields, and as the
/// crate's JSON, which keeps key order, for comparing objects.
struct Case {
    v: Value,
    j: Json,
}

impl std::ops::Index<&str> for Case {
    type Output = Value;
    fn index(&self, key: &str) -> &Value {
        &self.v[key]
    }
}

impl Case {
    /// The field in key order.
    fn j(&self, key: &str) -> &Json {
        self.j.get(key).unwrap_or_else(|| panic!("case has no {key}"))
    }

    /// `args[i]` in key order.
    fn arg(&self, i: usize) -> Json {
        self.j("args").as_array().unwrap()[i].clone()
    }
}

fn cases(op: &str) -> Vec<Case> {
    let text = golden_text();
    let values: Value = serde_json::from_str(&text).unwrap();
    let ordered = Json::parse(&text).unwrap();
    let out: Vec<Case> = values["cases"]
        .as_array()
        .unwrap()
        .iter()
        .zip(ordered.get("cases").unwrap().as_array().unwrap())
        .filter(|(v, _)| v["op"] == op)
        .map(|(v, j)| Case { v: v.clone(), j: j.clone() })
        .collect();
    assert!(!out.is_empty(), "no golden cases for {op}");
    out
}

/// Compared as text, so key order counts.
fn same(actual: &Json, expected: &Json, what: &str) {
    assert_eq!(actual.stringify(), expected.stringify(), "{what}");
}

fn error_name(error: &PluginError) -> &'static str {
    match error.kind {
        PluginErrorKind::Input => "PluginInputError",
        PluginErrorKind::NotFound => "PluginNotFoundError",
        PluginErrorKind::Other => "Error",
    }
}

fn result_json(result: Result<Json, PluginError>) -> Json {
    match result {
        Ok(value) => Json::Obj(vec![("ok".into(), value)]),
        Err(error) => Json::Obj(vec![
            ("error".into(), Json::Str(error.message.clone())),
            ("name".into(), Json::Str(error_name(&error).into())),
        ]),
    }
}

/// `<ROOT>` for the temp folder, in a value's JSON text.
#[cfg(unix)]
fn unsub_json(value: &Json, root: &str) -> Json {
    Json::parse(&value.stringify().replace(root, "<ROOT>")).unwrap()
}

fn opt_str(value: &Value) -> Option<&str> {
    value.as_str()
}

#[test]
fn plugin_names_repos_and_paths() {
    for c in cases("isValidPluginName") {
        let name = c["args"][0].as_str().unwrap();
        assert_eq!(json!(manifest::is_valid_plugin_name(name)), c["result"], "{name:?}");
    }
    for c in cases("parseGitHubRepo") {
        let value = c["args"][0].as_str().unwrap();
        let actual = manifest::parse_github_repo(value)
            .map(|(owner, repo)| json!({ "owner": owner, "repo": repo }));
        assert_eq!(actual.unwrap_or(Value::Null), c["result"], "{value:?}");
    }
    for c in cases("normalizeRepoPath") {
        let p = c["args"][0].as_str().unwrap();
        assert_eq!(json!(manifest::normalize_repo_path(p)), c["result"], "{p:?}");
    }
}

#[test]
fn catalog_sources() {
    for c in cases("parsePluginSource") {
        let source = c.arg(0);
        let root = c["args"][1].as_str().unwrap();
        same(
            &manifest::parse_plugin_source(Some(&source), root),
            c.j("result"),
            &c["args"].to_string(),
        );
    }
}

#[test]
fn specs_links_keys_and_risk() {
    for c in cases("parseGitHubSpec") {
        let s = c["args"][0].as_str().unwrap();
        match spec::parse_github_spec(s) {
            Some(v) => same(&v, c.j("result"), s),
            None => assert_eq!(c["result"], Value::Null, "{s:?}"),
        }
    }
    for c in cases("pluginSourceUrl") {
        let source = c.arg(0);
        let market = (!c["args"][1].is_null()).then(|| c.arg(1));
        let actual = spec::plugin_source_url(&source, market.as_ref());
        assert_eq!(actual.map_or(Value::Null, Value::from), c["result"], "{}", c["args"]);
    }
    for c in cases("pluginDataKey") {
        let id = c["args"][0].as_str().unwrap();
        assert_eq!(json!(spec::plugin_data_key(id)), c["result"], "{id:?}");
    }
    for c in cases("addsRisk") {
        let actual = spec::adds_risk(&c.arg(0), &c.arg(1));
        assert_eq!(json!(actual), c["result"], "{}", c["args"]);
    }
}

#[test]
fn records_and_browse() {
    for c in cases("record") {
        let a = &c["args"];
        let actual = state::plugin_record(
            a[0].as_str().unwrap(),
            a[1].as_str().unwrap(),
            c.arg(2),
            a[3].as_str().unwrap(),
            c.arg(4),
            opt_str(&a[5]),
            a[6].as_str().unwrap(),
        );
        same(&result_json(actual), c.j("result"), &a.to_string());
    }
    for c in cases("browse") {
        let actual = state::browse(c.j("state"), opt_str(&c["args"][0]));
        same(&result_json(actual), c.j("result"), &c["args"].to_string());
    }
}

#[test]
fn state_files_normalize_and_write_like_json_stringify() {
    for c in cases("state") {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("plugins");
        if let Some(raw) = c["raw"].as_str() {
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join("state.json"), raw).unwrap();
        }
        let root = root.to_str().unwrap();
        let read = state::read_state(root);
        same(&read, c.j("result"), &c["raw"].to_string());
        state::write_state(root, &read).unwrap();
        let written = fs::read_to_string(Path::new(root).join("state.json")).unwrap();
        assert_eq!(written, c["written"].as_str().unwrap());
        let leftovers: Vec<_> = fs::read_dir(root).unwrap().filter_map(Result::ok).collect();
        assert_eq!(leftovers.len(), 1, "no temp files left behind");
    }
    for c in cases("stateText") {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        state::write_state(root, c.j("state")).unwrap();
        // `-0` parses back as 0 in both; numbers print with JavaScript rules.
        assert_eq!(
            fs::read_to_string(dir.path().join("state.json")).unwrap(),
            c["written"].as_str().unwrap()
        );
    }
}

#[test]
fn enablement_sequences() {
    let mut enablement = Json::parse(r#"{"global":{},"projects":{},"chats":{}}"#).unwrap();
    for c in cases("setEnabled") {
        let a = &c["args"];
        let enabled = a[2].as_bool();
        let result = state::set_enabled(
            &mut enablement,
            a[0].as_str().unwrap(),
            a[1].as_str().unwrap(),
            enabled,
            opt_str(&a[3]),
            c["installed"].as_bool().unwrap(),
            a[4].as_bool().unwrap(),
        );
        let actual = match result {
            Ok(()) => json!({ "ok": null }),
            Err(error) => json!({ "error": error.message, "name": error_name(&error) }),
        };
        assert_eq!(actual, c["result"], "{a}");
        same(&enablement, c.j("enablement"), &a.to_string());
        for check in c["checks"].as_array().unwrap() {
            let actual = state::is_enabled(
                &enablement,
                check[0].as_str().unwrap(),
                opt_str(&check[1]),
                opt_str(&check[2]),
            );
            assert_eq!(json!(actual), check[3], "{check}");
        }
    }
    for c in cases("dropEnablement") {
        let mut before = c.j("before").clone();
        state::drop_plugin(&mut before, c["args"][0].as_str().unwrap());
        same(&before, c.j("enablement"), "drop");
    }
}

#[cfg(unix)]
fn build(root: &Path, tree: &Value) {
    for (rel, spec) in tree.as_object().unwrap() {
        let full = root.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        if let Some(text) = spec.as_str() {
            fs::write(&full, text).unwrap();
        } else if spec["dir"] == json!(true) {
            fs::create_dir_all(&full).unwrap();
        } else if let Some(target) = spec["link"].as_str() {
            std::os::unix::fs::symlink(target, &full).unwrap();
        } else {
            fs::write(&full, spec.to_string()).unwrap();
        }
    }
}

/// Files with their text and executable bit, empty folders and links under `dir`.
#[cfg(unix)]
fn snapshot(dir: &Path) -> Value {
    use std::os::unix::fs::PermissionsExt;
    fn walk(abs: &Path, rel: &str, out: &mut serde_json::Map<String, Value>) {
        let Ok(read) = fs::read_dir(abs) else { return };
        let mut entries: Vec<_> = read.map(|e| e.unwrap()).collect();
        entries.sort_by_key(|e| e.file_name());
        if entries.is_empty() && !rel.is_empty() {
            out.insert(rel.to_owned(), json!({ "dir": true }));
        }
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let child = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let kind = entry.file_type().unwrap();
            if kind.is_symlink() {
                out.insert(
                    child,
                    json!({ "link": fs::read_link(entry.path()).unwrap().to_string_lossy() }),
                );
            } else if kind.is_dir() {
                walk(&entry.path(), &child, out);
            } else {
                let text = String::from_utf8_lossy(&fs::read(entry.path()).unwrap()).into_owned();
                let exec = fs::metadata(entry.path()).unwrap().permissions().mode() & 0o111 != 0;
                out.insert(child, json!({ "text": text, "exec": exec }));
            }
        }
    }
    let mut out = serde_json::Map::new();
    walk(dir, "", &mut out);
    Value::Object(out)
}

#[cfg(unix)]
fn temp_root() -> (tempfile::TempDir, String) {
    let dir = tempfile::tempdir().unwrap();
    let root = fs::canonicalize(dir.path()).unwrap().to_str().unwrap().to_owned();
    (dir, root)
}

#[cfg(unix)]
fn unsub(value: Value, root: &str) -> Value {
    serde_json::from_str(&value.to_string().replace(root, "<ROOT>")).unwrap()
}

#[cfg(unix)]
#[test]
fn path_rules() {
    for c in cases("parseMarketplaceSpec") {
        let s = c["args"][0].as_str().unwrap();
        let actual = spec::parse_marketplace_spec(
            s,
            c["cwd"].as_str().unwrap(),
            c["home"].as_str().unwrap(),
        );
        same(&result_json(actual), c.j("result"), s);
    }
    for c in cases("entryDir") {
        let a = &c["args"];
        let actual = spec::entry_dir(
            c["root"].as_str().unwrap(),
            &c.arg(0),
            a[1].as_str().unwrap(),
            a[2].as_str().unwrap(),
            "/",
        )
        .map(Json::Str);
        same(&result_json(actual), c.j("result"), &a.to_string());
    }
    for c in cases("isLocalSpec") {
        let s = c["args"][0].as_str().unwrap();
        assert_eq!(json!(spec::is_local_spec(s)), c["result"], "{s:?}");
    }
}

#[cfg(unix)]
#[test]
fn plugin_manifests_and_marketplaces() {
    let trees = golden()["trees"].clone();
    for c in cases("readPluginManifest") {
        let (_guard, root) = temp_root();
        let dir = format!("{root}/my-plugin");
        fs::create_dir(&dir).unwrap();
        build(Path::new(&dir), &trees[c["tree"].as_str().unwrap()]);
        let actual = manifest::read_plugin_manifest(&dir, opt_str(&c["args"][0]));
        same(&unsub_json(&result_json(actual), &root), c.j("result"), &c["tree"].to_string());
    }
    for c in cases("readMarketplace") {
        let (_guard, root) = temp_root();
        build(Path::new(&root), &trees[c["tree"].as_str().unwrap()]);
        let actual = manifest::read_marketplace(&root);
        same(&unsub_json(&result_json(actual), &root), c.j("result"), &c["tree"].to_string());
    }
    for c in cases("skillDirectories") {
        let (_guard, root) = temp_root();
        build(Path::new(&root), &c["tree"]);
        let input: Vec<(String, bool)> = c["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| {
                (
                    p["dir"].as_str().unwrap().replace("<ROOT>", &root),
                    p["hasSkills"].as_bool().unwrap(),
                )
            })
            .collect();
        let actual = manifest::skill_directories(&input);
        assert_eq!(unsub(json!(actual), &root), c["result"]);
    }
}

#[cfg(unix)]
#[test]
fn github_tarballs() {
    use base64::Engine;
    use coc_native_core::plugins::tar::extract_github_tarball;
    for c in cases("extractGitHubTarball") {
        let (_guard, root) = temp_root();
        let gz =
            base64::engine::general_purpose::STANDARD.decode(c["gz"].as_str().unwrap()).unwrap();
        let dest = format!("{root}/out");
        let actual = match extract_github_tarball(&gz, &dest, opt_str(&c["subdir"]), "/") {
            Ok(r) => json!({ "ok": { "files": r.files, "skipped": r.skipped } }),
            Err(message) => json!({ "error": message, "name": "Error" }),
        };
        assert_eq!(unsub(actual, &root), c["result"], "{}", c["name"]);
        assert_eq!(snapshot(Path::new(&root)), c["snapshot"], "{}", c["name"]);
    }
}

#[cfg(unix)]
#[test]
fn preview_outlines() {
    for c in cases("stageOutline") {
        let (_guard, root) = temp_root();
        let dest = format!("{root}/outline");
        let tree = c.j("tree").clone();
        let fetch =
            state::stage_outline(tree.as_array().unwrap(), opt_str(&c["subdir"]), &dest).unwrap();
        assert_eq!(json!(fetch.is_some()), c["result"]);
        for (repo_path, local) in fetch.unwrap_or_default() {
            fs::write(local, format!("content:{repo_path}")).unwrap();
        }
        assert_eq!(snapshot(Path::new(&root)), c["snapshot"]);
    }
}

/// Not in the golden (the TypeScript decided inline in `updateOne`); the
/// coc `plugin-service.test.ts` update scenarios cover it end to end.
#[test]
fn update_plans() {
    let manifest = |extra: &str| {
        format!(
            r#"{{"components":{{"skills":[],"mcpServers":[],"hooks":false,"lspServers":false,"bin":false{extra}}}}}"#
        )
    };
    let plugin = |version: &str, sha: &str, extra: &str| {
        Json::parse(&format!(
            r#"{{"id":"p@m","source":{{"kind":"github","sha":"{sha}"}},{version}"manifest":{}}}"#,
            manifest(extra)
        ))
        .unwrap()
    };
    let plan = |a: &Json, b: &Json, auto: bool, manual: bool| {
        state::update_plan(a, b, auto, manual).stringify()
    };

    let old = plugin(r#""version":"1.0","#, "s1", "");
    // Same version on a new commit: no change.
    assert_eq!(
        plan(&old, &plugin(r#""version":"1.0","#, "s2", ""), true, false),
        r#"{"changed":false,"from":{"sha":"s1","version":"1.0"},"to":{"sha":"s2","version":"1.0"},"pending":{"sha":"s2","version":"1.0"},"apply":true}"#
    );
    // A new version with auto-update off stays pending.
    assert_eq!(
        plan(&old, &plugin(r#""version":"2.0","#, "s2", ""), false, false),
        r#"{"changed":true,"from":{"sha":"s1","version":"1.0"},"to":{"sha":"s2","version":"2.0"},"pending":{"sha":"s2","version":"2.0"},"apply":false}"#
    );
    // Hooks make it risky: never auto-applied, applied by hand.
    let risky = plugin(r#""version":"2.0","#, "s2", r#","hooks":true"#);
    assert!(plan(&old, &risky, true, false)
        .ends_with(r#""pending":{"sha":"s2","version":"2.0","needsConfirm":true},"apply":false}"#));
    assert!(plan(&old, &risky, false, true).ends_with(r#""apply":true}"#));
    // Without versions the commit decides.
    let unversioned = plugin("", "s1", "");
    assert!(plan(&unversioned, &plugin("", "s1", ""), true, false)
        .starts_with(r#"{"changed":false,"from":{"sha":"s1"}"#));
    assert!(
        plan(&unversioned, &plugin("", "s3", ""), true, false).starts_with(r#"{"changed":true"#)
    );
}

#[cfg(unix)]
#[test]
fn install_specs() {
    let classify =
        |s: &str| result_json(spec::classify_plugin_spec(s, "/cwd", "/home/u")).stringify();
    assert_eq!(
        classify("tool@team"),
        r#"{"ok":{"kind":"catalog","name":"tool","marketplace":"team"}}"#
    );
    assert_eq!(
        classify("a@b@team"),
        r#"{"ok":{"kind":"catalog","name":"a@b","marketplace":"team"}}"#
    );
    assert_eq!(classify("./x@y"), r#"{"ok":{"kind":"local","dir":"/cwd/x@y"}}"#);
    assert_eq!(classify("~/p"), r#"{"ok":{"kind":"local","dir":"/home/u/p"}}"#);
    assert_eq!(
        classify("acme/mono:tools/x#v1"),
        r#"{"ok":{"kind":"github","spec":{"host":"github.com","owner":"acme","repo":"mono","ref":"v1","path":"tools/x"}}}"#
    );
    assert_eq!(
        classify("@x"),
        r#"{"error":"Not a plugin source: @x. Use plugin@marketplace, owner/repo, owner/repo:path or a local folder.","name":"PluginInputError"}"#
    );
    assert_eq!(spec::cache_dir("/d/plugins", "m", "p", Some("abc")), "/d/plugins/cache/m/p/abc");
    assert_eq!(spec::cache_dir("/d/plugins", "m", "p", None), "/d/plugins/cache/m/p");
    assert_eq!(spec::data_dir("/d/plugins", "a.b@m"), "/d/plugins/data/a-b-m");
}
