//! Language-server runtime adapters (layer 7, slice 3 of
//! `packages/coc/src/server/language-servers`): which executable, arguments,
//! TypeScript library, Python interpreter and project root each built-in
//! preset starts with on this host, plus the one-click installer's commands.
//! Was coc's `*-adapter.ts`, `adapters.ts` and the pure part of
//! `installer.ts`; the answers and their texts are the same.
//!
//! Every filesystem or process probe goes through [`RuntimeHost`], so a
//! caller (or a test) can answer any probe itself, exactly where the
//! TypeScript took an injected `deps` callback; [`NativeHost`] answers the
//! rest the way the TypeScript defaults did. Paths follow Node's `path` for
//! the flavour the TypeScript used at each step ([`npath::NodePath`]), so
//! POSIX and Windows answers replay on any machine.

mod adapters;
mod clangd;
mod find_executable;
mod installer;
mod java;
pub(crate) mod native;
mod node;
pub(crate) use native::native_realpath;
pub mod npath;
mod python;
mod rust_analyzer;
mod symbols;
mod terraform;
mod toolchain;
mod typescript;

use serde::{Deserialize, Serialize};

use crate::transcripts::json::Json;

pub use adapters::{dispatch, prepare_runtime, resolve_definition_root, PreparedRuntime};
pub use find_executable::find_executable_on_path;
pub use installer::{
    install_failure_message, installable_definition_ids, plan_install, InstallCommand, InstallPlan,
};
pub use native::{native_is_executable, NativeHost};
pub(crate) use node::has_node;
pub use node::{explain_missing_node, needs_node};

/// The packages CoC ships that an adapter asks [`RuntimeHost::resolve_bundled`] for.
pub const BUNDLED_SPECIFIERS: [&str; 3] = [
    typescript::SERVER_CLI_SPECIFIER,
    typescript::TYPESCRIPT_MANIFEST_SPECIFIER,
    python::PYRIGHT_SERVER_SPECIFIER,
];

/// A probe the caller's callback threw from. The TypeScript let the
/// exception propagate unless it caught it at that step; so does `?`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Thrown;

pub type Probe<T> = Result<T, Thrown>;

/// The filesystem and process probes the adapters make. Methods returning
/// `Option<Probe<..>>` answer `None` when the caller supplied nothing, so the
/// adapter applies that step's own default.
pub trait RuntimeHost {
    fn exists(&self, candidate: &str) -> Probe<bool>;
    fn read_json(&self, file: &str) -> Probe<Option<Json>>;
    fn read_file(&self, file: &str) -> Probe<Option<String>>;
    fn is_executable(&self, candidate: &str) -> Probe<bool>;
    fn realpath(&self, candidate: &str) -> Probe<Option<String>>;
    fn read_dir(&self, directory: &str) -> Probe<Vec<String>>;
    fn resolve_bundled(&self, specifier: &str) -> Probe<Option<String>>;
    fn resolve_symbols_binary(&self) -> Probe<Option<String>>;
    fn resolve_on_path(&self, command: &str) -> Option<Probe<Option<String>>>;
    fn run_rustup_which(&self, root_path: &str, timeout_ms: u64) -> Option<Probe<Option<String>>>;
    fn is_rustup_proxy(&self, candidate: &str) -> Option<Probe<bool>>;
}

/// The environment variables the adapters read, looked up by the caller on
/// its own environment object (case-insensitive on Windows, as
/// `process.env` is). `path` is `env.PATH ?? env.Path ?? env.path`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvView {
    pub path: Option<String>,
    pub pathext: Option<String>,
    pub appdata: Option<String>,
    pub program_files: Option<String>,
    pub program_files_x86: Option<String>,
    pub gobin: Option<String>,
    pub gopath: Option<String>,
    pub java_home: Option<String>,
}

/// Everything besides probes an adapter reads from its host and `deps`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeContext {
    /// `process.cwd()`, for `path.resolve`.
    pub cwd: String,
    /// `process.platform`.
    pub host_platform: String,
    /// `deps.platform ?? process.platform`.
    pub platform: String,
    /// `deps.pathApi === path.win32` (Python only; the host flavour otherwise).
    pub path_win32: Option<bool>,
    /// `deps.env ?? process.env`, the variables read.
    #[serde(default)]
    pub env: EnvView,
    /// `deps.env` in full, for a spawned probe; `None` inherits.
    pub spawn_env: Option<Vec<(String, String)>>,
    /// `deps.nodePath ?? process.execPath`.
    pub node_path: String,
    /// `deps.homeDir ?? os.homedir()`.
    pub home_dir: String,
    pub data_dir: Option<String>,
    pub workspace_id: Option<String>,
}

impl RuntimeContext {
    pub fn host_win32(&self) -> bool {
        self.host_platform == "win32"
    }

    pub fn win32(&self) -> bool {
        self.platform == "win32"
    }

    /// The host's own `path`.
    pub fn host_path(&self) -> npath::NodePath<'_> {
        npath::NodePath::new(self.host_win32(), &self.cwd)
    }

    /// `path.win32` or `path.posix` by `deps.platform`.
    pub fn platform_path(&self) -> npath::NodePath<'_> {
        npath::NodePath::new(self.win32(), &self.cwd)
    }

    /// Python's `deps.pathApi ?? path`.
    pub fn python_path(&self) -> npath::NodePath<'_> {
        npath::NodePath::new(self.path_win32.unwrap_or(self.host_win32()), &self.cwd)
    }
}

/// A definition's runtime: the executable and arguments to start, where they
/// came from, and what a user may be shown about them.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Runtime {
    pub command: String,
    pub args: Vec<String>,
    pub origin: &'static str,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_command: Option<String>,
}

/// The parts of a definition the adapters read.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionView {
    pub id: String,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    pub display_name: Option<Json>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub root_markers: Vec<String>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    pub built_in: Option<Json>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    pub initialization_options: Option<Json>,
    #[serde(default, deserialize_with = "crate::language_servers::runtimes::present")]
    pub settings: Option<Json>,
}

impl DefinitionView {
    /// `definition.builtIn === true`.
    pub fn is_built_in(&self) -> bool {
        matches!(self.built_in, Some(Json::Bool(true)))
    }

    /// `${definition.displayName}` for a string name.
    pub fn display_name(&self) -> String {
        match &self.display_name {
            Some(Json::Str(name)) => name.clone(),
            Some(other) => other.stringify(),
            None => "undefined".to_owned(),
        }
    }
}

/// `typeof value === 'object' && value !== null && !Array.isArray(value)`.
pub(crate) fn is_plain_object(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Obj(_)))
}

/// `value ? value : undefined` for a probe answer.
pub(crate) fn truthy(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.is_empty())
}

/// An optional field where `null` is a value, as `undefined` and `null`
/// differ to the TypeScript.
pub(crate) fn present<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Json>, D::Error> {
    Json::deserialize(deserializer).map(Some)
}
