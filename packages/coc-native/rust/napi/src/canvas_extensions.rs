//! N-API bindings for coc's canvas-extension storage and planning
//! (`coc_native_core::canvas_extensions`).
//!
//! Package records cross as JSON text so the stored key order survives.
//! Generated-package calls are synchronous like their TypeScript callers;
//! the folder scans that were asynchronous (discovery, session owners) run on
//! a worker. Thrown errors carry their JavaScript class and Node `code` in a
//! `[canvasext:<Class>:<code>] ` prefix that `src/canvas-extensions.ts` turns
//! back into the error the TypeScript threw.

use coc_native_core::canvas::fsx;
use coc_native_core::canvas::js;
use coc_native_core::canvas_extensions::discovery::{discover_directory, DiscoveredExtension};
use coc_native_core::canvas_extensions::generated::{self, SourceContext};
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
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn thrown(failure: Failure) -> Error {
    let code = failure.code.map(|c| format!(":{c}")).unwrap_or_default();
    Error::new(
        Status::GenericFailure,
        format!("[canvasext:{}{code}] {}", failure.class, failure.message),
    )
}

fn owner(workspace_id: String, process_id: String) -> Owner {
    Owner { workspace_id, process_id }
}

fn parse(text: &str) -> Result<Json> {
    js::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

/// A conversation that owns extension state.
#[napi(object)]
pub struct CanvasExtensionOwnerRef {
    pub workspace_id: String,
    pub process_id: String,
}

/// `DiscoveredCanvasExtension` as the folder scan finds it.
#[napi(object)]
pub struct DiscoveredCanvasExtensionEntry {
    pub extension_key: String,
    pub name: String,
    pub owner_workspace_id: String,
    pub extension_path: String,
    pub cwd: String,
    pub description: Option<String>,
    pub content_hash: String,
}

impl From<DiscoveredExtension> for DiscoveredCanvasExtensionEntry {
    fn from(e: DiscoveredExtension) -> Self {
        DiscoveredCanvasExtensionEntry {
            extension_key: e.extension_key,
            name: e.name,
            owner_workspace_id: e.owner_workspace_id,
            extension_path: e.extension_path,
            cwd: e.cwd,
            description: e.description,
            content_hash: e.content_hash,
        }
    }
}

/// One `session.mcp.list` server.
#[napi(object)]
pub struct CanvasMcpServerEntry {
    pub name: String,
    pub status: String,
    pub source: String,
}

/// A resolved MCP server's name and definition source.
#[napi(object)]
pub struct CanvasMcpServerSource {
    pub name: String,
    pub source: String,
}

/// `sessionWorkspacePath(dataDir, owner)`.
#[napi]
pub fn canvas_ext_session_workspace_path(
    data_dir: String,
    workspace_id: String,
    process_id: String,
) -> Result<String> {
    session_workspace_path(
        Flavor::host(),
        &process_cwd(),
        &data_dir,
        &owner(workspace_id, process_id),
    )
    .map_err(thrown)
}

/// `listSessionWorkspaceOwners(dataDir)`, on a worker.
#[napi]
pub async fn canvas_ext_list_session_owners(
    data_dir: String,
) -> Result<Vec<CanvasExtensionOwnerRef>> {
    napi::tokio::task::spawn_blocking(move || {
        list_session_workspace_owners(Flavor::host(), &process_cwd(), &data_dir)
            .map(|owners| {
                owners
                    .into_iter()
                    .map(|o| CanvasExtensionOwnerRef {
                        workspace_id: o.workspace_id,
                        process_id: o.process_id,
                    })
                    .collect()
            })
            .map_err(thrown)
    })
    .await
    .map_err(|e| Error::from_reason(e.to_string()))?
}

/// One extensions directory's folders (`discoverDirectory`), on a worker.
#[napi]
pub async fn canvas_ext_discover_directory(
    directory: String,
    owner_workspace_id: String,
    repo_root: Option<String>,
) -> Result<Vec<DiscoveredCanvasExtensionEntry>> {
    napi::tokio::task::spawn_blocking(move || {
        discover_directory(Flavor::host(), &directory, &owner_workspace_id, repo_root.as_deref())
            .map(|list| list.into_iter().map(Into::into).collect())
            .map_err(thrown)
    })
    .await
    .map_err(|e| Error::from_reason(e.to_string()))?
}

/// `readCanvasExtensionInstance`'s verdict: `ok`, `not-extension`, `syntax`
/// (the caller lets `JSON.parse` throw) or `invalid`.
#[napi]
pub fn canvas_ext_check_instance(canvas_type: String, content: String) -> String {
    match check_instance(&canvas_type, &content) {
        InstanceCheck::Valid(_) => "ok",
        InstanceCheck::NotExtension => "not-extension",
        InstanceCheck::Syntax => "syntax",
        InstanceCheck::Invalid => "invalid",
    }
    .to_owned()
}

/// The extension-key prefix of an owner's generated packages.
#[napi]
pub fn canvas_ext_generated_key_prefix(workspace_id: String, process_id: String) -> String {
    generated_key_prefix(&owner(workspace_id, process_id))
}

/// `generatedOwnerRoot`.
#[napi]
pub fn canvas_ext_generated_owner_root(
    data_dir: String,
    workspace_id: String,
    process_id: String,
) -> Result<String> {
    generated::generated_owner_root(
        Flavor::host(),
        &process_cwd(),
        &data_dir,
        &owner(workspace_id, process_id),
    )
    .map_err(thrown)
}

/// `generatedPackageRoot`.
#[napi]
pub fn canvas_ext_generated_package_root(
    data_dir: String,
    workspace_id: String,
    process_id: String,
    id: String,
) -> Result<String> {
    generated::generated_package_root(
        Flavor::host(),
        &process_cwd(),
        &data_dir,
        &owner(workspace_id, process_id),
        &id,
    )
    .map_err(thrown)
}

/// `generatedExtensionKey`.
#[napi]
pub fn canvas_ext_generated_extension_key(
    workspace_id: String,
    process_id: String,
    id: String,
) -> Result<String> {
    generated::generated_extension_key(&owner(workspace_id, process_id), &id).map_err(thrown)
}

/// `assertManagedPath`.
#[napi]
pub fn canvas_ext_assert_managed_path(data_dir: String, target: String) -> Result<()> {
    fsx::assert_managed_path(&data_dir, &target).map_err(thrown)
}

/// `removeManagedPath`.
#[napi]
pub fn canvas_ext_remove_managed_path(data_dir: String, target: String) -> Result<()> {
    fsx::remove_managed_path(&data_dir, &target).map_err(thrown)
}

/// `readGeneratedPackage` as JSON text, or `null` without a publication.
#[napi]
pub fn canvas_ext_read_generated_package(
    data_dir: String,
    workspace_id: String,
    process_id: String,
    id: String,
) -> Result<Option<String>> {
    generated::read_generated_package(&data_dir, &owner(workspace_id, process_id), &id)
        .map(|item| item.map(|v| v.stringify()))
        .map_err(thrown)
}

/// `listGeneratedPackages` as a JSON array.
#[napi]
pub fn canvas_ext_list_generated_packages(
    data_dir: String,
    workspace_id: String,
    process_id: String,
) -> Result<String> {
    generated::list_generated_packages(&data_dir, &owner(workspace_id, process_id))
        .map(|items| Json::Arr(items).stringify())
        .map_err(thrown)
}

/// `writeGeneratedPublication`; `publication` is JSON text.
#[napi]
pub fn canvas_ext_write_generated_publication(
    data_dir: String,
    workspace_id: String,
    process_id: String,
    publication: String,
) -> Result<()> {
    generated::write_generated_publication(
        &data_dir,
        &owner(workspace_id, process_id),
        &parse(&publication)?,
    )
    .map_err(thrown)
}

/// `readSource`; `source` is `null` when the caller's value is not a string.
#[napi]
pub fn canvas_ext_read_source(
    source: Option<String>,
    roots: Vec<String>,
    limit: f64,
) -> Result<Buffer> {
    generated::read_source(source.as_deref(), &roots, limit as u64)
        .map(Buffer::from)
        .map_err(thrown)
}

/// `stageGeneratedPackage`; `args` is the tool's `{ sourcePath, assets }` as
/// JSON text. Answers the staged package as JSON text.
#[napi]
#[allow(clippy::too_many_arguments)]
pub fn canvas_ext_stage_generated_package(
    data_dir: String,
    workspace_id: String,
    process_id: String,
    cwd: String,
    roots: Vec<String>,
    args: String,
    id: String,
    revision: String,
) -> Result<String> {
    let context = SourceContext { cwd, roots };
    generated::stage_generated_package(
        &data_dir,
        &owner(workspace_id, process_id),
        &context,
        &parse(&args)?,
        &id,
        &revision,
    )
    .map(|v| v.stringify())
    .map_err(thrown)
}

/// `session.mcp.list`'s servers from a resolution and `enabledMcpServers`.
#[napi]
pub fn canvas_mcp_server_statuses(
    servers: Vec<CanvasMcpServerSource>,
    enabled: Option<Vec<String>>,
) -> Vec<CanvasMcpServerEntry> {
    let pairs: Vec<(String, String)> = servers.into_iter().map(|s| (s.name, s.source)).collect();
    canvas_mcp_servers(&pairs, enabled.as_deref())
        .into_iter()
        .map(|e| CanvasMcpServerEntry {
            name: e.name,
            status: e.status.into(),
            source: e.source.into(),
        })
        .collect()
}
