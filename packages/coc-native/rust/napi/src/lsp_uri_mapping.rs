//! N-API binding for language-server URI mapping
//! (`coc_native_core::language_servers::uri_mapping`) with this host's
//! `path`/`url` flavour. Payloads cross as JSON text.
//! `src/language-server-uris.ts` wraps it.

use std::collections::HashMap;

use coc_native_core::language_servers::uri_mapping::{self as uris, PathFlavor};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn with_flavor<T>(run: impl FnOnce(PathFlavor) -> T) -> T {
    with_flavor_of(cfg!(windows), run)
}

fn with_flavor_of<T>(win32: bool, run: impl FnOnce(PathFlavor) -> T) -> T {
    // `process.cwd()` is this process's working directory.
    let cwd = std::env::current_dir().map(|dir| dir.display().to_string()).unwrap_or_default();
    run(PathFlavor { win32, cwd: &cwd })
}

fn parse(json: &str) -> Result<Json> {
    Json::parse(json).ok_or_else(|| Error::new(Status::InvalidArg, "payload is not JSON"))
}

#[napi(object)]
pub struct LspBrowserDocument {
    pub workspace_id: String,
    pub relative_path: String,
}

#[napi(object)]
pub struct LspExternalResource {
    pub resource_id: String,
    pub display_name: String,
}

/// `{ ok: true, relativePath, absolutePath, uri }` or `{ ok: false, reason }`.
#[napi(object)]
pub struct LspDocumentResolution {
    pub ok: bool,
    pub relative_path: Option<String>,
    pub absolute_path: Option<String>,
    pub uri: Option<String>,
    pub reason: Option<String>,
}

/// `{ ok: true, valueJson }` or `{ ok: false, uri }` (the refused URI).
#[napi(object)]
pub struct LspTranslation {
    pub ok: bool,
    pub value_json: Option<String>,
    pub uri: Option<String>,
}

#[napi]
pub fn lsp_browser_document_uri(workspace_id: String, relative_path: String) -> String {
    uris::browser_document_uri(&workspace_id, &relative_path)
}

#[napi]
pub fn lsp_parse_browser_document_uri(uri: String) -> Option<LspBrowserDocument> {
    uris::parse_browser_document_uri(&uri)
        .map(|(workspace_id, relative_path)| LspBrowserDocument { workspace_id, relative_path })
}

#[napi]
pub fn lsp_external_resource_uri(resource_id: String, display_name: String) -> String {
    uris::external_resource_uri(&resource_id, &display_name)
}

#[napi]
pub fn lsp_parse_external_resource_uri(uri: String) -> Option<LspExternalResource> {
    uris::parse_external_resource_uri(&uri)
        .map(|(resource_id, display_name)| LspExternalResource { resource_id, display_name })
}

#[napi]
pub fn lsp_collect_uris(value_json: String) -> Result<Vec<String>> {
    Ok(uris::collect_uris(&parse(&value_json)?))
}

#[napi]
pub fn lsp_resolve_workspace_document(
    workspace_root: String,
    relative_path: String,
) -> LspDocumentResolution {
    match with_flavor(|flavor| {
        uris::resolve_workspace_document(flavor, &workspace_root, &relative_path)
    }) {
        Ok(document) => LspDocumentResolution {
            ok: true,
            relative_path: Some(document.relative_path),
            absolute_path: Some(document.absolute_path),
            uri: Some(document.uri),
            reason: None,
        },
        Err(reason) => LspDocumentResolution {
            ok: false,
            relative_path: None,
            absolute_path: None,
            uri: None,
            reason: Some(reason.as_str().into()),
        },
    }
}

/// `windows` picks `path.win32` rules (or POSIX when false) instead of this
/// host's.
#[napi]
pub fn lsp_is_inside_root(root: String, candidate: String, windows: Option<bool>) -> bool {
    with_flavor_of(windows.unwrap_or(cfg!(windows)), |flavor| {
        uris::is_inside_root(flavor, &root, &candidate)
    })
}

/// `{ ok: true, uri }` or `{ ok: false, reason }`, in `LspDocumentResolution`'s shape.
#[napi]
pub fn lsp_to_server_uri(
    uri: String,
    workspace_id: String,
    workspace_root: String,
) -> LspDocumentResolution {
    let mapped =
        with_flavor(|flavor| uris::to_server_uri(flavor, &uri, &workspace_id, &workspace_root));
    let (ok, uri, reason) = match mapped {
        Ok(uri) => (true, Some(uri), None),
        Err(reason) => (false, None, Some(reason.as_str().to_owned())),
    };
    LspDocumentResolution { ok, relative_path: None, absolute_path: None, uri, reason }
}

#[napi]
pub fn lsp_to_browser_uri(uri: String, workspace_id: String, workspace_root: String) -> String {
    with_flavor(|flavor| uris::to_browser_uri(flavor, &uri, &workspace_id, &workspace_root))
}

#[napi]
pub fn lsp_translate_to_server(
    value_json: String,
    workspace_id: String,
    workspace_root: String,
) -> Result<LspTranslation> {
    let value = parse(&value_json)?;
    Ok(
        match with_flavor(|flavor| {
            uris::translate_to_server(flavor, &value, &workspace_id, &workspace_root)
        }) {
            Ok(value) => {
                LspTranslation { ok: true, value_json: Some(value.stringify()), uri: None }
            }
            Err(uri) => LspTranslation { ok: false, value_json: None, uri: Some(uri) },
        },
    )
}

/// The payload with workspace files as browser URIs; a URI left as it was
/// is replaced from `external` when it names one there.
#[napi]
pub fn lsp_translate_to_browser(
    value_json: String,
    workspace_id: String,
    workspace_root: String,
    external: Option<HashMap<String, String>>,
) -> Result<String> {
    let value = parse(&value_json)?;
    Ok(with_flavor(|flavor| {
        uris::translate_to_browser(
            flavor,
            &value,
            &workspace_id,
            &workspace_root,
            external.as_ref(),
        )
    })
    .stringify())
}
