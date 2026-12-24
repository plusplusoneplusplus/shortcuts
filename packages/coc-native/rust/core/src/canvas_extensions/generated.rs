//! `generated-packages.ts`'s storage: an owner's generated canvas packages
//! under `<dataDir>/repos/<ws>/canvas-ext/generated/p-<hex>/<id>/`, each a
//! `publication.json` record and immutable `revisions/<uuid>/` trees staged
//! from files the owner may read. Every managed path is checked for escapes
//! and symlinks before use.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path};

use sha2::{Digest, Sha256};

use super::paths::{self, Flavor};
use super::session_workspace::session_workspace_path;
use super::{hex, Failure, Owner};
use crate::canvas::fsx::{self, assert_managed_path, remove_managed_path};
use crate::canvas::ids::is_safe_canvas_file_path;
use crate::canvas::js;
use crate::repo_files::locale_compare;
use crate::transcripts::json::{write_js_string, Json};

pub const GENERATED_SOURCE_BYTES: u64 = 512 * 1024;
pub const GENERATED_ASSET_BYTES: u64 = 8 * 1024 * 1024;
pub const GENERATED_PACKAGE_BYTES: u64 = 32 * 1024 * 1024;
pub const GENERATED_ASSET_COUNT: usize = 20;
const STATUSES: [&str; 3] = ["committed", "failed", "deleting"];

/// `/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`.
pub fn is_generated_id(id: &str) -> bool {
    let b = id.as_bytes();
    let hex = |c: &u8| c.is_ascii_digit() || (b'a'..=b'f').contains(c);
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            14 => *c == b'4',
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => hex(c),
        })
}

fn invalid_id() -> Failure {
    Failure::error("Invalid generated package ID")
}

/// `generatedOwnerRoot`.
pub fn generated_owner_root(
    flavor: Flavor,
    cwd: &str,
    data_dir: &str,
    owner: &Owner,
) -> Result<String, Failure> {
    let state = session_workspace_path(flavor, cwd, data_dir, owner)?;
    let canvas_ext = paths::dirname(flavor, &paths::dirname(flavor, &state));
    Ok(paths::join(flavor, &[&canvas_ext, "generated", &paths::basename(flavor, &state)]))
}

/// `generatedPackageRoot`.
pub fn generated_package_root(
    flavor: Flavor,
    cwd: &str,
    data_dir: &str,
    owner: &Owner,
    id: &str,
) -> Result<String, Failure> {
    if !is_generated_id(id) {
        return Err(invalid_id());
    }
    Ok(paths::join(flavor, &[&generated_owner_root(flavor, cwd, data_dir, owner)?, id]))
}

/// `generatedExtensionKey`.
pub fn generated_extension_key(owner: &Owner, id: &str) -> Result<String, Failure> {
    if !is_generated_id(id) {
        return Err(invalid_id());
    }
    Ok(format!("generated/{}/{}/{id}", owner.workspace_id, hex(owner.process_id.as_bytes())))
}

fn host_root(data_dir: &str, owner: &Owner, id: &str) -> Result<String, Failure> {
    generated_package_root(Flavor::host(), &paths::process_cwd(), data_dir, owner, id)
}

fn join(parts: &[&str]) -> String {
    paths::join(Flavor::host(), parts)
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn s(value: &str) -> Json {
    Json::Str(value.to_owned())
}

/// `{ path, sourcePath }` pairs and the `extension` descriptor of a package.
fn package_extras(
    owner: &Owner,
    id: &str,
    revision_root: &str,
    assets: &[String],
    cwd: Option<Json>,
    content_hash: Option<Json>,
) -> Result<(String, Json, Json), Failure> {
    let source_path = join(&[revision_root, "extension.mjs"]);
    let asset_paths = assets
        .iter()
        .map(|asset| {
            obj(vec![
                ("path", s(asset)),
                ("sourcePath", s(&join(&[revision_root, "assets", asset]))),
            ])
        })
        .collect();
    let mut extension = vec![
        ("generatedId", s(id)),
        ("extensionKey", s(&generated_extension_key(owner, id)?)),
        ("name", s(id)),
        ("ownerWorkspaceId", s(&owner.workspace_id)),
        ("extensionPath", s(&source_path)),
    ];
    if let Some(cwd) = cwd {
        extension.push(("cwd", cwd));
    }
    if let Some(hash) = content_hash {
        extension.push(("contentHash", hash));
    }
    Ok((source_path, Json::Arr(asset_paths), obj(extension)))
}

fn read_text(path: &str) -> Result<Option<String>, Failure> {
    if fs::metadata(path).is_ok_and(|m| m.is_dir()) {
        return Err(Failure::io(&io::Error::from(ErrorKind::IsADirectory), "read", path, None));
    }
    match fs::read(path) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Failure::io(&e, "open", path, None)),
    }
}

/// A `publication.json` that `JSON.parse` rejects: the caller re-parses
/// `text` to throw V8's own `SyntaxError`.
pub const JSON_SYNTAX_CODE: &str = "JSON_SYNTAX";

/// `readGeneratedPackage`: the stored publication (its own keys and order)
/// plus `sourcePath`, `assetPaths` and `extension`, or `None` when the
/// package has no publication.
pub fn read_generated_package(
    data_dir: &str,
    owner: &Owner,
    id: &str,
) -> Result<Option<Json>, Failure> {
    let root = host_root(data_dir, owner, id)?;
    assert_managed_path(data_dir, &root)?;
    let file = join(&[&root, "publication.json"]);
    assert_managed_path(data_dir, &file)?;
    let Some(text) = read_text(&file)? else { return Ok(None) };
    let Some(mut publication) = js::parse(&text) else {
        return Err(Failure {
            class: "SyntaxError",
            code: Some(JSON_SYNTAX_CODE.into()),
            message: text,
        });
    };
    if publication == Json::Null {
        return Err(Failure::class("TypeError", "Cannot read properties of null (reading 'id')"));
    }
    let field = |key: &str| publication.get(key).cloned();
    let revision =
        field("revision").map(|r| js::to_js_string(&r)).unwrap_or_else(|| "undefined".into());
    let assets: Option<Vec<String>> = match field("assets") {
        Some(Json::Arr(items)) => items
            .iter()
            .map(|item| item.as_str().filter(|a| is_safe_canvas_file_path(a)).map(str::to_owned))
            .collect(),
        _ => None,
    };
    let cwd_ok =
        matches!(field("cwd"), Some(Json::Str(ref c)) if paths::is_absolute(Flavor::host(), c));
    let status = field("status");
    let status_ok = matches!(status, Some(Json::Str(ref st)) if STATUSES.contains(&st.as_str()));
    let (Some(assets), true, true, true, true) =
        (assets, field("id") == Some(s(id)), is_generated_id(&revision), cwd_ok, status_ok)
    else {
        return Err(Failure::error("Invalid generated publication"));
    };
    let revision_root = join(&[&root, "revisions", &revision]);
    let (source_path, asset_paths, extension) =
        package_extras(owner, id, &revision_root, &assets, field("cwd"), field("contentHash"))?;
    assert_managed_path(data_dir, &source_path)?;
    if status != Some(s("deleting")) {
        let meta =
            fs::metadata(&source_path).map_err(|e| Failure::io(&e, "stat", &source_path, None))?;
        if !meta.is_file() {
            return Err(Failure::error("Generated source is missing"));
        }
    }
    for asset in asset_paths.as_array().unwrap_or_default() {
        if let Some(path) = asset.get("sourcePath").and_then(Json::as_str) {
            assert_managed_path(data_dir, path)?;
        }
    }
    js::set(&mut publication, "sourcePath", s(&source_path));
    js::set(&mut publication, "assetPaths", asset_paths);
    js::set(&mut publication, "extension", extension);
    Ok(Some(publication))
}

/// `listGeneratedPackages`: every package of the owner with a publication.
pub fn list_generated_packages(data_dir: &str, owner: &Owner) -> Result<Vec<Json>, Failure> {
    let root = generated_owner_root(Flavor::host(), &paths::process_cwd(), data_dir, owner)?;
    assert_managed_path(data_dir, &root)?;
    let names = match fsx::read_dir(&root) {
        Ok(names) => names,
        Err(failure) if failure.code.as_deref() == Some("ENOENT") => Vec::new(),
        Err(failure) => return Err(failure),
    };
    let mut packages = Vec::new();
    for id in names.iter().filter(|id| is_generated_id(id)) {
        if let Some(package) = read_generated_package(data_dir, owner, id)? {
            packages.push(package);
        }
    }
    Ok(packages)
}

/// `writeGeneratedPublication`: the record's six fields through a temp file.
pub fn write_generated_publication(
    data_dir: &str,
    owner: &Owner,
    publication: &Json,
) -> Result<(), Failure> {
    let id = publication.get("id").map(js::to_js_string).unwrap_or_else(|| "undefined".into());
    let root = host_root(data_dir, owner, &id)?;
    assert_managed_path(data_dir, &root)?;
    fsx::mkdir_p(&root)?;
    let record = Json::Obj(
        ["id", "revision", "contentHash", "cwd", "assets", "status"]
            .iter()
            .filter_map(|key| publication.get(key).map(|v| ((*key).to_owned(), v.clone())))
            .collect(),
    );
    fsx::write_file_atomic(&join(&[&root, "publication.json"]), record.stringify().as_bytes())
}

/// Node's JavaScript `realpathSync`: canonical path, or the `lstat` error of
/// the first component that is missing.
pub fn realpath(path: &str) -> Result<String, Failure> {
    match fs::canonicalize(path) {
        Ok(real) => {
            let text = real.to_string_lossy().into_owned();
            Ok(text.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(text))
        }
        Err(error) => {
            let mut prefix = std::path::PathBuf::new();
            for component in Path::new(path).components() {
                prefix.push(component);
                if matches!(component, Component::RootDir | Component::Prefix(_)) {
                    continue;
                }
                if let Err(e) = fs::symlink_metadata(&prefix) {
                    return Err(Failure::io(&e, "lstat", &prefix.to_string_lossy(), None));
                }
            }
            Err(Failure::io(&error, "lstat", path, None))
        }
    }
}

fn within(target: &str, base: &str) -> bool {
    coc_base::workspace::Host::current().is_within_directory(target, base)
}

/// `readSource(source, roots, limit)`: the file's bytes when its lexical
/// and resolved paths both lie inside one read root and it holds at most
/// `limit` bytes. `None` stands for a source that is not a string.
pub fn read_source(source: Option<&str>, roots: &[String], limit: u64) -> Result<Vec<u8>, Failure> {
    let Some(source) = source.filter(|s| paths::is_absolute(Flavor::host(), s)) else {
        return Err(Failure::error("sourcePath must be absolute"));
    };
    let real = realpath(source)?;
    let mut allowed = false;
    for root in roots {
        if within(source, root) && within(&real, &realpath(root)?) {
            allowed = true;
            break;
        }
    }
    if !allowed {
        return Err(Failure::error("Source is outside authorized read roots"));
    }
    let too_big = || Failure::error(format!("Source exceeds {limit} bytes or is not a file"));
    if fs::metadata(&real).is_ok_and(|m| !m.is_file()) {
        return Err(too_big());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file: File = options.open(&real).map_err(|e| Failure::io(&e, "open", &real, None))?;
    let meta = file.metadata().map_err(|e| Failure::io(&e, "fstat", &real, None))?;
    if !meta.is_file() || meta.len() > limit {
        return Err(too_big());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| Failure::io(&e, "read", &real, None))?;
    if bytes.len() as u64 > limit {
        return Err(Failure::error(format!("Source exceeds {limit} bytes")));
    }
    Ok(bytes)
}

fn is_reserved_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "extension.mjs" | "publication.json" | "package.json" | "node_modules" | "revisions"
    ) {
        return true;
    }
    if lower.starts_with(".tmp") && !segment.contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        return true;
    }
    if segment.contains(['<', '>', ':', '"', '|', '?', '*']) || segment.ends_with(['.', ' ']) {
        return true;
    }
    let device = |name: &str| {
        let rest = lower.strip_prefix(name);
        rest.is_some_and(|r| r.is_empty() || r.starts_with('.'))
    };
    ["con", "prn", "aux", "nul"].iter().any(|name| device(name))
        || ["com", "lpt"].iter().any(|prefix| {
            lower.strip_prefix(prefix).is_some_and(|r| {
                let mut chars = r.chars();
                matches!(chars.next(), Some('1'..='9')) && {
                    let rest = chars.as_str();
                    rest.is_empty() || rest.starts_with('.')
                }
            })
        })
}

/// An asset destination `stageGeneratedPackage` accepts (not yet checked
/// for duplicates).
pub fn is_valid_asset_destination(asset: &Json) -> Option<(String, Option<String>)> {
    let Json::Obj(entries) = asset else { return None };
    if entries.iter().any(|(key, _)| key != "path" && key != "sourcePath") {
        return None;
    }
    let path = asset.get("path")?.as_str()?;
    if !is_safe_canvas_file_path(path)
        || path.contains('\\')
        || path.split('/').any(is_reserved_segment)
    {
        return None;
    }
    Some((path.to_owned(), asset.get("sourcePath").and_then(Json::as_str).map(str::to_owned)))
}

/// The read context `generatedSourceContext` resolved in coc.
pub struct SourceContext {
    pub cwd: String,
    pub roots: Vec<String>,
}

fn invalid_asset() -> Failure {
    Failure::error("Invalid, reserved or duplicate asset destination")
}

/// `stageGeneratedPackage`: copy the source and assets into a new revision
/// of package `id` and describe it (status `committed`, not yet written).
/// `args` is `{ sourcePath, assets? }` as the tool received it.
pub fn stage_generated_package(
    data_dir: &str,
    owner: &Owner,
    context: &SourceContext,
    args: &Json,
    id: &str,
    revision: &str,
) -> Result<Json, Failure> {
    let assets: &[Json] = match args.get("assets") {
        None | Some(Json::Null) => &[],
        Some(Json::Arr(items)) if items.len() <= GENERATED_ASSET_COUNT => items,
        Some(_) => return Err(Failure::error("At most 20 assets are allowed")),
    };
    let source = read_source(
        args.get("sourcePath").and_then(Json::as_str),
        &context.roots,
        GENERATED_SOURCE_BYTES,
    )?;
    let mut total = source.len() as u64;
    let mut files: Vec<(String, Vec<u8>)> = vec![("extension.mjs".into(), source)];
    let mut seen: Vec<String> = Vec::new();
    let mut destinations = Vec::new();
    for asset in assets {
        let (path, source_path) = is_valid_asset_destination(asset).ok_or_else(invalid_asset)?;
        let key = path.to_lowercase();
        if seen.contains(&key) {
            return Err(invalid_asset());
        }
        seen.push(key);
        let bytes = read_source(source_path.as_deref(), &context.roots, GENERATED_ASSET_BYTES)?;
        total += bytes.len() as u64;
        if total > GENERATED_PACKAGE_BYTES {
            return Err(Failure::error("Generated package exceeds 32 MiB"));
        }
        files.push((format!("assets/{path}"), bytes));
        destinations.push(path);
    }
    let root = join(&[&host_root(data_dir, owner, id)?, "revisions", revision]);
    assert_managed_path(data_dir, &root)?;
    files.sort_by(|a, b| locale_compare(&a.0, &b.0));
    let mut hash = Sha256::new();
    let written = (|| {
        for (name, bytes) in &files {
            let mut header = String::from("[");
            write_js_string(&mut header, name);
            header.push_str(&format!(",{}]", bytes.len()));
            hash.update(header.as_bytes());
            hash.update(bytes);
            let destination = join(&[&root, name]);
            fsx::mkdir_p(&paths::dirname(Flavor::host(), &destination))?;
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&destination)
                .map_err(|e| Failure::io(&e, "open", &destination, None))?;
            file.write_all(bytes).map_err(|e| Failure::io(&e, "write", &destination, None))?;
        }
        Ok(())
    })();
    if let Err(error) = written {
        remove_managed_path(data_dir, &root)?;
        return Err(error);
    }
    let content_hash = hex(&hash.finalize());
    let (source_path, asset_paths, extension) = package_extras(
        owner,
        id,
        &root,
        &destinations,
        Some(s(&context.cwd)),
        Some(s(&content_hash)),
    )?;
    Ok(obj(vec![
        ("id", s(id)),
        ("revision", s(revision)),
        ("contentHash", s(&content_hash)),
        ("cwd", s(&context.cwd)),
        ("assets", Json::Arr(destinations.iter().map(|d| s(d)).collect())),
        ("status", s("committed")),
        ("sourcePath", s(&source_path)),
        ("assetPaths", asset_paths),
        ("extension", extension),
    ]))
}
