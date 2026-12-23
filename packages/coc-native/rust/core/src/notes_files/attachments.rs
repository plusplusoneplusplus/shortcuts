//! Attachments (images and PDFs a note embeds): `.attachments/<uuid>.<ext>`
//! in the default root, `.images/<uuid>.<ext>` in a repo folder root. Notes
//! reference them by that relative path.

use std::path::Path;

use super::comments::write_file;
use super::{is_within, with_host_path, Failure, Refusal, RootRequest};
use crate::notes_fs::{resolve_safe_notes_path, SafePathOptions};
use crate::notes_roots::ResolvedNotesRoot;

const ALLOWED_EXTENSIONS: [&str; 7] = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".pdf"];
const MIB: usize = 1024 * 1024;
const MAX_IMAGE_MIB: usize = 10;
/// PDFs are larger than images.
const MAX_PDF_MIB: usize = 50;

/// A stored attachment: the path a note references it by, and its root.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredAttachment {
    pub path: String,
    pub root_id: String,
}

fn folder(root: &ResolvedNotesRoot) -> &'static str {
    if root.is_default {
        ".attachments"
    } else {
        ".images"
    }
}

fn safe_path(root: &str, requested: &str) -> Result<(String, String), Refusal> {
    let safe = resolve_safe_notes_path(Path::new(root), requested, SafePathOptions::default())?;
    Ok((safe.absolute_path.to_string_lossy().into_owned(), safe.relative_path))
}

/// The extension an attachment is stored under, or why it is refused.
pub fn check_attachment(file_name: &str, size: usize) -> Result<String, Refusal> {
    let raw = with_host_path(|np| np.extname(file_name)).to_lowercase();
    let ext = if raw == ".jpeg" { ".jpg" } else { raw.as_str() };
    if !ALLOWED_EXTENSIONS.contains(&ext) {
        let shown = if raw.is_empty() { file_name } else { &raw };
        let allowed = ALLOWED_EXTENSIONS.join(", ");
        return Err(Refusal::new(
            400,
            format!("File type \"{shown}\" is not allowed. Allowed: {allowed}"),
        ));
    }
    let (label, max) = if ext == ".pdf" { ("PDF", MAX_PDF_MIB) } else { ("Image", MAX_IMAGE_MIB) };
    if size > max * MIB {
        let rounded = (size + MIB / 2) / MIB;
        return Err(Refusal::new(
            400,
            format!("{label} too large ({rounded}MB). Maximum: {max}MB"),
        ));
    }
    Ok(ext.to_owned())
}

/// Store an attachment under a fresh name; only `file_name`'s extension counts.
pub fn save_attachment(
    request: &RootRequest,
    file_name: &str,
    data: &[u8],
) -> Result<StoredAttachment, Failure> {
    let ext = check_attachment(file_name, data.len())?;
    let root = request.resolve()?;
    let folder = folder(&root);
    let dir = if root.is_default {
        with_host_path(|np| np.join(&[&root.absolute_path, folder]))
    } else {
        safe_path(&root.absolute_path, folder)?.0
    };
    let name = format!("{}{ext}", uuid::Uuid::new_v4());
    write_file(&with_host_path(|np| np.join(&[&dir, &name])), data).map_err(Failure::Io)?;
    Ok(StoredAttachment { path: format!("{folder}/{name}"), root_id: root.root_id })
}

/// The file behind an attachment path, which must be in the root's
/// attachment folder. The file itself may be missing.
pub fn attachment_file(request: &RootRequest, requested: &str) -> Result<String, Refusal> {
    let root = request.resolve()?;
    let folder = folder(&root);
    let outside_folder =
        || Refusal::new(403, format!("Access denied: path must be within {folder} directory"));
    let (dir, target) = with_host_path(|np| {
        (np.join(&[&root.absolute_path, folder]), np.resolve(&[&root.absolute_path, requested]))
    });
    if root.is_default {
        if !is_within(&target, &root.absolute_path) {
            return Err(Refusal::new(403, "Access denied: path is outside notes directory"));
        }
        return if is_within(&target, &dir) { Ok(target) } else { Err(outside_folder()) };
    }
    let (_, relative) = safe_path(&root.absolute_path, requested)?;
    let inside = relative
        .strip_prefix(folder)
        .and_then(|rest| rest.strip_prefix('/'))
        .ok_or_else(outside_folder)?;
    Ok(safe_path(&dir, inside)?.0)
}
