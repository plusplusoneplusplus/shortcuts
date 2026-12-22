//! Translation between browser document identity and host file URIs (was
//! coc's `server/language-servers/uri-mapping.ts`).
//!
//! The browser never learns a host filesystem path. It addresses a document as
//! `coc-file://<workspaceId>/<relative/path>`, and this module maps that onto
//! the owning host's `file://` URI on the way in and back again on the way out.
//! Anything the server reports from outside the workspace root keeps its own
//! URI, so the client can treat it as an external, read-only target.
//!
//! The mapping is also the access check: a request whose URI does not resolve
//! to a file inside the client's own workspace is refused rather than
//! forwarded.
//!
//! Paths follow Node's `path` and `url` for one [`PathFlavor`]: POSIX, or
//! Windows (`path.win32`, `pathToFileURL(p, { windows: true })`), so either
//! host's answers can be checked on any machine.

use std::collections::HashMap;

use coc_base::workspace::{win32_resolve_in, win32_split_root};

use super::file_match::normalize_relative_path;
use crate::transcripts::json::Json;

/// Scheme used for every document the browser owns.
pub const BROWSER_URI_SCHEME: &str = "coc-file";

/// Scheme for a read-only file outside every workspace, named by an opaque
/// capability id and a display basename.
pub const EXTERNAL_URI_SCHEME: &str = "coc-lsp-external";

/// JSON payload keys that carry a document URI in the LSP specification.
const URI_KEYS: [&str; 7] =
    ["uri", "targetUri", "newUri", "oldUri", "rootUri", "documentUri", "externalUri"];

/// Node's `path`/`url` flavour, with the working directory `path.resolve`
/// falls back to (`process.cwd()`).
#[derive(Clone, Copy, Debug)]
pub struct PathFlavor<'a> {
    pub win32: bool,
    pub cwd: &'a str,
}

impl PathFlavor<'_> {
    fn sep(&self) -> char {
        if self.win32 {
            '\\'
        } else {
            '/'
        }
    }
}

/// Why a document path or URI could not be mapped to a host file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UriMappingFailure {
    EmptyPath,
    AbsolutePath,
    EscapesWorkspace,
    ForeignWorkspace,
    UnsupportedScheme,
}

impl UriMappingFailure {
    /// The TypeScript `UriMappingFailure` string.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::EmptyPath => "empty-path",
            Self::AbsolutePath => "absolute-path",
            Self::EscapesWorkspace => "escapes-workspace",
            Self::ForeignWorkspace => "foreign-workspace",
            Self::UnsupportedScheme => "unsupported-scheme",
        }
    }
}

/// A workspace document resolved to its host file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedDocument {
    pub relative_path: String,
    pub absolute_path: String,
    pub uri: String,
}

// ---------------------------------------------------------------------------
// encodeURIComponent / decodeURIComponent
// ---------------------------------------------------------------------------

/// `encodeURIComponent`.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `decodeURIComponent`; `None` where JavaScript throws a `URIError`.
pub fn decode_uri_component(value: &str) -> Option<String> {
    if !value.contains('%') {
        return Some(value.to_owned());
    }
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = value.get(i + 1..i + 3)?;
            if !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

// ---------------------------------------------------------------------------
// Browser and external URIs
// ---------------------------------------------------------------------------

/// Browser-facing identity of a document.
pub fn browser_document_uri(workspace_id: &str, relative_path: &str) -> String {
    let segments: Vec<String> = normalize_relative_path(relative_path)
        .split('/')
        .filter(|segment| !segment.is_empty())
        .map(encode_uri_component)
        .collect();
    format!("{BROWSER_URI_SCHEME}://{}/{}", encode_uri_component(workspace_id), segments.join("/"))
}

/// Inverse of [`browser_document_uri`]: `(workspaceId, relativePath)`;
/// `None` for any other URI.
pub fn parse_browser_document_uri(uri: &str) -> Option<(String, String)> {
    let rest = uri.strip_prefix("coc-file://")?;
    let slash = rest.find('/')?;
    if slash == 0 {
        return None;
    }
    let workspace_id = decode_uri_component(&rest[..slash])?;
    let relative_path = rest[slash + 1..]
        .split('/')
        .map(decode_uri_component)
        .collect::<Option<Vec<_>>>()?
        .join("/");
    if workspace_id.is_empty() {
        return None;
    }
    Some((workspace_id, relative_path))
}

/// Browser-facing URI for an issued external-source capability.
pub fn external_resource_uri(resource_id: &str, display_name: &str) -> String {
    format!(
        "{EXTERNAL_URI_SCHEME}://{}/{}",
        encode_uri_component(resource_id),
        encode_uri_component(display_name)
    )
}

/// Inverse of [`external_resource_uri`]: `(resourceId, displayName)`.
pub fn parse_external_resource_uri(uri: &str) -> Option<(String, String)> {
    // `^coc-lsp-external://([^/?#]+)/([^/?#]*)`
    let rest = uri.strip_prefix("coc-lsp-external://")?;
    let id_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    if id_end == 0 || !rest[id_end..].starts_with('/') {
        return None;
    }
    let name_part = &rest[id_end + 1..];
    let name_end = name_part.find(['/', '?', '#']).unwrap_or(name_part.len());
    let resource_id = decode_uri_component(&rest[..id_end])?;
    let display_name = decode_uri_component(&name_part[..name_end])?;
    (!resource_id.is_empty()).then_some((resource_id, display_name))
}

// ---------------------------------------------------------------------------
// Node `path` for one flavour
// ---------------------------------------------------------------------------

/// `path.isAbsolute`.
pub fn is_absolute(flavor: PathFlavor, p: &str) -> bool {
    if flavor.win32 {
        win32_split_root(p).0.ends_with('\\')
    } else {
        p.starts_with('/')
    }
}

/// `path.resolve(...parts)`.
pub fn resolve(flavor: PathFlavor, parts: &[&str]) -> String {
    if flavor.win32 {
        let (first, rest) = parts.split_first().map_or(("", &[][..]), |(f, r)| (*f, r));
        return win32_resolve_in(flavor.cwd, first, rest);
    }
    let mut resolved = String::new();
    let mut absolute = false;
    for part in parts.iter().rev().copied().chain(std::iter::once(flavor.cwd)) {
        if part.is_empty() {
            continue;
        }
        resolved = if resolved.is_empty() { part.to_owned() } else { format!("{part}/{resolved}") };
        if part.starts_with('/') {
            absolute = true;
            break;
        }
    }
    let mut segments: Vec<&str> = Vec::new();
    for segment in resolved.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if matches!(segments.last(), Some(last) if *last != "..") {
                    segments.pop();
                } else if !absolute {
                    segments.push("..");
                }
            }
            name => segments.push(name),
        }
    }
    let body = segments.join("/");
    if absolute {
        format!("/{body}")
    } else if body.is_empty() {
        ".".to_owned()
    } else {
        body
    }
}

/// `path.relative(from, to)`, ported from Node's own algorithm.
pub fn relative(flavor: PathFlavor, from: &str, to: &str) -> String {
    if flavor.win32 {
        win32_relative(flavor, from, to)
    } else {
        posix_relative(flavor, from, to)
    }
}

fn posix_relative(flavor: PathFlavor, from: &str, to: &str) -> String {
    if from == to {
        return String::new();
    }
    let from = resolve(flavor, &[from]);
    let to = resolve(flavor, &[to]);
    if from == to {
        return String::new();
    }
    let (f, t) = (from.as_bytes(), to.as_bytes());
    let from_start = 1;
    let from_end = f.len();
    let from_len = from_end - from_start;
    let to_start = 1;
    let to_len = t.len() - to_start;
    let length = from_len.min(to_len);
    let mut last_common_sep: isize = -1;
    let mut i = 0;
    while i < length {
        let code = f[from_start + i];
        if code != t[to_start + i] {
            break;
        }
        if code == b'/' {
            last_common_sep = i as isize;
        }
        i += 1;
    }
    if i == length {
        if to_len > length {
            if t[to_start + i] == b'/' {
                return to[to_start + i + 1..].to_owned();
            }
            if i == 0 {
                return to[to_start + i..].to_owned();
            }
        } else if from_len > length {
            if f[from_start + i] == b'/' {
                last_common_sep = i as isize;
            } else if i == 0 {
                last_common_sep = 0;
            }
        }
    }
    let mut out = String::new();
    let mut k = (from_start as isize + last_common_sep + 1) as usize;
    while k <= from_end {
        if k == from_end || f[k] == b'/' {
            out.push_str(if out.is_empty() { ".." } else { "/.." });
        }
        k += 1;
    }
    format!("{out}{}", &to[(to_start as isize + last_common_sep) as usize..])
}

fn lower_char(c: char) -> char {
    let mut lower = c.to_lowercase();
    match (lower.next(), lower.next()) {
        (Some(l), None) => l,
        _ => c,
    }
}

fn win32_relative(flavor: PathFlavor, from: &str, to: &str) -> String {
    let from_orig = resolve(flavor, &[from]);
    let to_orig = resolve(flavor, &[to]);
    if from_orig == to_orig {
        return String::new();
    }
    let from_chars: Vec<char> = from_orig.chars().map(lower_char).collect();
    let to_orig_chars: Vec<char> = to_orig.chars().collect();
    let to_chars: Vec<char> = to_orig_chars.iter().copied().map(lower_char).collect();
    if from_chars == to_chars {
        return String::new();
    }
    let slice = |start: usize, end: usize| -> String { to_orig_chars[start..end].iter().collect() };
    let bs = '\\';
    let mut from_start = 0;
    while from_start < from_chars.len() && from_chars[from_start] == bs {
        from_start += 1;
    }
    let mut from_end = from_chars.len();
    while from_end > from_start + 1 && from_chars[from_end - 1] == bs {
        from_end -= 1;
    }
    let from_len = from_end - from_start;
    let mut to_start = 0;
    while to_start < to_chars.len() && to_chars[to_start] == bs {
        to_start += 1;
    }
    let mut to_end = to_chars.len();
    while to_end > to_start + 1 && to_chars[to_end - 1] == bs {
        to_end -= 1;
    }
    let to_len = to_end - to_start;
    let length = from_len.min(to_len);
    let mut last_common_sep: isize = -1;
    let mut i = 0;
    while i < length {
        let code = from_chars[from_start + i];
        if code != to_chars[to_start + i] {
            break;
        }
        if code == bs {
            last_common_sep = i as isize;
        }
        i += 1;
    }
    if i != length {
        if last_common_sep == -1 {
            return to_orig;
        }
    } else {
        if to_len > length {
            if to_chars[to_start + i] == bs {
                return slice(to_start + i + 1, to_orig_chars.len());
            }
            if i == 2 {
                return slice(to_start + i, to_orig_chars.len());
            }
        }
        if from_len > length {
            if from_chars[from_start + i] == bs {
                last_common_sep = i as isize;
            } else if i == 2 {
                last_common_sep = 3;
            }
        }
        if last_common_sep == -1 {
            last_common_sep = 0;
        }
    }
    let mut out = String::new();
    let mut k = (from_start as isize + last_common_sep + 1) as usize;
    while k <= from_end {
        if k == from_end || from_chars[k] == bs {
            out.push_str(if out.is_empty() { ".." } else { "\\.." });
        }
        k += 1;
    }
    let mut to_start = (to_start as isize + last_common_sep) as usize;
    if !out.is_empty() {
        return format!("{out}{}", slice(to_start, to_end));
    }
    if to_orig_chars.get(to_start) == Some(&bs) {
        to_start += 1;
    }
    slice(to_start, to_end)
}

// ---------------------------------------------------------------------------
// Node `url.pathToFileURL` / `url.fileURLToPath`
// ---------------------------------------------------------------------------

/// Node 24's `encodePathChars` plus its `?`/`#` escapes and the characters
/// the URL serializer escapes in a file path.
fn encode_path_chars(path: &str, win32: bool) -> String {
    let mut out = String::with_capacity(path.len());
    for ch in path.chars() {
        match ch {
            '\\' if win32 => out.push('/'),
            c if c.is_ascii() && (c.is_ascii_control() || " \"#%<>?[]^`{|}~\\".contains(c)) => {
                out.push_str(&format!("%{:02X}", c as u8));
            }
            c if c.is_ascii() => out.push(c),
            c => {
                let mut buffer = [0u8; 4];
                for byte in c.encode_utf8(&mut buffer).bytes() {
                    out.push_str(&format!("%{byte:02X}"));
                }
            }
        }
    }
    out
}

/// `url.pathToFileURL(path).href`; `None` where Node throws (a UNC path
/// without a host).
pub fn path_to_file_url(flavor: PathFlavor, path: &str) -> Option<String> {
    let unc = flavor.win32 && path.starts_with("\\\\");
    let mut resolved = if unc { path.to_owned() } else { resolve(flavor, &[path]) };
    let href = if flavor.win32 && resolved.starts_with("\\\\") {
        let prefix = if resolved.starts_with("\\\\?\\UNC\\") { 8 } else { 2 };
        let host_end = resolved[prefix..].find('\\').map(|i| i + prefix)?;
        if host_end == 2 {
            return None;
        }
        format!(
            "file://{}{}",
            &resolved[prefix..host_end],
            encode_path_chars(&resolved[host_end..], true)
        )
    } else {
        let last = path.chars().last();
        if (last == Some('/') || (flavor.win32 && last == Some('\\')))
            && !resolved.ends_with(flavor.sep())
        {
            resolved.push('/');
        }
        format!("file://{}", encode_path_chars(&resolved, flavor.win32))
    };
    url::Url::parse(&href).ok().map(String::from)
}

/// True when `pathname` holds an encoded `/` (or `\` on Windows).
fn has_encoded_separator(pathname: &str, win32: bool) -> bool {
    let bytes = pathname.as_bytes();
    bytes.windows(3).any(|w| {
        w[0] == b'%'
            && ((w[1] == b'2' && (w[2] | 0x20) == b'f')
                || (win32 && w[1] == b'5' && (w[2] | 0x20) == b'c'))
    })
}

/// A file URL's first segment `C|` reads `C:`, as the WHATWG parser
/// normalizes it (the `url` crate keeps the `|`).
fn whatwg_drive_letter(path: &str) -> String {
    let b = path.as_bytes();
    if b.len() >= 3
        && b[0] == b'/'
        && b[1].is_ascii_alphabetic()
        && b[2] == b'|'
        && (b.len() == 3 || b[3] == b'/')
    {
        return format!("/{}:{}", &path[1..2], &path[3..]);
    }
    path.to_owned()
}

/// `url.fileURLToPath(uri)`; `None` where Node throws.
pub fn file_url_to_path(flavor: PathFlavor, uri: &str) -> Option<String> {
    let url = url::Url::parse(uri).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    let hostname = url.host_str().unwrap_or("");
    let pathname = whatwg_drive_letter(url.path());
    let pathname = pathname.as_str();
    if has_encoded_separator(pathname, flavor.win32) {
        return None;
    }
    if !flavor.win32 {
        if !hostname.is_empty() {
            return None;
        }
        return decode_uri_component(pathname);
    }
    let pathname = decode_uri_component(&pathname.replace('/', "\\"))?;
    if !hostname.is_empty() {
        let (host, _) = idna::domain_to_unicode(hostname);
        return Some(format!("\\\\{host}{pathname}"));
    }
    let mut chars = pathname.chars();
    chars.next();
    let letter = chars.next().map(|c| c.to_ascii_lowercase());
    let colon = chars.next();
    if !matches!(letter, Some('a'..='z')) || colon != Some(':') {
        return None;
    }
    Some(pathname[1..].to_owned())
}

// ---------------------------------------------------------------------------
// Workspace mapping
// ---------------------------------------------------------------------------

/// True when `candidate` is the root itself or lives beneath it.
pub fn is_inside_root(flavor: PathFlavor, root: &str, candidate: &str) -> bool {
    let rel = relative(flavor, &resolve(flavor, &[root]), &resolve(flavor, &[candidate]));
    if rel.is_empty() {
        return true;
    }
    if is_absolute(flavor, &rel) {
        return false;
    }
    !rel.split(flavor.sep()).any(|segment| segment == "..")
}

fn starts_with_drive(path: &str) -> bool {
    let b = path.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// Resolve a workspace-relative path against its root, refusing anything
/// that leaves the workspace.
pub fn resolve_workspace_document(
    flavor: PathFlavor,
    workspace_root: &str,
    relative_path: &str,
) -> Result<ResolvedDocument, UriMappingFailure> {
    let normalized = normalize_relative_path(relative_path);
    if normalized.is_empty() {
        return Err(UriMappingFailure::EmptyPath);
    }
    if is_absolute(flavor, relative_path) || starts_with_drive(relative_path) {
        return Err(UriMappingFailure::AbsolutePath);
    }
    let absolute_path = resolve(flavor, &[workspace_root, &normalized]);
    if !is_inside_root(flavor, workspace_root, &absolute_path) {
        return Err(UriMappingFailure::EscapesWorkspace);
    }
    // A resolved absolute path always has a host on Windows; Node would
    // throw otherwise, which the caller sees as an escape.
    let uri =
        path_to_file_url(flavor, &absolute_path).ok_or(UriMappingFailure::EscapesWorkspace)?;
    Ok(ResolvedDocument { relative_path: normalized, absolute_path, uri })
}

/// Host `file://` URI for a browser document URI of this workspace.
pub fn to_server_uri(
    flavor: PathFlavor,
    uri: &str,
    workspace_id: &str,
    workspace_root: &str,
) -> Result<String, UriMappingFailure> {
    let (id, relative_path) =
        parse_browser_document_uri(uri).ok_or(UriMappingFailure::UnsupportedScheme)?;
    if id != workspace_id {
        return Err(UriMappingFailure::ForeignWorkspace);
    }
    resolve_workspace_document(flavor, workspace_root, &relative_path).map(|resolved| resolved.uri)
}

/// Browser URI for a host URI: a `file://` URI inside the workspace becomes
/// a `coc-file://` document; anything else is returned untouched.
pub fn to_browser_uri(
    flavor: PathFlavor,
    uri: &str,
    workspace_id: &str,
    workspace_root: &str,
) -> String {
    if !uri.starts_with("file:") {
        return uri.to_owned();
    }
    let Some(absolute_path) = file_url_to_path(flavor, uri) else {
        return uri.to_owned();
    };
    if !is_inside_root(flavor, workspace_root, &absolute_path) {
        return uri.to_owned();
    }
    let rel = relative(flavor, &resolve(flavor, &[workspace_root]), &absolute_path);
    if rel.is_empty() {
        return uri.to_owned();
    }
    let rel = if flavor.win32 { rel.replace('\\', "/") } else { rel };
    browser_document_uri(workspace_id, &rel)
}

// ---------------------------------------------------------------------------
// Payload walks
// ---------------------------------------------------------------------------

fn is_uri_key(key: &str) -> bool {
    URI_KEYS.contains(&key)
}

/// Every URI-keyed string in an LSP payload, in walk order.
pub fn collect_uris(value: &Json) -> Vec<String> {
    fn walk(input: &Json, inside: bool, found: &mut Vec<String>) {
        match input {
            Json::Str(s) if inside => found.push(s.clone()),
            Json::Arr(items) => items.iter().for_each(|item| walk(item, inside, found)),
            Json::Obj(entries) => {
                entries.iter().for_each(|(key, entry)| walk(entry, is_uri_key(key), found))
            }
            _ => {}
        }
    }
    let mut found = Vec::new();
    walk(value, false, &mut found);
    found
}

/// Copy of an LSP payload with every URI field translated; `Err(uri)` names
/// the first URI `translate` refused, which rejects the whole payload.
pub fn translate_uris(
    value: &Json,
    translate: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<Json, String> {
    fn walk(
        input: &Json,
        inside: bool,
        translate: &mut dyn FnMut(&str) -> Option<String>,
        rejected: &mut Option<String>,
    ) -> Json {
        if rejected.is_some() {
            return input.clone();
        }
        match input {
            Json::Str(s) if inside => match translate(s) {
                Some(mapped) => Json::Str(mapped),
                None => {
                    *rejected = Some(s.clone());
                    input.clone()
                }
            },
            Json::Arr(items) => Json::Arr(
                items.iter().map(|item| walk(item, inside, translate, rejected)).collect(),
            ),
            Json::Obj(entries) => Json::Obj(
                entries
                    .iter()
                    .map(|(key, entry)| {
                        (key.clone(), walk(entry, is_uri_key(key), translate, rejected))
                    })
                    .collect(),
            ),
            other => other.clone(),
        }
    }
    let mut rejected = None;
    let result = walk(value, false, translate, &mut rejected);
    match rejected {
        Some(uri) => Err(uri),
        None => Ok(result),
    }
}

/// Inbound translation (browser → server), which doubles as the
/// per-workspace access check.
pub fn translate_to_server(
    flavor: PathFlavor,
    value: &Json,
    workspace_id: &str,
    workspace_root: &str,
) -> Result<Json, String> {
    translate_uris(value, &mut |uri| to_server_uri(flavor, uri, workspace_id, workspace_root).ok())
}

/// Outbound translation (server → browser). A URI the mapping leaves
/// untouched is replaced from `external` when it names one there.
pub fn translate_to_browser(
    flavor: PathFlavor,
    value: &Json,
    workspace_id: &str,
    workspace_root: &str,
    external: Option<&HashMap<String, String>>,
) -> Json {
    let translated = translate_uris(value, &mut |uri| {
        let mapped = to_browser_uri(flavor, uri, workspace_id, workspace_root);
        if mapped != uri {
            return Some(mapped);
        }
        Some(external.and_then(|map| map.get(uri)).cloned().unwrap_or(mapped))
    });
    translated.unwrap_or_else(|_| value.clone())
}
