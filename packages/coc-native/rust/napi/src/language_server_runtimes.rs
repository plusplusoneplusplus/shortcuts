//! N-API binding for the language-server runtime adapters
//! (`core::language_servers::runtimes`): executables, arguments, project
//! roots and installer commands for the built-in presets.
//! `src/language-server-runtimes.ts` wraps it.
//!
//! Synchronous, as the TypeScript was: a handful of `stat`s, small reads and
//! at most one bounded `rustup which`. A probe named in `injected` is asked of
//! the wrapper's callback (a test's fake, or Node-only answers such as
//! `require.resolve`); every other probe runs natively.

use coc_native_core::language_servers::runtimes::{self, NativeHost, Probe, RuntimeHost, Thrown};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::Function;
use napi_derive::napi;

/// Answers probes through the wrapper's callback where asked to.
struct JsHost<'a> {
    injected: Vec<String>,
    callback: Function<'a, String, String>,
}

impl JsHost<'_> {
    fn has(&self, name: &str) -> bool {
        self.injected.iter().any(|op| op == name)
    }

    /// `callback(JSON.stringify([name, ...args]))`, answered as
    /// `{"value": ..}` or `{"thrown": true}`.
    fn ask(&self, name: &str, args: &[&str]) -> Probe<Json> {
        let mut request = String::from("[");
        coc_native_core::transcripts::json::write_js_string(&mut request, name);
        for arg in args {
            request.push(',');
            coc_native_core::transcripts::json::write_js_string(&mut request, arg);
        }
        request.push(']');
        let reply = self.callback.call(request).map_err(|_| Thrown)?;
        let reply = Json::parse(&reply).ok_or(Thrown)?;
        if reply.get("thrown").is_some() {
            return Err(Thrown);
        }
        Ok(reply.get("value").cloned().unwrap_or(Json::Null))
    }

    fn ask_string(&self, name: &str, args: &[&str]) -> Probe<Option<String>> {
        Ok(self.ask(name, args)?.as_str().map(str::to_owned))
    }

    fn ask_bool(&self, name: &str, args: &[&str]) -> Probe<bool> {
        Ok(matches!(self.ask(name, args)?, Json::Bool(true)))
    }
}

impl RuntimeHost for JsHost<'_> {
    fn exists(&self, candidate: &str) -> Probe<bool> {
        if self.has("exists") {
            self.ask_bool("exists", &[candidate])
        } else {
            NativeHost.exists(candidate)
        }
    }

    fn read_json(&self, file: &str) -> Probe<Option<Json>> {
        if self.has("readJson") {
            Ok(Some(self.ask("readJson", &[file])?).filter(|value| *value != Json::Null))
        } else {
            NativeHost.read_json(file)
        }
    }

    fn read_file(&self, file: &str) -> Probe<Option<String>> {
        if self.has("readFile") {
            self.ask_string("readFile", &[file])
        } else {
            NativeHost.read_file(file)
        }
    }

    fn is_executable(&self, candidate: &str) -> Probe<bool> {
        if self.has("isExecutable") {
            self.ask_bool("isExecutable", &[candidate])
        } else {
            NativeHost.is_executable(candidate)
        }
    }

    fn realpath(&self, candidate: &str) -> Probe<Option<String>> {
        if self.has("realpath") {
            self.ask_string("realpath", &[candidate])
        } else {
            NativeHost.realpath(candidate)
        }
    }

    fn read_dir(&self, directory: &str) -> Probe<Vec<String>> {
        if !self.has("readDir") {
            return NativeHost.read_dir(directory);
        }
        match self.ask("readDir", &[directory])? {
            Json::Arr(items) => {
                Ok(items.iter().filter_map(Json::as_str).map(str::to_owned).collect())
            }
            _ => Err(Thrown),
        }
    }

    fn resolve_bundled(&self, specifier: &str) -> Probe<Option<String>> {
        if self.has("resolveBundled") {
            self.ask_string("resolveBundled", &[specifier])
        } else {
            NativeHost.resolve_bundled(specifier)
        }
    }

    fn resolve_symbols_binary(&self) -> Probe<Option<String>> {
        if self.has("resolveSymbolsLspBinary") {
            self.ask_string("resolveSymbolsLspBinary", &[])
        } else {
            NativeHost.resolve_symbols_binary()
        }
    }

    fn resolve_on_path(&self, command: &str) -> Option<Probe<Option<String>>> {
        self.has("resolveOnPath").then(|| self.ask_string("resolveOnPath", &[command]))
    }

    fn run_rustup_which(&self, root_path: &str, timeout_ms: u64) -> Option<Probe<Option<String>>> {
        self.has("runRustupWhich")
            .then(|| self.ask_string("runRustupWhich", &[root_path, &timeout_ms.to_string()]))
    }

    fn is_rustup_proxy(&self, candidate: &str) -> Option<Probe<bool>> {
        self.has("isRustupProxy").then(|| self.ask_bool("isRustupProxy", &[candidate]))
    }
}

/// Answers one adapter question (`op`, e.g. `prepare`, `resolveRoot`,
/// `rust.resolve`, `installer.plan`) for a JSON request. Probes named in
/// `injected` call `host(JSON.stringify([probe, ...args]))`, which answers
/// `{"value": ..}` or `{"thrown": true}`. Returns `{"value": ..}`, or
/// `{"thrown": true}` when a probe threw.
#[napi]
pub fn language_server_runtime(
    op: String,
    request: String,
    injected: Vec<String>,
    host: Function<'_, String, String>,
) -> napi::Result<String> {
    let host = JsHost { injected, callback: host };
    runtimes::dispatch(&op, &request, &host).map_err(napi::Error::from_reason)
}
