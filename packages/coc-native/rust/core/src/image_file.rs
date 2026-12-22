//! Image files handed to agent providers: which paths count as images, the
//! data URL of a `view` tool result, and whether a file can go to Claude as a
//! base64 image block.
//!
//! Replaces `packages/coc/src/agents/image-converter.ts`. Detection is
//! content first for Claude: the magic bytes decide the media type and a
//! supported extension is only the fallback, so an image whose temp file lost
//! its extension still goes through. Every limit is 10 MB.

use std::fs;
use std::io::Read;
use std::path::Path;

use base64::Engine;

/// Largest image file converted or forwarded (10 MB), shared by every provider.
pub const MAX_IMAGE_FILE_SIZE: u64 = 10 * 1024 * 1024;

/// Leading bytes read to sniff an oversized file's format.
const IMAGE_SNIFF_BYTES: usize = 16;

/// The media types Claude's base64 image source accepts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaudeMediaType {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl ClaudeMediaType {
    pub fn as_str(self) -> &'static str {
        match self {
            ClaudeMediaType::Png => "image/png",
            ClaudeMediaType::Jpeg => "image/jpeg",
            ClaudeMediaType::Gif => "image/gif",
            ClaudeMediaType::Webp => "image/webp",
        }
    }

    fn from_extension(extension: &str) -> Option<ClaudeMediaType> {
        match extension {
            "png" => Some(ClaudeMediaType::Png),
            "jpg" | "jpeg" => Some(ClaudeMediaType::Jpeg),
            "gif" => Some(ClaudeMediaType::Gif),
            "webp" => Some(ClaudeMediaType::Webp),
            _ => None,
        }
    }
}

/// `path.extname(p).replace(/^\./, '').toLowerCase()`.
pub fn image_extension(file_path: &str) -> String {
    node_extname(file_path).trim_start_matches('.').to_lowercase()
}

/// Node's `path.extname` on this platform: the last `.` of the last segment
/// onward, but nothing for a leading dot (`.png`) or for `..`.
pub(crate) fn node_extname(file_path: &str) -> &str {
    let is_sep = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    let trimmed = file_path.trim_end_matches(is_sep);
    let base = match trimmed.rfind(is_sep) {
        Some(index) => &trimmed[index + 1..],
        None => trimmed,
    };
    let base = if cfg!(windows)
        && base.len() >= 2
        && base.as_bytes()[1] == b':'
        && trimmed.len() == base.len()
    {
        &base[2..]
    } else {
        base
    };
    if base == ".." {
        return "";
    }
    match base.rfind('.') {
        Some(0) | None => "",
        Some(dot) => &base[dot..],
    }
}

fn data_url_mime(extension: &str) -> Option<&'static str> {
    match extension {
        "svg" => Some("image/svg+xml"),
        other => ClaudeMediaType::from_extension(other).map(ClaudeMediaType::as_str),
    }
}

/// An image by its extension (PNG, JPEG, GIF, WebP or SVG).
pub fn is_image_file_path(file_path: &str) -> bool {
    data_url_mime(&image_extension(file_path)).is_some()
}

/// A raster image Codex and Claude can take, by its extension (no SVG).
pub fn is_supported_codex_image_path(file_path: &str) -> bool {
    ClaudeMediaType::from_extension(&image_extension(file_path)).is_some()
}

/// `data:<mime>;base64,...` for a regular image file (by extension) of at most
/// 10 MB; `None` for anything else or any error.
pub fn image_file_data_url(file_path: &str) -> Option<String> {
    let mime = data_url_mime(&image_extension(file_path))?;
    let meta = fs::metadata(file_path).ok()?;
    if !meta.is_file() || meta.len() > MAX_IMAGE_FILE_SIZE {
        return None;
    }
    let data = fs::read(file_path).ok()?;
    Some(format!("data:{mime};base64,{}", to_base64(&data)))
}

/// Standard base64 with padding, as `Buffer#toString('base64')`.
pub fn to_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// The Claude media type of an image by its magic number, if it is one.
pub fn sniff_claude_media_type(bytes: &[u8]) -> Option<ClaudeMediaType> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        Some(ClaudeMediaType::Png)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(ClaudeMediaType::Jpeg)
    } else if bytes.len() >= 6
        && bytes.starts_with(b"GIF8")
        && matches!(bytes[4], b'7' | b'9')
        && bytes[5] == b'a'
    {
        Some(ClaudeMediaType::Gif)
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        Some(ClaudeMediaType::Webp)
    } else {
        None
    }
}

/// A recognizable image format Claude does not accept (`bmp`, `tiff`, `ico`,
/// `avif`, `heic`, `heif`), for diagnostics only.
pub fn sniff_unsupported_image_format(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"BM") {
        return Some("bmp");
    }
    if bytes.starts_with(b"II*\0") || bytes.starts_with(b"MM\0*") {
        return Some("tiff");
    }
    if bytes.starts_with(&[0, 0, 1, 0]) {
        return Some("ico");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        // `toString('latin1').toLowerCase()`: only ASCII letters matter for the brands below.
        let brand: String =
            bytes[8..12].iter().map(|&b| (b as char).to_ascii_lowercase()).collect();
        if brand.starts_with("avif") || brand.starts_with("avis") {
            return Some("avif");
        }
        if ["hei", "hev", "mif1", "msf1"].iter().any(|p| brand.starts_with(p)) {
            return Some("heic");
        }
        return Some("heif");
    }
    None
}

/// Why a candidate Claude image was not forwarded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaudeImageSkipReason {
    TooLarge,
    NotARegularFile,
    ReadError,
    UnsupportedFormat,
}

impl ClaudeImageSkipReason {
    pub fn as_str(self) -> &'static str {
        match self {
            ClaudeImageSkipReason::TooLarge => "too-large",
            ClaudeImageSkipReason::NotARegularFile => "not-a-regular-file",
            ClaudeImageSkipReason::ReadError => "read-error",
            ClaudeImageSkipReason::UnsupportedFormat => "unsupported-format",
        }
    }
}

/// A skipped image: safe metadata only, never its bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaudeImageSkip {
    pub reason: ClaudeImageSkipReason,
    pub byte_size: Option<u64>,
    pub extension: String,
    pub media_type: Option<ClaudeMediaType>,
    pub detected_format: Option<&'static str>,
}

/// One file judged for a Claude image block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClaudeImageEvaluation {
    Image { media_type: ClaudeMediaType, data: Vec<u8>, extension: String },
    Skip(ClaudeImageSkip),
}

/// Whether `file_path` can go to Claude as a base64 image block. `None` is the
/// silent case: not an image at all (or an unreadable file whose name doesn't
/// claim to be one). Oversized, non-regular, unreadable and unsupported images
/// are skips with safe metadata.
pub fn evaluate_claude_image_file(file_path: &str) -> Option<ClaudeImageEvaluation> {
    let extension = image_extension(file_path);
    let by_extension = ClaudeMediaType::from_extension(&extension);
    let skip = |reason, byte_size, media_type, detected_format| {
        Some(ClaudeImageEvaluation::Skip(ClaudeImageSkip {
            reason,
            byte_size,
            extension: extension.clone(),
            media_type,
            detected_format,
        }))
    };
    let named_skip = |reason| by_extension.and_then(|m| skip(reason, None, Some(m), None));

    let Ok(meta) = fs::metadata(file_path) else {
        return named_skip(ClaudeImageSkipReason::ReadError);
    };
    if !meta.is_file() {
        return named_skip(ClaudeImageSkipReason::NotARegularFile);
    }
    if meta.len() > MAX_IMAGE_FILE_SIZE {
        // Sniff a header so an oversized image with a wrong extension is still reported.
        let header = read_header(file_path);
        let media_type = header.as_deref().and_then(sniff_claude_media_type).or(by_extension);
        let detected = header.as_deref().and_then(sniff_unsupported_image_format);
        if media_type.is_none() && detected.is_none() {
            return None;
        }
        return skip(ClaudeImageSkipReason::TooLarge, Some(meta.len()), media_type, detected);
    }
    let Ok(data) = fs::read(file_path) else {
        return named_skip(ClaudeImageSkipReason::ReadError);
    };
    // The file may have grown between the stat and the read.
    if data.len() as u64 > MAX_IMAGE_FILE_SIZE {
        let media_type = sniff_claude_media_type(&data).or(by_extension);
        return skip(ClaudeImageSkipReason::TooLarge, Some(data.len() as u64), media_type, None);
    }
    if let Some(media_type) = sniff_claude_media_type(&data).or(by_extension) {
        return Some(ClaudeImageEvaluation::Image { media_type, data, extension });
    }
    sniff_unsupported_image_format(&data)
        .and_then(|format| skip(ClaudeImageSkipReason::UnsupportedFormat, None, None, Some(format)))
}

/// Up to the first 16 bytes of a file; `None` on any error.
fn read_header(file_path: &str) -> Option<Vec<u8>> {
    let mut header = Vec::with_capacity(IMAGE_SNIFF_BYTES);
    fs::File::open(Path::new(file_path))
        .ok()?
        .take(IMAGE_SNIFF_BYTES as u64)
        .read_to_end(&mut header)
        .ok()?;
    Some(header)
}

#[cfg(test)]
mod tests;
