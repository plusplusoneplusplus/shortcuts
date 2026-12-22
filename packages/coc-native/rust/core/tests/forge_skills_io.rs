//! forge's skills and discovery IO (resolver, source detection, scanner,
//! installer, bundled and My Work skills, updater, repo instructions, prompt
//! files), replayed against what the TypeScript they replaced did.
//! `fixtures/forge_skills_io/golden.json` was recorded by
//! `fixtures/forge_skills_io/generate-golden.cjs` over the pre-port forge
//! build: each case builds its tree in a fresh temp folder (`<ROOT>`), runs one
//! call, and records the answer, the folder it wrote to and, for GitHub and
//! ClawHub cases, every `gh`/HTTP call a fake remote answered.
//!
//! Unix only: the trees hold symlinks and the golden's paths use `/`.
#![cfg(unix)]

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Mutex;

use coc_native_core::forge_skills::bundled::{
    auto_install_default_skills, auto_install_my_work_skills, auto_update_bundled_skills,
    bundled_skills, perform_installation, version_from_file, Conflict, BUNDLED_SKILLS_REGISTRY,
};
use coc_native_core::forge_skills::discovery::{find_prompt_files, load_instructions};
use coc_native_core::forge_skills::installer::install_skills;
use coc_native_core::forge_skills::remote::Remote;
use coc_native_core::forge_skills::resolver::resolve_skill;
use coc_native_core::forge_skills::scanner::{scan_for_skills, scan_result_json, DiscoveredSkill};
use coc_native_core::forge_skills::source::{
    detect_result_json, detect_source, resolve_clawhub_to_github, ParsedSource,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn golden() -> Value {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/forge_skills_io/golden.json");
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

fn build(root: &Path, tree: &Value) {
    for (rel, spec) in tree.as_object().unwrap() {
        let full = root.join(rel);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        if let Some(text) = spec.as_str() {
            fs::write(&full, text).unwrap();
        } else if let Some(unit) = spec["repeat"].as_str() {
            let prefix = spec["prefix"].as_str().unwrap_or("");
            let times = spec["times"].as_u64().unwrap() as usize;
            fs::write(&full, format!("{prefix}{}", unit.repeat(times))).unwrap();
        } else if spec["dir"] == json!(true) {
            fs::create_dir_all(&full).unwrap();
        } else if let Some(target) = spec["link"].as_str() {
            std::os::unix::fs::symlink(target, &full).unwrap();
        }
    }
}

/// Files with their text, empty folders and links under `dir`, as the generator lists them.
fn snapshot(dir: &Path) -> Value {
    fn walk(abs: &Path, rel: &str, out: &mut serde_json::Map<String, Value>) {
        let Ok(read) = fs::read_dir(abs) else { return };
        let mut entries: Vec<_> = read.map(|e| e.unwrap()).collect();
        entries.sort_by_key(|e| e.file_name());
        if entries.is_empty() && !rel.is_empty() {
            out.insert(rel.to_owned(), json!({ "dir": true }));
        }
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let child_rel = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            let kind = entry.file_type().unwrap();
            if kind.is_symlink() {
                let target = fs::read_link(entry.path()).unwrap();
                out.insert(child_rel, json!({ "link": target.to_string_lossy() }));
            } else if kind.is_dir() {
                walk(&entry.path(), &child_rel, out);
            } else {
                let bytes = fs::read(entry.path()).unwrap();
                out.insert(child_rel, json!(String::from_utf8_lossy(&bytes)));
            }
        }
    }
    let mut out = serde_json::Map::new();
    walk(dir, "", &mut out);
    Value::Object(out)
}

fn sub(value: &Value, root: &str) -> Value {
    match value {
        Value::String(s) => Value::String(s.replace("<ROOT>", root)),
        Value::Array(items) => Value::Array(items.iter().map(|v| sub(v, root)).collect()),
        Value::Object(map) => {
            Value::Object(map.iter().map(|(k, v)| (k.clone(), sub(v, root))).collect())
        }
        other => other.clone(),
    }
}

fn unsub(value: &Value, root: &str) -> Value {
    match value {
        Value::String(s) => Value::String(s.replace(root, "<ROOT>")),
        Value::Array(items) => Value::Array(items.iter().map(|v| unsub(v, root)).collect()),
        Value::Object(map) => Value::Object(
            map.iter().map(|(k, v)| (k.replace(root, "<ROOT>"), unsub(v, root))).collect(),
        ),
        other => other.clone(),
    }
}

/// Long strings as the generator stored them: UTF-16 length and UTF-8 SHA-256.
fn shorten(value: Value) -> Value {
    match value {
        Value::String(s) if s.encode_utf16().count() > 2000 => {
            let sha256: String =
                Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
            json!({ "$long": { "length": s.encode_utf16().count(), "sha256": sha256 } })
        }
        Value::Array(items) => Value::Array(items.into_iter().map(shorten).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().map(|(k, v)| (k, shorten(v))).collect())
        }
        other => other,
    }
}

/// Answers from the case's `remote` table and records each call like the
/// generator's fake (`gh --version` once, on first use).
struct FakeRemote {
    table: Value,
    calls: Mutex<Vec<String>>,
    gh_checked: Mutex<Option<bool>>,
}

impl Remote for FakeRemote {
    fn gh_available(&self) -> bool {
        let mut checked = self.gh_checked.lock().unwrap();
        if let Some(answer) = *checked {
            return answer;
        }
        self.calls.lock().unwrap().push("exec:gh --version".into());
        let answer = self.table["gh"] == json!(true);
        *checked = Some(answer);
        answer
    }

    fn exec(&self, command: &str) -> Result<String, String> {
        self.calls.lock().unwrap().push(format!("exec:{command}"));
        let answer = &self.table["exec"][command];
        if let Some(stdout) = answer["stdout"].as_str() {
            return Ok(stdout.to_owned());
        }
        Err(answer["error"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| format!("Command failed: {command}\ngh: Not Found (HTTP 404)\n")))
    }

    fn get_json(&self, url: &str) -> Result<Value, String> {
        self.calls.lock().unwrap().push(format!("json:{url}"));
        let answer = &self.table["json"][url];
        if let Some(value) = answer.get("value") {
            return Ok(value.clone());
        }
        Err(answer["error"].as_str().unwrap_or("HTTP 404: {\"message\":\"Not Found\"}").to_owned())
    }

    fn download(&self, url: &str) -> Result<String, String> {
        self.calls.lock().unwrap().push(format!("download:{url}"));
        let answer = &self.table["download"][url];
        if let Some(text) = answer["text"].as_str() {
            return Ok(text.to_owned());
        }
        Err(answer["error"].as_str().unwrap_or("HTTP 404: Not Found").to_owned())
    }
}

fn opt_str(value: &Value) -> Option<&str> {
    value.as_str()
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect()
}

fn run(op: &str, args: &[Value], root: &str, remote: &FakeRemote) -> Value {
    let bundled = format!("{root}/bundled");
    let s = |i: usize| args[i].as_str().unwrap();
    // `{ ok: undefined }` was recorded as `{}`.
    let ok = |value: Value| if value.is_null() { json!({}) } else { json!({ "ok": value }) };
    match op {
        "resolveSkill" | "resolveSkillSync" => {
            match resolve_skill("/", s(0), s(1), args.get(2).and_then(opt_str)) {
                Ok(found) => ok(found.to_json()),
                Err(error) => {
                    let mut out = error.to_json();
                    out["name"] = json!("SkillResolverError");
                    json!({ "error": out })
                }
            }
        }
        "detectSource" => {
            let cwd = format!("{root}/cwd");
            let home = format!("{root}/home");
            ok(detect_result_json(&detect_source(s(0), args.get(1).and_then(opt_str), &cwd, &home)))
        }
        "resolveClawHub" => {
            let source: ParsedSource = serde_json::from_value(args[0].clone()).unwrap();
            ok(detect_result_json(&resolve_clawhub_to_github(&source, remote)))
        }
        "scan" => {
            let source: ParsedSource = serde_json::from_value(args[0].clone()).unwrap();
            ok(scan_result_json(&scan_for_skills(&source, s(1), remote)))
        }
        "install" => {
            let skills: Vec<DiscoveredSkill> = serde_json::from_value(args[0].clone()).unwrap();
            let source: ParsedSource = serde_json::from_value(args[1].clone()).unwrap();
            let replace = args[3].as_bool().unwrap();
            ok(install_skills(&skills, &source, s(2), replace, remote).to_json())
        }
        "bundledRegistry" => ok(json!(BUNDLED_SKILLS_REGISTRY)),
        "getBundledSkills" => ok(json!(bundled_skills(&bundled, s(0)))),
        "installBundled" => {
            let skills = bundled_skills(&bundled, s(0));
            let replace = args[1].as_bool().unwrap();
            ok(perform_installation(&skills, s(0), Conflict::Ask(replace)).to_json())
        }
        "autoInstallDefaults" => {
            ok(json!(auto_install_default_skills(&bundled, s(0), &strings(&args[1]))))
        }
        "autoUpdate" => ok(auto_update_bundled_skills(&bundled, s(0), args[1].as_bool().unwrap())),
        "bundledVersion" => ok(json!(version_from_file(&format!("{bundled}/{}/SKILL.md", s(0))))),
        "versionFromFile" => ok(json!(version_from_file(s(0)))),
        "autoInstallMyWork" => {
            ok(json!(auto_install_my_work_skills(&format!("{root}/mywork"), s(0))))
        }
        "loadInstructions" => {
            ok(json!(load_instructions(s(0), s(1), args.get(2).and_then(opt_str))))
        }
        "findPromptFiles" => {
            let locations = args.get(1).and_then(|v| v.as_array()).map(|_| strings(&args[1]));
            ok(json!(find_prompt_files("/", s(0), locations.as_deref())))
        }
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn replays_the_typescript_golden() {
    let golden = golden();
    let trees = &golden["trees"];
    let mut failures = Vec::new();
    let cases = golden["cases"].as_array().unwrap();
    for (index, case) in cases.iter().enumerate() {
        let dir = tempfile::tempdir().unwrap();
        let root_path = dir.path().canonicalize().unwrap();
        let root = root_path.to_str().unwrap().to_owned();
        build(&root_path, &trees[case["tree"].as_str().unwrap()]);
        let remote = FakeRemote {
            table: case.get("remote").cloned().unwrap_or(json!({ "gh": false })),
            calls: Mutex::new(Vec::new()),
            gh_checked: Mutex::new(None),
        };
        let args: Vec<Value> = sub(&case["args"], &root).as_array().unwrap().clone();
        let op = case["op"].as_str().unwrap();
        let result = shorten(unsub(&run(op, &args, &root, &remote), &root));
        let mut seen: HashMap<&str, Value> = HashMap::new();
        seen.insert("result", result);
        if case.get("calls").is_some() {
            seen.insert("calls", unsub(&json!(*remote.calls.lock().unwrap()), &root));
        }
        if let Some(rel) = case["snapshot"].as_str() {
            seen.insert("after", unsub(&snapshot(&root_path.join(rel)), &root));
        }
        for (key, actual) in seen {
            if actual != case[key] {
                failures.push(format!(
                    "case {index} {op} {}: {key}\n  expected {}\n  actual   {actual}",
                    case["args"], case[key]
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {} cases differ:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n")
    );
}
