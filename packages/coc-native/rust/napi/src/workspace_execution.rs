//! N-API binding for `coc_base::workspace`: the Windows/WSL execution-context
//! helpers behind `@plusplusoneplusplus/coc-core/platform`.
//!
//! Synchronous and stateless: the caller passes the facts the TypeScript code
//! used to read from `process.platform` and its distro cache (`win32`,
//! `defaultDistro`), so `coc-core` keeps owning `wsl.exe` spawning and the
//! cache, and tests can still fake the platform.

use coc_base::workspace::{self, ExecutionContext, Host};
use napi::{Error, Result, Status};
use napi_derive::napi;

/// An execution context. `kind` is `windows` or `wsl`; the other fields are
/// set only for the kind they belong to.
#[napi(object)]
pub struct WorkspaceExecutionContext {
    pub kind: String,
    pub working_directory: Option<String>,
    pub linux_working_directory: Option<String>,
    pub distro: Option<String>,
    pub original_working_directory: Option<String>,
}

fn to_js(context: ExecutionContext) -> WorkspaceExecutionContext {
    match context {
        ExecutionContext::Windows { working_directory } => WorkspaceExecutionContext {
            kind: "windows".into(),
            working_directory,
            linux_working_directory: None,
            distro: None,
            original_working_directory: None,
        },
        ExecutionContext::Wsl { linux_working_directory, distro, original_working_directory } => {
            WorkspaceExecutionContext {
                kind: "wsl".into(),
                working_directory: None,
                linux_working_directory: Some(linux_working_directory),
                distro,
                original_working_directory: Some(original_working_directory),
            }
        }
    }
}

fn from_js(context: WorkspaceExecutionContext) -> ExecutionContext {
    if context.kind == "wsl" {
        ExecutionContext::Wsl {
            linux_working_directory: context.linux_working_directory.unwrap_or_default(),
            distro: context.distro,
            original_working_directory: context.original_working_directory.unwrap_or_default(),
        }
    } else {
        ExecutionContext::Windows { working_directory: context.working_directory }
    }
}

fn host(win32: bool, default_distro: Option<String>) -> Host {
    Host { win32, default_distro }
}

fn fail(e: workspace::WorkspaceError) -> Error {
    Error::new(Status::GenericFailure, e.0)
}

/// `resolveWorkspaceExecutionContext`.
#[napi]
pub fn resolve_workspace_execution_context(
    working_directory: Option<String>,
    win32: bool,
    default_distro: Option<String>,
) -> WorkspaceExecutionContext {
    to_js(host(win32, default_distro).resolve_context(working_directory.as_deref()))
}

/// `translatePathForExecution`: throws for a path the context cannot reach.
#[napi]
pub fn translate_path_for_execution(
    target_path: String,
    context: WorkspaceExecutionContext,
) -> Result<String> {
    workspace::translate_for_execution(&target_path, &from_js(context)).map_err(fail)
}

/// `translatePathForHostFilesystem`.
#[napi]
pub fn translate_path_for_host_filesystem(
    target_path: String,
    context: Option<WorkspaceExecutionContext>,
    win32: bool,
    default_distro: Option<String>,
) -> Result<String> {
    let context = context.map(from_js);
    host(win32, default_distro)
        .translate_for_host_filesystem(&target_path, context.as_ref())
        .map_err(fail)
}

/// `resolvePathInExecutionContext`.
#[napi]
pub fn resolve_path_in_execution_context(
    base_path: String,
    segments: Vec<String>,
    win32: bool,
    default_distro: Option<String>,
) -> String {
    let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
    host(win32, default_distro).resolve_path_in_context(&base_path, &segments)
}

/// `resolvePathForHostFilesystem`.
#[napi]
pub fn resolve_path_for_host_filesystem(
    base_path: String,
    segments: Vec<String>,
    win32: bool,
    default_distro: Option<String>,
) -> Result<String> {
    let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
    host(win32, default_distro)
        .resolve_path_for_host_filesystem(&base_path, &segments)
        .map_err(fail)
}

/// `normalizeExecutionPath`.
#[napi]
pub fn normalize_execution_path(
    path_like: String,
    win32: bool,
    default_distro: Option<String>,
) -> String {
    host(win32, default_distro).normalize_execution_path(&path_like)
}

/// `isWithinDirectory`.
#[napi]
pub fn is_within_directory(
    target: String,
    base: String,
    win32: bool,
    default_distro: Option<String>,
) -> bool {
    host(win32, default_distro).is_within_directory(&target, &base)
}

/// `buildWslCommandArgs`.
#[napi]
pub fn build_wsl_command_args(
    linux_working_directory: String,
    distro: Option<String>,
    argv: Vec<String>,
) -> Vec<String> {
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    workspace::build_wsl_command_args(&linux_working_directory, distro.as_deref(), &argv)
}

/// `normalizeWslExecutionPath`.
#[napi]
pub fn normalize_wsl_execution_path(linux_path: String, distro: Option<String>) -> String {
    workspace::normalize_wsl_execution_path(&linux_path, distro.as_deref())
}

/// `getWslExecutablePath`, given `%SystemRoot%`.
#[napi]
pub fn wsl_executable_path(system_root: Option<String>) -> Result<String> {
    workspace::wsl_executable_path(system_root.as_deref()).map_err(fail)
}

/// The starred distro in `wsl.exe -l -v` output, if any.
#[napi]
pub fn parse_default_wsl_distro(output: String) -> Option<String> {
    workspace::parse_default_wsl_distro(&output)
}
