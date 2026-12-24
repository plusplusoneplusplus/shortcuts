//! The files and images sent with a chat message: checked, decoded from their
//! base64 data URLs into a temp folder, and described for the prompt. Images
//! reach the provider as files; text is quoted or named by path; anything
//! else is named by path.

use std::fs;
use std::path::Path;

use base64::Engine;

use crate::canvas::fsx::{mkdir_p, Failure};
use crate::comments::page::node_base64_decode;
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::file_category::file_category;
use crate::forge_skills::node_path;
use crate::forge_utils::js_trim;

/// Largest decoded file or image. It is checked against the decoded bytes: the
/// size the client reports only refuses early.
pub const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
/// Most files, and most images, one message carries.
pub const MAX_ATTACHMENTS: usize = 10;
/// Longer text (in UTF-16 units) is named by path instead of quoted.
pub const TEXT_EXTERNALIZE_THRESHOLD: usize = 200;
/// Quoted text is cut here when it has no path.
const MAX_QUOTED_TEXT: usize = 50_000;

/// A file as the client sent it. A field of the wrong type is `None`.
#[derive(Clone, Debug, Default)]
pub struct Upload {
    pub name: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<f64>,
    pub data_url: Option<String>,
}

/// An accepted file, still as its data URL.
#[derive(Clone, Debug, PartialEq)]
pub struct Payload {
    pub name: String,
    pub mime_type: String,
    pub size: f64,
    pub data_url: String,
    pub category: &'static str,
    /// Its place in the request.
    pub index: usize,
}

/// A file for the provider.
#[derive(Clone, Debug, PartialEq)]
pub struct SavedFile {
    pub path: String,
    pub display_name: String,
}

/// A saved text file.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TextFile {
    pub name: String,
    pub content: String,
    pub file_path: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<f64>,
}

/// A saved file that is neither text nor an image.
#[derive(Clone, Debug, PartialEq)]
pub struct BinaryFile {
    pub name: String,
    pub file_path: String,
    pub mime_type: String,
    pub size: f64,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Saved {
    pub files: Vec<SavedFile>,
    pub texts: Vec<TextFile>,
    pub binaries: Vec<BinaryFile>,
}

/// Everything a message's files and images come to.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MessageFiles {
    pub files: Vec<SavedFile>,
    /// The prompt's description of the files; empty without any.
    pub context: String,
    /// Saved non-image files in the order of the prompt's attachment blocks.
    pub file_paths: Vec<String>,
    /// Images the chat history keeps, by their place in the attachments, or in
    /// the message's `images` when `from_images`.
    pub image_indexes: Vec<usize>,
    pub from_images: bool,
    /// The accepted files; `None` when the message has none.
    pub accepted: Option<Vec<Payload>>,
}

fn decode(payload: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .unwrap_or_else(|_| node_base64_decode(&payload.encode_utf16().collect::<Vec<_>>()))
}

/// The MIME type and payload of `data:<type>;base64,<payload>`.
fn split_data_url(data_url: &str) -> Option<(&str, &str)> {
    let (mime_type, rest) = data_url.strip_prefix("data:")?.split_once(';')?;
    let payload = rest.strip_prefix("base64,")?;
    (!mime_type.is_empty() && !payload.is_empty()).then_some((mime_type, payload))
}

/// Any base64 data URL's MIME type and bytes.
pub fn parse_data_url(data_url: &str) -> Option<(String, Vec<u8>)> {
    split_data_url(data_url).map(|(mime_type, payload)| (mime_type.to_owned(), decode(payload)))
}

/// An image data URL's MIME type, file extension and bytes.
pub fn parse_image_data_url(data_url: &str) -> Option<(String, String, Vec<u8>)> {
    let (mime_type, payload) = split_data_url(data_url)?;
    let kind = mime_type.strip_prefix("image/")?;
    if kind.is_empty() || !kind.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return None;
    }
    let extension = if kind == "jpeg" { "jpg" } else { kind };
    Some((mime_type.to_owned(), extension.to_owned(), decode(payload)))
}

/// Whether the history shows it as an image: `/^data:image\/[\w+]+;base64,.+/`.
pub fn is_image_data_url(data_url: &str) -> bool {
    split_data_url(data_url).is_some_and(|(mime_type, payload)| {
        mime_type.strip_prefix("image/").is_some_and(|kind| {
            !kind.is_empty()
                && kind.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'+')
        }) && !payload.starts_with(['\n', '\r', '\u{2028}', '\u{2029}'])
    })
}

/// The usable files among the first [`MAX_ATTACHMENTS`] sent.
pub fn accept(uploads: Vec<Upload>) -> Vec<Payload> {
    let accepted = uploads.into_iter().take(MAX_ATTACHMENTS).enumerate();
    accepted
        .filter_map(|(index, upload)| {
            let (name, data_url) = (upload.name?, upload.data_url?);
            let size = upload.size.filter(|size| *size <= MAX_ATTACHMENT_BYTES as f64)?;
            let mime_type = upload.mime_type.unwrap_or_else(|| "application/octet-stream".into());
            let category = file_category(&mime_type, &name);
            Some(Payload { name, mime_type, size, data_url, category, index })
        })
        .collect()
}

/// A file name that stays inside its folder. Windows drops trailing dots and
/// spaces when it creates a file, so there they are left out: the recorded
/// name must be the one on disk.
fn safe_name(name: &str, windows: bool) -> String {
    let flat = name.replace(['/', '\\'], "_").replace("..", "_");
    let mut name = utf16_prefix(&flat.replace(['<', '>', ':', '"', '|', '?', '*'], "_"), 200);
    if windows {
        name.truncate(name.trim_end_matches(['.', ' ']).len());
    }
    name
}

/// `name` with the extension of the image it holds. Claude and Codex find
/// images by extension, so a wrong or missing one would drop the image.
fn with_image_extension(name: &str, extension: &str) -> String {
    let extension = extension.to_lowercase();
    let (stem, current) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], name[dot + 1..].to_lowercase()),
        _ => (name, String::new()),
    };
    let jpeg = |ext: &str| matches!(ext, "jpg" | "jpeg");
    if current == extension || (jpeg(&current) && jpeg(&extension)) {
        name.to_owned()
    } else {
        format!("{stem}.{extension}")
    }
}

fn write(path: &str, bytes: &[u8]) -> Result<(), Failure> {
    fs::write(path, bytes).map_err(|error| Failure::io(&error, "open", path, None))
}

/// Write each file into `dir`. One that doesn't decode, or decodes to too many
/// bytes, is left out.
pub fn save(payloads: &[Payload], dir: &str) -> Result<Saved, Failure> {
    mkdir_p(dir)?;
    let mut saved = Saved::default();
    let mut names = std::collections::HashSet::new();
    for (index, payload) in payloads.iter().enumerate() {
        let image = (payload.category == "image")
            .then(|| parse_image_data_url(&payload.data_url))
            .flatten()
            .map(|(_, extension, bytes)| (Some(extension), bytes));
        let Some((extension, bytes)) =
            image.or_else(|| parse_data_url(&payload.data_url).map(|(_, bytes)| (None, bytes)))
        else {
            continue;
        };
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            continue;
        }
        let mut name = safe_name(&payload.name, cfg!(windows));
        if js_trim(&name).is_empty() {
            name = format!("{}-{index}", if extension.is_some() { "image" } else { "file" });
        }
        if let Some(extension) = &extension {
            name = with_image_extension(&name, extension);
        }
        let original = name.clone();
        let mut suffix = index;
        while !names.insert(name.to_lowercase()) {
            name = format!("{suffix}-{original}");
            suffix += 1;
        }
        let path = node_path::join(&[dir, &name]);
        write(&path, &bytes)?;
        let size = bytes.len() as f64;
        if extension.is_none() && payload.category == "text" {
            saved.texts.push(TextFile {
                name: payload.name.clone(),
                content: String::from_utf8_lossy(&bytes).into_owned(),
                file_path: Some(path.clone()),
                mime_type: Some(payload.mime_type.clone()),
                size: Some(size),
            });
        } else if extension.is_none() {
            saved.binaries.push(BinaryFile {
                name: payload.name.clone(),
                file_path: path.clone(),
                mime_type: payload.mime_type.clone(),
                size,
            });
        }
        let blank = js_trim(&payload.name).is_empty();
        let display_name = if blank { node_path::basename(&path) } else { payload.name.clone() };
        saved.files.push(SavedFile { path, display_name });
    }
    Ok(saved)
}

fn open_tag(name: &str, path: Option<&str>, mime_type: Option<&str>, size: Option<f64>) -> String {
    let attribute = |key: &str, value: Option<&str>| {
        value.filter(|value| !value.is_empty() || key == "name").map_or_else(String::new, |value| {
            let escaped = value
                .replace('&', "&amp;")
                .replace('"', "&quot;")
                .replace('<', "&lt;")
                .replace('>', "&gt;");
            format!(" {key}=\"{escaped}\"")
        })
    };
    format!(
        "<attached_file{}{}{}{}>",
        attribute("name", Some(name)),
        attribute("path", path),
        attribute("type", mime_type),
        size.map_or_else(String::new, |size| format!(" size=\"{size}\"")),
    )
}

/// One `<attached_file>` block per file for the prompt. The stored user turn
/// keeps them, so a read lists every file the message carried.
pub fn describe(texts: &[TextFile], binaries: &[BinaryFile]) -> String {
    let mut blocks = Vec::new();
    for file in texts {
        let (mime_type, length) = (file.mime_type.as_deref(), utf16_len(&file.content));
        let path = file.file_path.as_deref().filter(|path| !path.is_empty());
        blocks.push(if length > TEXT_EXTERNALIZE_THRESHOLD && path.is_some() {
            format!(
                "{}\nThis file contains approximately {length} characters.\n\
                 Read it at the path above to examine its contents.\n</attached_file>",
                open_tag(&file.name, path, mime_type, file.size)
            )
        } else {
            let tag = open_tag(&file.name, None, mime_type, file.size);
            let content = if length > MAX_QUOTED_TEXT {
                format!("{}\n... (truncated)", utf16_prefix(&file.content, MAX_QUOTED_TEXT))
            } else {
                file.content.clone()
            };
            format!("{tag}\n{content}\n</attached_file>")
        });
    }
    for file in binaries {
        blocks.push(format!(
            "{}\nA {} file of {} bytes. Read it at the path above if you need its contents.\n\
             </attached_file>",
            open_tag(&file.name, Some(&file.file_path), Some(&file.mime_type), Some(file.size)),
            file.mime_type,
            file.size
        ));
    }
    if blocks.is_empty() {
        String::new()
    } else {
        format!("\n\n{}", blocks.join("\n\n"))
    }
}

/// Decode images into a new `coc-images-*` folder under `tmp_dir`, which the
/// caller removes. An image that is invalid or too large is left out.
pub fn save_images<'a>(
    images: impl IntoIterator<Item = &'a str>,
    tmp_dir: &str,
) -> Result<(String, Vec<SavedFile>), Failure> {
    let dir = tempfile::Builder::new()
        .prefix("coc-images-")
        .tempdir_in(tmp_dir)
        .map_err(|error| Failure::io(&error, "mkdtemp", tmp_dir, None))?
        .keep()
        .to_string_lossy()
        .into_owned();
    let mut files = Vec::new();
    for (index, image) in images.into_iter().enumerate() {
        let Some((_, extension, bytes)) = parse_image_data_url(image) else { continue };
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            continue;
        }
        let name = format!("image-{index}.{extension}");
        let path = node_path::join(&[&dir, &name]);
        write(&path, &bytes)?;
        files.push(SavedFile { path, display_name: name });
    }
    Ok((dir, files))
}

/// Save a message's `attachments` into `dir`; `images` (data URLs, the older
/// field) count only for what the attachments leave open.
pub fn process_message(
    attachments: Option<Vec<Upload>>,
    images: &[Option<String>],
    dir: &str,
    tmp_dir: &str,
) -> Result<MessageFiles, Failure> {
    let mut message = MessageFiles::default();
    let accepted = accept(attachments.unwrap_or_default());
    if !accepted.is_empty() {
        let saved = save(&accepted, dir)?;
        message.context = describe(&saved.texts, &saved.binaries);
        message.file_paths = saved
            .texts
            .iter()
            .filter_map(|file| file.file_path.clone())
            .chain(saved.binaries.iter().map(|file| file.file_path.clone()))
            .collect();
        message.files = saved.files;
        message.image_indexes =
            accepted.iter().filter(|p| is_image_data_url(&p.data_url)).map(|p| p.index).collect();
        message.accepted = Some(accepted);
    }
    if message.image_indexes.is_empty() {
        let shown = images
            .iter()
            .enumerate()
            .filter(|(_, image)| image.as_deref().is_some_and(is_image_data_url));
        message.image_indexes = shown.map(|(index, _)| index).take(MAX_ATTACHMENTS).collect();
        message.from_images = true;
        let texts: Vec<&str> =
            images.iter().filter_map(Option::as_deref).take(MAX_ATTACHMENTS).collect();
        if message.files.is_empty() && !texts.is_empty() {
            message.files = save_images(texts, tmp_dir)?.1;
        }
    }
    Ok(message)
}

/// Remove a temp folder or file. Best effort.
pub fn remove_temp(path: &str) {
    let path = Path::new(path);
    if fs::symlink_metadata(path).is_ok_and(|stat| stat.is_dir()) {
        let _ = fs::remove_dir_all(path);
    } else {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::safe_name;

    #[test]
    fn windows_names_match_the_file_on_disk() {
        for (name, unix, windows) in [
            ("...", "_.", "_"),
            ("notes. .", "notes. .", "notes"),
            (". .", ". .", ""),
            ("a.txt", "a.txt", "a.txt"),
        ] {
            assert_eq!(safe_name(name, false), unix);
            assert_eq!(safe_name(name, true), windows);
        }
    }
}
