//! Replays `fixtures/language_server_sessions/golden.json` (what coc's
//! TypeScript session, manager, client requests, prime document and file
//! identity answered) through the Rust core: the client-request answers, the
//! session lifecycle's decisions and texts, the registry's keys and labels,
//! priming and file identity over temp trees, and file identity over the
//! recorded fake filesystems in both path flavours.

use std::collections::HashMap;

use coc_native_core::language_servers::client_requests::{
    configuration_response, resolve_configuration_section, Registrations,
    DEFAULT_CLIENT_CAPABILITIES,
};
use coc_native_core::language_servers::file_identity::{
    resolve_file_identity, FileId, HostFs, IdentityFs,
};
use coc_native_core::language_servers::installable_for_effective;
use coc_native_core::language_servers::prime_document::{
    resolve_prime_document, PrimeDefinition, PrimeLimits,
};
use coc_native_core::language_servers::session_lifecycle::{
    parse_status, ExitOutcome, LifecycleOptions, SessionLifecycle,
};
use coc_native_core::language_servers::session_registry::{
    normalize_document_path, relative_root_label, session_key,
};
use coc_native_core::language_servers::uri_mapping::{path_to_file_url, resolve, PathFlavor};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/language_server_sessions/golden.json")).unwrap()
}

fn items<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or_else(|| panic!("{key} missing"))
}

fn text<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Json::as_str)
}

fn num(value: &Json, key: &str) -> f64 {
    match value.get(key) {
        Some(Json::Num(n)) => *n,
        other => panic!("{key}: {other:?}"),
    }
}

fn flag(value: &Json, key: &str) -> bool {
    matches!(value.get(key), Some(Json::Bool(true)))
}

/// A JSON text field (`null` for `undefined`), parsed.
fn parsed(value: &Json, key: &str) -> Option<Json> {
    text(value, key).map(|t| Json::parse(t).unwrap())
}

// ------------------------------------------------------- client requests

#[test]
fn configuration_answers_match() {
    let golden = golden();
    for case in items(&golden, "configuration") {
        let settings = parsed(case, "settings");
        let expected = text(case, "result").unwrap();
        let actual = if case.get("params").is_some() {
            configuration_response(settings.as_ref(), parsed(case, "params").as_ref()).stringify()
        } else {
            let section = parsed(case, "section");
            Json::Arr(vec![resolve_configuration_section(settings.as_ref(), section.as_ref())])
                .stringify()
        };
        assert_eq!(actual, expected, "{case:?}");
    }
}

#[test]
fn registrations_match() {
    let golden = golden();
    for sequence in items(&golden, "registrations") {
        let mut registrations = Registrations::default();
        for step in sequence.as_array().unwrap() {
            let params = parsed(step, "params");
            let changed = match text(step, "op").unwrap() {
                "reset" => registrations.reset(),
                "register" => registrations.register(params.as_ref()),
                _ => registrations.unregister(params.as_ref()),
            };
            assert_eq!(changed, flag(step, "changed"), "{step:?}");
            if changed {
                assert_eq!(
                    Some(registrations.to_json().stringify().as_str()),
                    text(step, "emitted")
                );
            }
            assert_eq!(registrations.to_json().stringify(), text(step, "registrations").unwrap());
            let has: Vec<&str> = [
                "workspace/didChangeWatchedFiles",
                "textDocument/semanticTokens",
                "replaced",
                "m",
                "n",
            ]
            .into_iter()
            .filter(|m| registrations.has(m))
            .collect();
            let expected: Vec<&str> = items(step, "has").iter().filter_map(Json::as_str).collect();
            assert_eq!(has, expected);
        }
    }
}

#[test]
fn default_capabilities_match() {
    assert_eq!(DEFAULT_CLIENT_CAPABILITIES, text(&golden(), "capabilities").unwrap());
}

// --------------------------------------------------------- lifecycle

fn lifecycle(options: Option<&Json>) -> SessionLifecycle {
    let get = |key: &str| options.and_then(|o| text(o, key)).map(str::to_owned);
    let number = |key: &str| match options.and_then(|o| o.get(key)) {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    };
    SessionLifecycle::new(LifecycleOptions {
        definition_id: "demo".into(),
        display_name: "Demo".into(),
        runtime_label: get("runtimeLabel"),
        root_path: "/work/project".into(),
        command: get("command").unwrap_or_else(|| "/opt/tools/bin/demo-ls".into()),
        command_label: get("commandLabel"),
        unavailable_detail: get("unavailableDetail"),
        recovery_command: get("recoveryCommand"),
        max_restarts: number("maxRestarts"),
        restart_backoff_ms: number("restartBackoffMs"),
        win32: false,
    })
}

fn stderr_of(options: Option<&Json>) -> String {
    options.and_then(|o| text(o, "stderr")).unwrap_or("").to_owned()
}

#[test]
fn failure_texts_match() {
    let golden = golden();
    for case in items(&golden, "failures") {
        let message = text(case, "message").unwrap();
        if text(case, "kind") == Some("spawn") {
            let mut session = lifecycle(case.get("options"));
            session.spawn_failed(text(case, "code"), message, "");
            assert_eq!(session.state().stringify(), text(case, "state").unwrap(), "{case:?}");
        } else {
            let session = lifecycle(None);
            let detail = session.describe_failure(
                text(case, "prefix").unwrap(),
                (!message.is_empty()).then_some(message),
                text(case, "stderr").unwrap(),
            );
            assert_eq!(detail, text(case, "detail").unwrap(), "{case:?}");
        }
    }
}

#[test]
fn exits_match() {
    let golden = golden();
    for case in items(&golden, "exits") {
        let options = case.get("options");
        let mut session = lifecycle(options);
        for _ in 0..num(case, "references") as u32 {
            session.attach();
        }
        session.restore(
            parse_status("disabled").unwrap(),
            num(case, "restarts"),
            flag(case, "reachedReady"),
        );
        let outcome = session.process_exited(text(case, "how").unwrap(), &stderr_of(options));
        let delay = match outcome {
            ExitOutcome::Restart(delay) => Json::Num(delay),
            _ => Json::Null,
        };
        assert_eq!(Some(&delay), case.get("delay"), "{case:?}");
        assert_eq!(session.restarts(), num(case, "restartsAfter"), "{case:?}");
        assert_eq!(session.last_crash_detail(), text(case, "lastCrashDetail"));
        assert_eq!(session.state().stringify(), text(case, "state").unwrap(), "{case:?}");
    }
}

#[test]
fn progress_matches() {
    let golden = golden();
    for case in items(&golden, "progress") {
        let mut session = lifecycle(None);
        session.restore(parse_status(text(case, "status").unwrap()).unwrap(), 0.0, false);
        for step in items(case, "steps") {
            let params = parsed(step, "params");
            let (suspend, changed) =
                session.progress(params.as_ref(), flag(case, "live"), flag(case, "current"));
            let suspend = suspend.map_or(Json::Null, Json::Bool);
            assert_eq!(Some(&suspend), step.get("suspend"), "{case:?} {step:?}");
            let status =
                if changed { Json::Str(session.status().as_str().into()) } else { Json::Null };
            assert_eq!(Some(&status), step.get("status"), "{case:?} {step:?}");
        }
    }
}

// ---------------------------------------------------------- registry

#[test]
fn labels_and_keys_match() {
    let golden = golden();
    for case in items(&golden, "labels") {
        let win32 = text(case, "flavour") == Some("win32");
        let flavor = PathFlavor { win32, cwd: if win32 { "C:\\cwd" } else { "/cwd" } };
        if let Some(label) = text(case, "label") {
            let actual = relative_root_label(
                flavor,
                text(case, "workspaceRoot").unwrap(),
                text(case, "rootPath").unwrap(),
            );
            assert_eq!(actual, label, "{case:?}");
        } else {
            let actual = normalize_document_path(win32, text(case, "relative").unwrap());
            assert_eq!(Some(actual.as_str()), text(case, "documentKey"), "{case:?}");
        }
    }
    for case in items(&golden, "keys") {
        let key = session_key(
            text(case, "workspaceId").unwrap(),
            text(case, "editingSessionId"),
            text(case, "definitionId").unwrap(),
            text(case, "rootPath").unwrap(),
        );
        assert_eq!(key, text(case, "key").unwrap());
    }
}

#[test]
fn installable_matches() {
    let golden = golden();
    for case in items(&golden, "installable") {
        let ids: Vec<String> =
            items(case, "ids").iter().filter_map(Json::as_str).map(str::to_owned).collect();
        let effective: Vec<(String, Option<String>)> = items(case, "effective")
            .iter()
            .map(|d| (text(d, "id").unwrap().to_owned(), text(d, "command").map(str::to_owned)))
            .collect();
        let expected: Vec<String> =
            items(case, "installable").iter().filter_map(Json::as_str).map(str::to_owned).collect();
        assert_eq!(installable_for_effective(&ids, &effective), expected);
    }
}

// ----------------------------------------------------------- priming

fn temp_root(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("lspsess-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::canonicalize(&dir).map(strip_verbatim).unwrap()
}

fn strip_verbatim(path: std::path::PathBuf) -> std::path::PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => rest.into(),
        _ => path,
    }
}

fn case_sensitive(dir: &std::path::Path) -> bool {
    let probe = dir.join("CaseProbe");
    std::fs::write(&probe, "x").unwrap();
    let sensitive = !dir.join("caseprobe").exists();
    std::fs::remove_file(probe).unwrap();
    sensitive
}

fn host_flavor(cwd: &str) -> PathFlavor<'_> {
    PathFlavor { win32: cfg!(windows), cwd }
}

#[test]
fn prime_documents_match() {
    let golden = golden();
    for (index, case) in items(&golden, "prime").iter().enumerate() {
        let root = temp_root(&format!("prime-{index}"));
        if flag(case, "caseSensitiveOnly") && !case_sensitive(&root) {
            std::fs::remove_dir_all(&root).unwrap();
            continue;
        }
        let project = root.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let Json::Obj(files) = case.get("files").unwrap() else { panic!() };
        for (relative, content) in files {
            let target = relative.split('/').fold(project.clone(), |p, s| p.join(s));
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            let bytes: Vec<u8> = match content {
                Json::Str(text) => text.as_bytes().to_vec(),
                other => items(other, "bytes")
                    .iter()
                    .map(|b| match b {
                        Json::Num(n) => *n as u8,
                        _ => panic!(),
                    })
                    .collect(),
            };
            std::fs::write(target, bytes).unwrap();
        }
        let definition = case.get("definition").unwrap();
        let strings = |key: &str| -> Vec<String> {
            items(definition, key).iter().filter_map(Json::as_str).map(str::to_owned).collect()
        };
        let extension_language_ids = match definition.get("extensionLanguageIds") {
            Some(Json::Obj(entries)) => Some(
                entries
                    .iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                    .collect::<HashMap<_, _>>(),
            ),
            _ => None,
        };
        let limits = case.get("limits").unwrap();
        let limit = |key: &str| match limits.get(key) {
            Some(Json::Num(n)) => Some(*n),
            _ => None,
        };
        let document = resolve_prime_document(
            &PrimeDefinition {
                file_patterns: strings("filePatterns"),
                language_ids: strings("languageIds"),
                extension_language_ids,
            },
            &project,
            PrimeLimits {
                max_depth: limit("maxDepth"),
                max_entries: limit("maxEntries"),
                max_bytes: limit("maxBytes"),
            },
        );
        let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
        let base = path_to_file_url(host_flavor(&cwd), &project.to_string_lossy()).unwrap();
        match (document, case.get("document")) {
            (None, Some(Json::Null)) => {}
            (Some(document), Some(expected @ Json::Obj(_))) => {
                assert_eq!(
                    Some(&document.uri[base.len()..]),
                    text(expected, "relativeUri"),
                    "{case:?}"
                );
                assert_eq!(document.language_id.as_deref(), text(expected, "languageId"));
                assert_eq!(Some(document.text.as_str()), text(expected, "text"));
            }
            (actual, expected) => {
                panic!("{}: {actual:?} vs {expected:?}", text(case, "name").unwrap())
            }
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}

// ----------------------------------------------------------- identity

fn classify(result: Result<String, String>) -> (Option<String>, Option<String>) {
    const OURS: [&str; 4] = [
        "Invalid workspace file path.",
        "File identity is ambiguous. Retry opening the file.",
        "File identity escapes the workspace.",
        "File identity requires a regular file.",
    ];
    match result {
        Ok(spelling) => (Some(spelling), None),
        Err(message) if OURS.contains(&message.as_str()) => (None, Some(message)),
        Err(_) => (None, Some("fs".into())),
    }
}

fn check(case: &Json, result: Result<String, String>) {
    let (ok, error) = classify(result);
    assert_eq!(ok.as_deref(), text(case, "ok"), "{case:?}");
    assert_eq!(error.as_deref(), text(case, "error"), "{case:?}");
}

#[test]
fn identity_on_disk_matches() {
    let golden = golden();
    let root = temp_root("identity");
    let workspace = root.join("workspace");
    std::fs::create_dir_all(workspace.join("folder").join("deep")).unwrap();
    std::fs::write(workspace.join("Mixed #%.ts"), "one").unwrap();
    std::fs::write(workspace.join("folder").join("deep").join("file.txt"), "x").unwrap();
    std::fs::write(root.join("outside.txt"), "x").unwrap();
    let cwd = std::env::current_dir().unwrap().to_string_lossy().into_owned();
    for case in items(golden.get("identity").unwrap(), "disk") {
        let result = resolve_file_identity(
            &HostFs,
            host_flavor(&cwd),
            &workspace.to_string_lossy(),
            text(case, "relative").unwrap(),
        );
        check(case, result);
    }
    std::fs::remove_dir_all(&root).unwrap();
}

/// The generator's fake `fs` for one scenario.
struct FakeFs<'a> {
    scenario: &'a Json,
    flavor: PathFlavor<'a>,
}

impl FakeFs<'_> {
    fn real(&self, value: &str) -> String {
        let resolved = resolve(self.flavor, &[value]);
        let sep = if self.flavor.win32 { "\\" } else { "/" };
        if let Some(Json::Obj(map)) = self.scenario.get("real") {
            if let Some((_, to)) = map.iter().find(|(from, _)| *from == resolved) {
                return to.as_str().unwrap().to_owned();
            }
            for (from, to) in map {
                if let Some(rest) = resolved.strip_prefix(&format!("{from}{sep}")) {
                    return format!("{}{sep}{rest}", to.as_str().unwrap());
                }
            }
        }
        resolved
    }

    fn dir(&self, path: &str) -> Option<Vec<String>> {
        self.scenario.get("dirs").and_then(|dirs| dirs.get(path)).map(|entries| {
            entries.as_array().unwrap().iter().map(|e| e.as_str().unwrap().to_owned()).collect()
        })
    }
}

impl IdentityFs for FakeFs<'_> {
    fn lstat(&self, path: &str) -> Result<FileId, String> {
        let id = self.scenario.get("ids").and_then(|ids| ids.get(path)).ok_or("ENOENT")?;
        let pair = id.as_array().unwrap();
        let n = |i: usize| match pair[i] {
            Json::Num(n) => n as u64,
            _ => panic!(),
        };
        Ok(FileId::Inode { dev: n(0), ino: n(1) })
    }

    fn read_dir(&self, path: &str) -> Result<Vec<String>, String> {
        self.dir(&resolve(self.flavor, &[path])).ok_or_else(|| "ENOENT".to_owned())
    }

    fn realpath(&self, path: &str) -> Result<String, String> {
        Ok(self.real(path))
    }

    fn is_file(&self, path: &str) -> Result<bool, String> {
        let target = self.real(path);
        let files = items(self.scenario, "files");
        if files.iter().any(|f| f.as_str() == Some(target.as_str())) {
            return Ok(true);
        }
        if self.dir(&target).is_some() {
            return Ok(false);
        }
        Err("ENOENT".into())
    }
}

#[test]
fn identity_on_fake_filesystems_matches() {
    let golden = golden();
    for scenario in items(golden.get("identity").unwrap(), "fake") {
        let win32 = text(scenario, "flavour") == Some("win32");
        let flavor = PathFlavor { win32, cwd: if win32 { "C:\\cwd" } else { "/cwd" } };
        let fs = FakeFs { scenario, flavor };
        for case in items(scenario, "results") {
            let result = resolve_file_identity(
                &fs,
                flavor,
                text(scenario, "root").unwrap(),
                text(case, "relative").unwrap(),
            );
            check(case, result);
        }
    }
}
