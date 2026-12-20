//! N-API binding for `coc_base::workspace`: the Windows/WSL execution-context
//! helpers behind `@plusplusoneplusplus/coc-core/platform`.
//!
//! Rust reads the host platform, environment and default-distro cache itself.

use coc_base::workspace::{self, ExecutionContext, Host};
use napi::bindgen_prelude::Either;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// An execution context. `kind` is `windows` or `wsl`; the other fields are
/// set only for the kind they belong to.
#[napi(object)]
pub struct NativeWorkspaceExecutionContext {
    #[napi(ts_type = "'windows' | 'wsl'")]
    pub kind: String,
    pub working_directory: Option<String>,
    pub linux_working_directory: Option<String>,
    pub distro: Option<String>,
    pub original_working_directory: Option<String>,
}

#[napi(object)]
pub struct WindowsExecutionContext {
    #[napi(ts_type = "'windows'")]
    pub kind: String,
    pub working_directory: Option<String>,
}

#[napi(object)]
pub struct WslExecutionContext {
    #[napi(ts_type = "'wsl'")]
    pub kind: String,
    pub linux_working_directory: String,
    pub distro: Option<String>,
    pub original_working_directory: String,
}

fn to_js(context: ExecutionContext) -> Either<WindowsExecutionContext, WslExecutionContext> {
    match context {
        ExecutionContext::Windows { working_directory } => {
            Either::A(WindowsExecutionContext { kind: "windows".into(), working_directory })
        }
        ExecutionContext::Wsl { linux_working_directory, distro, original_working_directory } => {
            Either::B(WslExecutionContext {
                kind: "wsl".into(),
                linux_working_directory,
                distro,
                original_working_directory,
            })
        }
    }
}

fn from_js(context: NativeWorkspaceExecutionContext) -> Result<ExecutionContext> {
    match context.kind.as_str() {
        "wsl" => Ok(ExecutionContext::Wsl {
            linux_working_directory: context.linux_working_directory.ok_or_else(|| {
                Error::new(Status::InvalidArg, "WSL context requires linuxWorkingDirectory")
            })?,
            distro: context.distro,
            original_working_directory: context.original_working_directory.ok_or_else(|| {
                Error::new(Status::InvalidArg, "WSL context requires originalWorkingDirectory")
            })?,
        }),
        "windows" => Ok(ExecutionContext::Windows { working_directory: context.working_directory }),
        _ => Err(Error::new(Status::InvalidArg, "Unknown workspace execution context kind")),
    }
}

fn fail(e: workspace::WorkspaceError) -> Error {
    Error::new(Status::GenericFailure, e.0)
}

/// `resolveWorkspaceExecutionContext`.
#[napi]
pub fn resolve_workspace_execution_context(
    working_directory: Option<String>,
) -> Either<WindowsExecutionContext, WslExecutionContext> {
    to_js(Host::current().resolve_context(working_directory.as_deref()))
}

/// `translatePathForExecution`: throws for a path the context cannot reach.
#[napi]
pub fn translate_path_for_execution(
    target_path: String,
    context: NativeWorkspaceExecutionContext,
) -> Result<String> {
    workspace::translate_for_execution(&target_path, &from_js(context)?).map_err(fail)
}

/// `translatePathForHostFilesystem`.
#[napi]
pub fn translate_path_for_host_filesystem(
    target_path: String,
    context: Option<NativeWorkspaceExecutionContext>,
) -> Result<String> {
    let context = context.map(from_js).transpose()?;
    Host::current().translate_for_host_filesystem(&target_path, context.as_ref()).map_err(fail)
}

/// `resolvePathInExecutionContext`.
#[napi]
pub fn resolve_path_in_execution_context(
    base_path: String,
    segments: Option<Vec<String>>,
) -> String {
    let segments = segments.unwrap_or_default();
    let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
    Host::current().resolve_path_in_context(&base_path, &segments)
}

/// `resolvePathForHostFilesystem`.
#[napi]
pub fn resolve_path_for_host_filesystem(
    base_path: String,
    segments: Option<Vec<String>>,
) -> Result<String> {
    let segments = segments.unwrap_or_default();
    let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
    Host::current().resolve_path_for_host_filesystem(&base_path, &segments).map_err(fail)
}

/// `normalizeExecutionPath`.
#[napi]
pub fn normalize_execution_path(path_like: String) -> String {
    Host::current().normalize_execution_path(&path_like)
}

/// `isWithinDirectory`.
#[napi]
pub fn is_within_directory(target: String, base: String) -> bool {
    Host::current().is_within_directory(&target, &base)
}

/// `buildWslCommandArgs`.
#[napi]
pub fn build_wsl_command_args(context: WslExecutionContext, argv: Vec<String>) -> Vec<String> {
    let argv: Vec<&str> = argv.iter().map(String::as_str).collect();
    workspace::build_wsl_command_args(
        &context.linux_working_directory,
        context.distro.as_deref(),
        &argv,
    )
}

/// `normalizeWslExecutionPath`.
#[napi]
pub fn normalize_wsl_execution_path(linux_path: String, distro: Option<String>) -> String {
    workspace::normalize_wsl_execution_path(&linux_path, distro.as_deref())
}

/// Locate `wsl.exe` using the host's `SystemRoot` environment variable.
#[napi]
pub fn get_wsl_executable_path() -> Result<String> {
    let system_root = std::env::var("SystemRoot").ok();
    workspace::wsl_executable_path(system_root.as_deref()).map_err(fail)
}

/// `getDefaultWslDistro`: the cached default distro; never spawns.
#[napi]
pub fn get_default_wsl_distro() -> Option<String> {
    workspace::default_wsl_distro(cfg!(windows))
}

/// `clearWorkspaceExecutionCaches`.
#[napi]
pub fn clear_workspace_execution_caches() {
    workspace::clear_workspace_execution_caches();
}

/// `getDefaultWslDistroAsync`: spawns `wsl.exe -l -v` at most once per
/// definitive answer; concurrent callers share the spawn.
#[napi]
pub async fn get_default_wsl_distro_async() -> Option<String> {
    workspace::default_wsl_distro_async(cfg!(windows)).await
}

/// Warm the cache before establishing synchronous workspace identities.
#[napi]
pub async fn warm_wsl_distro_cache() {
    workspace::default_wsl_distro_async(cfg!(windows)).await;
}

/// `resolveWorkspaceExecutionContextAsync`.
#[napi]
pub async fn resolve_workspace_execution_context_async(
    working_directory: Option<String>,
) -> Either<WindowsExecutionContext, WslExecutionContext> {
    to_js(workspace::resolve_context_async(cfg!(windows), working_directory.as_deref()).await)
}

/// `translatePathForHostFilesystemAsync`.
#[napi]
pub async fn translate_path_for_host_filesystem_async(
    target_path: String,
    context: Option<NativeWorkspaceExecutionContext>,
) -> Result<String> {
    workspace::translate_for_host_filesystem_async(
        cfg!(windows),
        &target_path,
        context.map(from_js).transpose()?,
    )
    .await
    .map_err(fail)
}

/// `resolvePathForHostFilesystemAsync`.
#[napi]
pub async fn resolve_path_for_host_filesystem_async(
    base_path: String,
    segments: Option<Vec<String>>,
) -> Result<String> {
    let segments = segments.unwrap_or_default();
    let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
    workspace::resolve_path_for_host_filesystem_async(cfg!(windows), &base_path, &segments)
        .await
        .map_err(fail)
}

/// `normalizeExecutionPathAsync`.
#[napi]
pub async fn normalize_execution_path_async(path_like: String) -> String {
    workspace::normalize_execution_path_async(cfg!(windows), &path_like).await
}

#[napi(ts_return_type = "context is WslExecutionContext")]
pub fn is_wsl_execution_context(context: NativeWorkspaceExecutionContext) -> bool {
    context.kind == "wsl"
}

#[napi]
pub fn is_wsl_path(path_like: String) -> bool {
    Host::current().is_wsl_path(&path_like)
}
