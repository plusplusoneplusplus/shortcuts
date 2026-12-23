//! Replays `fixtures/canvas_extensions/golden.json`, recorded from coc's
//! pre-port canvas-extension storage (see `generate-golden.cjs`): the path
//! helpers in both the POSIX and the Windows flavour, the session-owner
//! scan, extension discovery, instance record checks, generated package
//! scenarios (files on disk included) and the `session.mcp.list` mapping.

use std::fs;
use std::path::{Path, PathBuf};

use coc_native_core::canvas::fsx::{assert_managed_path, remove_managed_path};
use coc_native_core::canvas::js;
use coc_native_core::canvas_extensions::discovery::discover_directory;
use coc_native_core::canvas_extensions::generated::{
    generated_extension_key, generated_owner_root, generated_package_root, list_generated_packages,
    read_generated_package, read_source, stage_generated_package, write_generated_publication,
    SourceContext,
};
use coc_native_core::canvas_extensions::instances::{
    check_instance, generated_key_prefix, InstanceCheck,
};
use coc_native_core::canvas_extensions::mcp::canvas_mcp_servers;
use coc_native_core::canvas_extensions::paths::{process_cwd, Flavor};
use coc_native_core::canvas_extensions::session_workspace::{
    list_session_workspace_owners, session_workspace_path,
};
use coc_native_core::canvas_extensions::{Failure, Owner};
use coc_native_core::transcripts::json::Json;
use regex::Regex;

/// Lone surrogates cannot cross into Rust; the TypeScript wrapper rejects
/// them before the call, so their cases are skipped here.
const LONE: &str = "<lone-surrogate>";

fn golden() -> Json {
    let text = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/canvas_extensions/golden.json"),
    )
    .expect("golden")
    .replace("\\ud800", LONE);
    js::parse(&text).expect("golden parses")
}

fn arr(value: &Json) -> &[Json] {
    value.as_array().expect("array")
}

fn get<'a>(value: &'a Json, key: &str) -> &'a Json {
    value.get(key).unwrap_or(&Json::Null)
}

fn st<'a>(value: &'a Json, key: &str) -> &'a str {
    get(value, key).as_str().unwrap_or_else(|| panic!("{key} is a string in {}", value.stringify()))
}

fn s(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn owner(value: &Json) -> Owner {
    Owner {
        workspace_id: st(value, "workspaceId").into(),
        process_id: st(value, "processId").into(),
    }
}

fn failure_json(failure: &Failure) -> Json {
    let mut entries = vec![("class", s(failure.class))];
    if let Some(code) = &failure.code {
        entries.push(("code", s(code)));
    }
    entries.push(("message", s(&failure.message)));
    obj(entries)
}

fn outcome(result: Result<Json, Failure>) -> Json {
    match result {
        Ok(value) => obj(vec![("ok", value)]),
        Err(failure) => obj(vec![("error", failure_json(&failure))]),
    }
}

// ---------------------------------------------------------------------------

#[test]
fn path_helpers_match_both_flavours() {
    let g = golden();
    let cwd = st(&g, "cwd").to_owned();
    let mut count = 0;
    for (flavor, key) in [(Flavor::Posix, "posix"), (Flavor::Win32, "win32")] {
        for case in arr(get(get(&g, "paths"), key)) {
            let o = owner(get(case, "owner"));
            if o.process_id.contains(LONE) {
                continue;
            }
            let data = get(case, "dataDir").as_str().unwrap_or("");
            let actual = match st(case, "fn") {
                "sessionWorkspacePath" => session_workspace_path(flavor, &cwd, data, &o),
                "generatedOwnerRoot" => generated_owner_root(flavor, &cwd, data, &o),
                "generatedPackageRoot" => {
                    generated_package_root(flavor, &cwd, data, &o, st(case, "id"))
                }
                "generatedExtensionKey" => generated_extension_key(&o, st(case, "id")),
                other => panic!("unknown fn {other}"),
            };
            assert_eq!(
                outcome(actual.map(|p| s(&p))),
                *get(case, "result"),
                "{key} {}",
                case.stringify()
            );
            count += 1;
        }
    }
    assert!(count > 1400, "{count} path cases");
}

// ---------------------------------------------------------------------------
// Scenario plumbing

struct Root {
    _temp: tempfile::TempDir,
    path: String,
}

fn new_root() -> Root {
    let temp = tempfile::tempdir().unwrap();
    let real = fs::canonicalize(temp.path()).unwrap().to_string_lossy().into_owned();
    let path = real.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(real);
    Root { _temp: temp, path }
}

impl Root {
    fn abs(&self, p: &str) -> String {
        let rest = p.strip_prefix("<root>").unwrap_or(p);
        if rest.len() == p.len() {
            return p.to_owned();
        }
        native(&format!("{}{}", self.path, rest))
    }

    fn norm(&self, value: &Json) -> Json {
        let rev = Regex::new(
            r#"(revisions[\\/]|"revision":")[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"#,
        )
        .unwrap();
        match value {
            Json::Str(text) => {
                let replaced =
                    text.replace(&json_escape(&self.path), "<root>").replace(&self.path, "<root>");
                let replaced = if cfg!(windows) { slash_root_paths(&replaced) } else { replaced };
                Json::Str(rev.replace_all(&replaced, "${1}<rev>").into_owned())
            }
            Json::Arr(items) => Json::Arr(items.iter().map(|i| self.norm(i)).collect()),
            Json::Obj(entries) => Json::Obj(
                entries
                    .iter()
                    .map(|(k, v)| {
                        let v = if k == "revision" && matches!(v, Json::Str(_)) {
                            s("<rev>")
                        } else {
                            self.norm(v)
                        };
                        (k.clone(), v)
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn build(&self, files: &Json) {
        for file in arr(files) {
            let full = PathBuf::from(native(&format!("{}/{}", self.path, st(file, "path"))));
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            if get(file, "dir") == &Json::Bool(true) {
                fs::create_dir_all(&full).unwrap();
            } else if let Some(target) = get(file, "link").as_str() {
                #[cfg(unix)]
                std::os::unix::fs::symlink(self.abs(target), &full).unwrap();
                #[cfg(not(unix))]
                let _ = target;
            } else if let Json::Num(size) = get(file, "size") {
                let fill = get(file, "fill").as_str().unwrap_or("a").as_bytes()[0];
                fs::write(&full, vec![fill; *size as usize]).unwrap();
            } else {
                fs::write(&full, st(file, "text")).unwrap();
            }
        }
    }

    fn tree(&self, dir: &Path, prefix: &str, out: &mut Vec<Json>) {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        for name in names {
            let full = dir.join(&name);
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            let meta = fs::symlink_metadata(&full).unwrap();
            if meta.file_type().is_symlink() {
                out.push(obj(vec![("path", s(&rel)), ("link", Json::Bool(true))]));
            } else if meta.is_dir() {
                out.push(obj(vec![("path", s(&rel)), ("dir", Json::Bool(true))]));
                self.tree(&full, &rel, out);
            } else {
                let bytes = fs::read(&full).unwrap();
                out.push(if bytes.len() <= 1024 {
                    obj(vec![("path", s(&rel)), ("text", s(&String::from_utf8_lossy(&bytes)))])
                } else {
                    obj(vec![("path", s(&rel)), ("size", Json::Num(bytes.len() as f64))])
                });
            }
        }
    }
}

fn native(p: &str) -> String {
    if cfg!(windows) {
        p.replace('/', "\\")
    } else {
        p.to_owned()
    }
}

fn unix_only_skip(scenario: &Json) -> bool {
    cfg!(not(unix)) && get(scenario, "unixOnly") == &Json::Bool(true)
}

// ---------------------------------------------------------------------------

#[test]
fn session_owners_match() {
    let g = golden();
    for scenario in arr(get(&g, "sessions")) {
        let root = new_root();
        root.build(get(scenario, "files"));
        let owners =
            list_session_workspace_owners(Flavor::host(), &process_cwd(), &root.abs("<root>/data"))
                .map(|list| {
                    Json::Arr(
                        list.iter()
                            .map(|o| {
                                obj(vec![
                                    ("workspaceId", s(&o.workspace_id)),
                                    ("processId", s(&o.process_id)),
                                ])
                            })
                            .collect(),
                    )
                });
        assert_eq!(
            root.norm(&outcome(owners)),
            *get(scenario, "result"),
            "{}",
            st(scenario, "name")
        );
    }
}

#[test]
fn discovery_matches() {
    let g = golden();
    for scenario in arr(get(&g, "discovery")) {
        if unix_only_skip(scenario) {
            continue;
        }
        let root = new_root();
        root.build(get(scenario, "files"));
        let flavor = Flavor::host();
        let repo = root.abs("<root>/repo");
        let found = discover_directory(
            flavor,
            &root.abs("<root>/repo/.github/extensions"),
            "ws1",
            Some(&repo),
        )
        .and_then(|mut list| {
            list.extend(discover_directory(
                flavor,
                &root.abs("<root>/home/.copilot/extensions"),
                "global",
                None,
            )?);
            Ok(list)
        })
        .map(|list| {
            Json::Arr(
                list.iter()
                    .map(|e| {
                        let mut entries = vec![
                            ("extensionKey", s(&e.extension_key)),
                            ("name", s(&e.name)),
                            ("ownerWorkspaceId", s(&e.owner_workspace_id)),
                            ("extensionPath", s(&e.extension_path)),
                            ("cwd", s(&e.cwd)),
                        ];
                        if let Some(d) = &e.description {
                            entries.push(("description", s(d)));
                        }
                        entries.push(("contentHash", s(&e.content_hash)));
                        obj(entries)
                    })
                    .collect(),
            )
        });
        assert_eq!(
            root.norm(&outcome(found)),
            *get(scenario, "result"),
            "{}",
            st(scenario, "name")
        );
    }
}

#[test]
fn instance_checks_match() {
    let g = golden();
    let instances = get(&g, "instances");
    for case in arr(get(instances, "reads")) {
        let expected = get(case, "result");
        let check = check_instance(st(case, "type"), st(case, "content"));
        match check {
            InstanceCheck::Valid(value) => {
                assert_eq!(get(expected, "ok"), &value, "{}", case.stringify())
            }
            InstanceCheck::NotExtension => {
                assert_eq!(st(get(expected, "error"), "message"), "Not a Copilot extension canvas")
            }
            InstanceCheck::Syntax => assert_eq!(st(get(expected, "error"), "class"), "SyntaxError"),
            InstanceCheck::Invalid => {
                assert_eq!(
                    st(get(expected, "error"), "message"),
                    "Invalid canvas extension record: rec"
                )
            }
        }
    }
    let owner = Owner { workspace_id: "ws1".into(), process_id: "p1".into() };
    let prefix = generated_key_prefix(&owner);
    let deleted: Vec<Json> = arr(get(instances, "records"))
        .iter()
        .filter(|r| st(r, "processId") == "p1")
        .filter(|r| match check_instance(st(r, "type"), st(r, "content")) {
            InstanceCheck::Valid(v) => st(&v, "extensionKey").starts_with(&prefix),
            _ => false,
        })
        .map(|r| s(st(r, "id")))
        .collect();
    assert_eq!(Json::Arr(deleted), *get(get(get(instances, "deletion"), "result"), "ok"));
}

const ID_OWNER: (&str, &str) = ("ws1", "p1");

fn run_step(root: &Root, step: &Json, staged: &mut Vec<Json>) -> Json {
    let data = root.abs("<root>/data");
    let owner = Owner { workspace_id: ID_OWNER.0.into(), process_id: ID_OWNER.1.into() };
    let unit = |r: Result<(), Failure>| outcome(r.map(|_| Json::Null));
    match st(step, "op") {
        "stage" => {
            let args = abs_deep(root, get(step, "args"));
            let context = SourceContext {
                cwd: root.abs("<root>/ws"),
                roots: vec![root.abs("<root>/ws"), root.abs("<root>/trusted")],
            };
            let revision = uuid_v4();
            let result =
                stage_generated_package(&data, &owner, &context, &args, st(step, "id"), &revision);
            if let Ok(value) = &result {
                staged.push(value.clone());
                if get(step, "cleanup") == &Json::Bool(true) {
                    let dir = generated_owner_root(Flavor::host(), &process_cwd(), &data, &owner)
                        .unwrap();
                    fs::remove_dir_all(dir).unwrap();
                }
            }
            outcome(result)
        }
        "list" => outcome(list_generated_packages(&data, &owner).map(Json::Arr)),
        "read" => outcome(
            read_generated_package(&data, &owner, st(step, "id")).map(|v| v.unwrap_or(Json::Null)),
        ),
        "writeFromStage" => {
            let mut publication =
                staged[get(step, "index").stringify().parse::<usize>().unwrap()].clone();
            js::set(&mut publication, "status", get(step, "status").clone());
            unit(write_generated_publication(&data, &owner, &publication))
        }
        "write" => unit(write_generated_publication(
            &data,
            &owner,
            &abs_deep(root, get(step, "publication")),
        )),
        "rawPublication" => {
            let dir = generated_owner_root(Flavor::host(), &process_cwd(), &data, &owner).unwrap();
            let file = PathBuf::from(&dir).join(st(step, "id")).join("publication.json");
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            let text =
                st(step, "text").replace("\"<root>", &format!("\"{}", json_escape(&root.path)));
            fs::write(file, text).unwrap();
            outcome(Ok(Json::Null))
        }
        "assert" => unit(assert_managed_path(&data, &root.abs(st(step, "target")))),
        "remove" => unit(remove_managed_path(&data, &root.abs(st(step, "target")))),
        "readSource" => {
            let roots: Vec<String> =
                arr(get(step, "roots")).iter().map(|r| root.abs(r.as_str().unwrap())).collect();
            let source = root.abs(st(step, "source"));
            let limit = get(step, "limit").stringify().parse::<u64>().unwrap();
            outcome(read_source(Some(&source), &roots, limit).map(|bytes| {
                let mut entries = vec![("length", Json::Num(bytes.len() as f64))];
                if bytes.len() <= 64 {
                    entries.push(("text", s(&String::from_utf8_lossy(&bytes))));
                }
                obj(entries)
            }))
        }
        "tree" => {
            let mut out = Vec::new();
            root.tree(Path::new(&root.path), "", &mut out);
            outcome(Ok(Json::Arr(out)))
        }
        other => panic!("unknown op {other}"),
    }
}

/// macOS and Windows volumes usually ignore case.
fn case_insensitive(dir: &str) -> bool {
    let probe = Path::new(dir).join("case-probe");
    fs::write(&probe, "").unwrap();
    let folded = Path::new(dir).join("CASE-PROBE").exists();
    fs::remove_file(probe).unwrap();
    folded
}

/// The goldens were recorded on a case-sensitive volume. Where case is ignored,
/// paths differing only by case are one entry: the first spelling wins and later
/// spellings (with their children) fold into it.
fn fold_case(expected: &Json) -> Json {
    let Some(Json::Arr(items)) = expected.get("ok") else {
        return expected.clone();
    };
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let Some(Json::Str(path)) = item.get("path") else {
            out.push(item.clone());
            continue;
        };
        let mut fixed = String::new();
        for segment in path.split('/') {
            let candidate =
                if fixed.is_empty() { segment.to_owned() } else { format!("{fixed}/{segment}") };
            let lower = candidate.to_lowercase();
            fixed = seen.iter().find(|p| p.to_lowercase() == lower).cloned().unwrap_or(candidate);
        }
        if seen.contains(&fixed) {
            continue;
        }
        seen.push(fixed.clone());
        let Json::Obj(fields) = item else { unreachable!() };
        out.push(Json::Obj(
            fields
                .iter()
                .map(|(k, v)| {
                    (k.clone(), if k == "path" { Json::Str(fixed.clone()) } else { v.clone() })
                })
                .collect(),
        ));
    }
    Json::Obj(vec![("ok".to_owned(), Json::Arr(out))])
}

/// Windows spells `<root>/...` paths with (possibly JSON-escaped) backslashes;
/// only those runs are normalised, so `\\n` escapes elsewhere survive.
fn slash_root_paths(text: &str) -> String {
    let run = regex::Regex::new(r#"<root>[^"\s',)}\]]*"#).unwrap();
    run.replace_all(text, |m: &regex::Captures| m[0].replace("\\\\", "/").replace('\\', "/"))
        .into_owned()
}

fn json_escape(text: &str) -> String {
    let quoted = s(text).stringify();
    quoted[1..quoted.len() - 1].to_owned()
}

fn abs_deep(root: &Root, value: &Json) -> Json {
    match value {
        Json::Str(text) => s(&root.abs(text)),
        Json::Arr(items) => Json::Arr(items.iter().map(|i| abs_deep(root, i)).collect()),
        Json::Obj(entries) => {
            Json::Obj(entries.iter().map(|(k, v)| (k.clone(), abs_deep(root, v))).collect())
        }
        other => other.clone(),
    }
}

fn uuid_v4() -> String {
    uuid::Uuid::new_v4().to_string()
}

#[test]
fn generated_scenarios_match() {
    let g = golden();
    for scenario in arr(get(&g, "generated")) {
        if unix_only_skip(scenario) {
            continue;
        }
        let name = st(scenario, "name");
        let root = new_root();
        root.build(get(scenario, "files"));
        let mut staged = Vec::new();
        for (index, (step, expected)) in
            arr(get(scenario, "steps")).iter().zip(arr(get(scenario, "results"))).enumerate()
        {
            let actual = root.norm(&run_step(&root, step, &mut staged));
            // A publication `JSON.parse` rejects: the wrapper asks V8 for its message.
            if get(get(&actual, "error"), "code") == &s("JSON_SYNTAX") {
                assert_eq!(
                    get(get(expected, "error"), "class"),
                    &s("SyntaxError"),
                    "{name} step {index}"
                );
                continue;
            }
            let expected = if st(step, "op") == "tree" && case_insensitive(&root.path) {
                fold_case(expected)
            } else if cfg!(windows)
                && get(get(expected, "error"), "code") == &s("ENOTDIR")
                && st(step, "op") == "assert"
            {
                // Windows reports a path below a file as not found (Node: ENOENT),
                // and the guard stops at a missing segment, so the old TS passed too.
                Json::Obj(vec![("ok".to_owned(), Json::Null)])
            } else {
                expected.clone()
            };
            assert_eq!(actual, expected, "{name} step {index} {}", step.stringify());
        }
    }
}

#[test]
fn mcp_server_list_matches() {
    let g = golden();
    for scenario in arr(get(&g, "mcp")) {
        let expected = get(get(scenario, "result"), "servers");
        if get(scenario, "hasRoot") != &Json::Bool(true) {
            assert_eq!(expected, &Json::Arr(vec![]));
            continue;
        }
        let servers: Vec<(String, String)> = arr(get(scenario, "resolution"))
            .iter()
            .map(|e| (st(e, "name").to_owned(), st(e, "source").to_owned()))
            .collect();
        let enabled: Option<Vec<String>> = get(scenario, "enabled")
            .as_array()
            .map(|items| items.iter().map(|i| i.as_str().unwrap().to_owned()).collect());
        let actual: Vec<Json> = canvas_mcp_servers(&servers, enabled.as_deref())
            .into_iter()
            .map(|e| {
                obj(vec![("name", s(&e.name)), ("status", s(e.status)), ("source", s(e.source))])
            })
            .collect();
        assert_eq!(Json::Arr(actual), *expected, "{}", st(scenario, "name"));
    }
}
