//! N-API bindings for image files handed to agent providers
//! (`core::image_file`). Synchronous: the providers judge attachments while
//! building a turn, and files are at most 10 MB.

use coc_native_core::image_file::{self as core, ClaudeImageEvaluation};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// An image by its extension (PNG, JPEG, GIF, WebP or SVG).
#[napi]
pub fn is_image_file_path(file_path: String) -> bool {
    core::is_image_file_path(&file_path)
}

/// A raster image Codex and Claude can take, by its extension (no SVG).
#[napi]
pub fn is_supported_codex_image_path(file_path: String) -> bool {
    core::is_supported_codex_image_path(&file_path)
}

/// `data:<mime>;base64,...` for a regular image file (by extension) of at
/// most 10 MB; `null` for anything else or any error.
#[napi]
pub fn image_file_data_url(file_path: String) -> Option<String> {
    core::image_file_data_url(&file_path)
}

/// The Claude media type (`image/png`, `image/jpeg`, `image/gif`,
/// `image/webp`) of image bytes by their magic number, or `null`.
#[napi]
pub fn sniff_claude_image_media_type(bytes: Buffer) -> Option<String> {
    core::sniff_claude_media_type(&bytes).map(|m| m.as_str().to_owned())
}

/// A recognizable image format Claude does not accept (`bmp`, `tiff`, `ico`,
/// `avif`, `heic`, `heif`), or `null`.
#[napi]
pub fn sniff_unsupported_image_format(bytes: Buffer) -> Option<String> {
    core::sniff_unsupported_image_format(&bytes).map(str::to_owned)
}

/// One file judged for a Claude base64 image block: `ok` with `mediaType`,
/// base64 `data` and `byteSize`, or a skip with `reason` (`too-large`,
/// `not-a-regular-file`, `read-error`, `unsupported-format`) and safe
/// metadata only.
#[napi(object)]
pub struct ClaudeImageFileEvaluation {
    pub ok: bool,
    pub extension: String,
    pub media_type: Option<String>,
    pub data: Option<String>,
    pub byte_size: Option<f64>,
    pub reason: Option<String>,
    pub detected_format: Option<String>,
}

/// Whether a file can go to Claude as a base64 image block (content first,
/// extension as the fallback, 10 MB limit); `null` when it is not an image at
/// all.
#[napi]
pub fn evaluate_claude_image_file(file_path: String) -> Option<ClaudeImageFileEvaluation> {
    core::evaluate_claude_image_file(&file_path).map(|evaluation| match evaluation {
        ClaudeImageEvaluation::Image { media_type, data, extension } => ClaudeImageFileEvaluation {
            ok: true,
            extension,
            media_type: Some(media_type.as_str().to_owned()),
            byte_size: Some(data.len() as f64),
            data: Some(core::to_base64(&data)),
            reason: None,
            detected_format: None,
        },
        ClaudeImageEvaluation::Skip(skip) => ClaudeImageFileEvaluation {
            ok: false,
            extension: skip.extension,
            media_type: skip.media_type.map(|m| m.as_str().to_owned()),
            data: None,
            byte_size: skip.byte_size.map(|n| n as f64),
            reason: Some(skip.reason.as_str().to_owned()),
            detected_format: skip.detected_format.map(str::to_owned),
        },
    })
}
