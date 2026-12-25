//! Replays `fixtures/language_server_runtimes/golden.json` (what coc's
//! TypeScript adapters answered, POSIX and Windows flavours) through
//! `language_servers::runtimes::dispatch` on a fake host built from each
//! case's `fake`, on every machine. The answer and every probe the adapter
//! made, in order, must match.

use std::cell::RefCell;

use coc_native_core::language_servers::built_in_definitions;
use coc_native_core::language_servers::runtimes::{
    dispatch, NativeHost, Probe, RuntimeHost, Thrown,
};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/language_server_runtimes/golden.json")).unwrap()
}

/// The case's declarative fake, as the generator's `fakeDeps` answers it.
struct FakeHost<'a> {
    fake: &'a Json,
    inject: Vec<String>,
    calls: RefCell<Vec<Json>>,
}

impl FakeHost<'_> {
    fn has(&self, name: &str) -> bool {
        self.inject.iter().any(|op| op == name)
    }

    fn log(&self, entry: &[&str]) {
        self.calls
            .borrow_mut()
            .push(Json::Arr(entry.iter().map(|s| Json::Str((*s).to_owned())).collect()));
    }

    fn list(&self, key: &str) -> Vec<String> {
        self.fake
            .get(key)
            .and_then(Json::as_array)
            .map(|items| items.iter().filter_map(Json::as_str).map(str::to_owned).collect())
            .unwrap_or_default()
    }

    fn flag(&self, key: &str) -> bool {
        matches!(self.fake.get(key), Some(Json::Bool(true)))
    }

    fn lookup(&self, map: &str, key: &str) -> Option<&Json> {
        self.fake.get(map).and_then(|m| m.get(key))
    }

    fn contains(&self, list: &str, candidate: &str, insensitive: &str) -> bool {
        let entries = self.list(list);
        if self.flag(insensitive) {
            entries.iter().any(|e| e.to_lowercase() == candidate.to_lowercase())
        } else {
            entries.iter().any(|e| e == candidate)
        }
    }

    fn opt_str(value: Option<&Json>) -> Option<String> {
        value.and_then(Json::as_str).map(str::to_owned)
    }
}

impl RuntimeHost for FakeHost<'_> {
    fn exists(&self, candidate: &str) -> Probe<bool> {
        if !self.has("exists") {
            return NativeHost.exists(candidate);
        }
        self.log(&["exists", candidate]);
        if self.list("existsThrows").iter().any(|p| p == candidate) {
            return Err(Thrown);
        }
        Ok(self.contains("exists", candidate, "existsCaseInsensitive"))
    }

    fn read_json(&self, file: &str) -> Probe<Option<Json>> {
        if !self.has("readJson") {
            return NativeHost.read_json(file);
        }
        self.log(&["readJson", file]);
        if self.list("readJsonThrows").iter().any(|p| p == file) {
            return Err(Thrown);
        }
        Ok(self.lookup("json", file).cloned())
    }

    fn read_file(&self, file: &str) -> Probe<Option<String>> {
        if !self.has("readFile") {
            return NativeHost.read_file(file);
        }
        self.log(&["readFile", file]);
        if self.list("readFileThrows").iter().any(|p| p == file) {
            return Err(Thrown);
        }
        Ok(Self::opt_str(self.lookup("files", file)))
    }

    fn is_executable(&self, candidate: &str) -> Probe<bool> {
        if !self.has("isExecutable") {
            return NativeHost.is_executable(candidate);
        }
        self.log(&["isExecutable", candidate]);
        Ok(self.contains("executables", candidate, "executablesCaseInsensitive"))
    }

    fn realpath(&self, candidate: &str) -> Probe<Option<String>> {
        if !self.has("realpath") {
            return NativeHost.realpath(candidate);
        }
        self.log(&["realpath", candidate]);
        if self.flag("realpathMissing") {
            return Ok(None);
        }
        for rule in self.fake.get("realpath").and_then(Json::as_array).unwrap_or_default() {
            let pair = rule.as_array().unwrap();
            let (search, replacement) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
            if candidate.contains(search) {
                return Ok(Some(candidate.replacen(search, replacement, 1)));
            }
        }
        Ok(Some(candidate.to_owned()))
    }

    fn read_dir(&self, directory: &str) -> Probe<Vec<String>> {
        if !self.has("readDir") {
            return NativeHost.read_dir(directory);
        }
        self.log(&["readDir", directory]);
        match self.lookup("dirs", directory).and_then(Json::as_array) {
            Some(items) => Ok(items.iter().filter_map(Json::as_str).map(str::to_owned).collect()),
            None => Err(Thrown),
        }
    }

    fn resolve_bundled(&self, specifier: &str) -> Probe<Option<String>> {
        if !self.has("resolveBundled") {
            return NativeHost.resolve_bundled(specifier);
        }
        self.log(&["resolveBundled", specifier]);
        Ok(Self::opt_str(self.lookup("bundled", specifier)))
    }

    fn resolve_symbols_binary(&self) -> Probe<Option<String>> {
        if !self.has("resolveSymbolsLspBinary") {
            return NativeHost.resolve_symbols_binary();
        }
        self.log(&["resolveSymbolsLspBinary"]);
        Ok(Self::opt_str(self.fake.get("symbolsBinary")))
    }

    fn resolve_on_path(&self, command: &str) -> Option<Probe<Option<String>>> {
        self.has("resolveOnPath").then(|| {
            self.log(&["resolveOnPath", command]);
            Ok(Self::opt_str(self.lookup("onPath", command)))
        })
    }

    fn run_rustup_which(&self, root_path: &str, timeout_ms: u64) -> Option<Probe<Option<String>>> {
        self.has("runRustupWhich").then(|| {
            self.log(&["runRustupWhich", root_path, &timeout_ms.to_string()]);
            Ok(Self::opt_str(self.fake.get("rustupWhich")))
        })
    }

    fn is_rustup_proxy(&self, candidate: &str) -> Option<Probe<bool>> {
        self.has("isRustupProxy").then(|| {
            self.log(&["isRustupProxy", candidate]);
            Ok(self.flag("rustupProxy"))
        })
    }
}

fn str_json(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn opt(value: Option<&Json>) -> Json {
    value.cloned().unwrap_or(Json::Null)
}

/// The adapter context the TypeScript saw: the flavour's host, then `deps`.
fn context(flavour: &Json, deps: &Json) -> Json {
    let env = deps.get("env");
    let var = |key: &str| opt(env.and_then(|e| e.get(key)));
    let path = ["PATH", "Path", "path"]
        .iter()
        .find_map(|key| env.and_then(|e| e.get(key)).filter(|v| **v != Json::Null).cloned())
        .unwrap_or(Json::Null);
    let spawn_env = match env {
        Some(Json::Obj(entries)) => Json::Arr(
            entries.iter().map(|(k, v)| Json::Arr(vec![str_json(k), v.clone()])).collect(),
        ),
        _ => Json::Null,
    };
    let path_win32 = match deps.get("pathApi").and_then(Json::as_str) {
        Some("win32") => Json::Bool(true),
        Some(_) => Json::Bool(false),
        None => Json::Null,
    };
    let host_platform = flavour.get("platform").unwrap().clone();
    Json::Obj(vec![
        ("cwd".into(), flavour.get("cwd").unwrap().clone()),
        ("hostPlatform".into(), host_platform.clone()),
        ("platform".into(), deps.get("platform").cloned().unwrap_or(host_platform)),
        ("pathWin32".into(), path_win32),
        (
            "env".into(),
            Json::Obj(vec![
                ("path".into(), path),
                ("pathext".into(), var("PATHEXT")),
                ("appdata".into(), var("APPDATA")),
                ("programFiles".into(), var("ProgramFiles")),
                ("programFilesX86".into(), var("ProgramFiles(x86)")),
                ("gobin".into(), var("GOBIN")),
                ("gopath".into(), var("GOPATH")),
            ]),
        ),
        ("spawnEnv".into(), spawn_env),
        (
            "nodePath".into(),
            deps.get("nodePath").cloned().unwrap_or_else(|| flavour.get("node").unwrap().clone()),
        ),
        (
            "homeDir".into(),
            deps.get("homeDir").cloned().unwrap_or_else(|| flavour.get("home").unwrap().clone()),
        ),
        ("dataDir".into(), opt(deps.get("dataDir"))),
        ("workspaceId".into(), opt(deps.get("workspaceId"))),
    ])
}

fn op_for(function: &str) -> &'static str {
    match function {
        "resolveTypeScriptRuntime" => "typescript.resolve",
        "applyTypeScriptRuntime" => "typescript.applyOptions",
        "isAtLeast" => "typescript.isAtLeast",
        "resolvePythonRuntime" => "python.resolve",
        "resolvePythonInterpreter" => "python.interpreter",
        "applyPythonRuntime" => "python.applySettings",
        "resolvePythonServerRoot" => "python.root",
        "resolveRustRuntime" => "rust.resolve",
        "resolveRustServerRoot" => "rust.root",
        "findExecutableOnPath" => "findExecutable",
        "resolveClangdRuntime" => "clangd.resolve",
        "clangdInstallCommand" => "clangd.installCommand",
        "resolveClangdServerRoot" => "genericRoot",
        "resolveSymbolsRuntime" => "symbols.resolve",
        "symbolIndexDatabasePath" => "symbols.databasePath",
        "claimsToolchain" => "toolchain.claims",
        "resolveToolchainRuntime" => "toolchain.resolve",
        "npmEntryPoint" => "toolchain.npmEntryPoint",
        "managedServerRoot" => "installer.managedRoot",
        "managedServerDirs" => "installer.managedDirs",
        "buildInstallCommand" => "installer.buildCommand",
        "installableDefinitionIds" => "installer.installable",
        "prepareDefinitionForRoot" => "prepare",
        "resolveDefinitionRoot" => "resolveRoot",
        "installFailureMessage" => "installer.failureMessage",
        "planInstall" => "installer.plan",
        "normalizeConfig" => "config.normalize",
        "validateConfigWrite" => "config.validateWrite",
        "validateDisabledIds" => "config.validateDisabled",
        "describeExternalSourceFailure" => "external.describeFailure",
        "externalSemanticTokensRequest" => "external.semanticTokensRequest",
        other => panic!("golden names an unknown function {other}"),
    }
}

fn clangd_preset() -> Json {
    let preset = built_in_definitions()
        .iter()
        .find(|p| p.parse::<String>("id").as_deref() == Some("clangd"))
        .unwrap();
    Json::parse(&serde_json::to_string(preset).unwrap()).unwrap()
}

fn replay(flavour_name: &str) {
    let all = golden();
    let flavour = all.get("flavours").and_then(|f| f.get(flavour_name)).unwrap();
    let mut checked = 0;
    for case in all.get("cases").and_then(Json::as_array).unwrap() {
        if case.get("flavour").and_then(Json::as_str) != Some(flavour_name) {
            continue;
        }
        let function = case.get("fn").and_then(Json::as_str).unwrap();
        let deps = case.get("deps").unwrap();
        let mut request = match case.get("args") {
            Some(Json::Obj(entries)) => entries.clone(),
            _ => Vec::new(),
        };
        if function == "npmEntryPoint" {
            let win32 = request.iter().any(|(k, v)| k == "pathApi" && v.as_str() == Some("win32"));
            request.push(("pathWin32".into(), Json::Bool(win32)));
        }
        if function == "resolveClangdServerRoot" {
            request.push(("definition".into(), clangd_preset()));
        }
        request.push(("ctx".into(), context(flavour, deps)));
        let inject: Vec<String> = case
            .get("inject")
            .and_then(Json::as_array)
            .unwrap()
            .iter()
            .filter_map(Json::as_str)
            .map(str::to_owned)
            .collect();
        let host =
            FakeHost { fake: case.get("fake").unwrap(), inject, calls: RefCell::new(Vec::new()) };
        let reply = dispatch(op_for(function), &Json::Obj(request).stringify(), &host)
            .unwrap_or_else(|e| panic!("{function}: {e}"));
        let reply = Json::parse(&reply).unwrap();
        let expected = case.get("expected").unwrap();
        let context_text =
            || format!("{flavour_name} {function} {}", case.get("args").unwrap().stringify());
        if expected.get("thrown").is_some() {
            assert_eq!(reply.get("thrown"), Some(&Json::Bool(true)), "{}", context_text());
        } else {
            let mut actual = reply.get("value").cloned().unwrap_or(Json::Null);
            if let (Json::Arr(ids), "installableDefinitionIds") = (&mut actual, function) {
                // Came after the golden, and depend on this machine.
                let later = ["java", "terraform", "typescript", "python"];
                ids.retain(|id| !id.as_str().is_some_and(|id| later.contains(&id)));
            }
            if function == "planInstall" {
                // The golden recorded only the outcome's kind and message.
                if let Json::Obj(entries) = &mut actual {
                    entries.retain(|(k, _)| k == "kind" || k == "message");
                }
            }
            assert_eq!(
                actual.stringify(),
                expected.get("value").unwrap().stringify(),
                "{}",
                context_text()
            );
        }
        if !["installFailureMessage", "planInstall", "installableDefinitionIds"].contains(&function)
        {
            // Terraform's managed install came after the golden, so where its
            // server is looked for differs.
            let comparable = |calls: &[Json]| {
                let looked_for = |call: &Json| {
                    let call = call.stringify();
                    call.contains("isExecutable") && call.contains("terraform-ls")
                };
                calls
                    .iter()
                    .filter(|call| !looked_for(call))
                    .map(Json::stringify)
                    .collect::<Vec<_>>()
            };
            let Some(Json::Arr(expected_calls)) = case.get("calls") else { panic!("no calls") };
            assert_eq!(
                comparable(&host.calls.into_inner()),
                comparable(expected_calls),
                "probes of {}",
                context_text()
            );
        }
        checked += 1;
    }
    assert!(checked > 1000, "{flavour_name}: only {checked} cases");
}

#[test]
fn posix_flavour_matches_the_typescript() {
    replay("posix");
}

#[test]
fn windows_flavour_matches_the_typescript() {
    replay("win32");
}
