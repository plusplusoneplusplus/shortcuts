//! N-API bindings for the files and images sent with a message
//! (`core::attachments`). `src/attachments.ts` wraps them.

use coc_native_core::attachments::{self, BinaryFile, Payload, SavedFile, TextFile, Upload};
use coc_native_core::canvas::fsx::Failure;
use napi::bindgen_prelude::Buffer;
use napi::{Error, Result};
use napi_derive::napi;

fn thrown(failure: Failure) -> Error {
    Error::from_reason(failure.message)
}

/// A file as the client sent it; a field of the wrong type is left out.
#[napi(object)]
#[derive(Default)]
pub struct AttachmentUpload {
    pub name: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<f64>,
    pub data_url: Option<String>,
}

impl From<AttachmentUpload> for Upload {
    fn from(upload: AttachmentUpload) -> Self {
        Self {
            name: upload.name,
            mime_type: upload.mime_type,
            size: upload.size,
            data_url: upload.data_url,
        }
    }
}

/// An accepted file; `index` is its place in the request.
#[napi(object)]
pub struct AcceptedAttachment {
    pub index: u32,
    pub name: String,
    pub mime_type: String,
    pub size: f64,
    #[napi(ts_type = "'image' | 'text' | 'binary'")]
    pub category: String,
}

impl From<&Payload> for AcceptedAttachment {
    fn from(payload: &Payload) -> Self {
        Self {
            index: payload.index as u32,
            name: payload.name.clone(),
            mime_type: payload.mime_type.clone(),
            size: payload.size,
            category: payload.category.to_owned(),
        }
    }
}

/// A file on disk for the provider.
#[napi(object)]
pub struct SavedAttachmentFile {
    pub path: String,
    pub display_name: String,
}

impl From<SavedFile> for SavedAttachmentFile {
    fn from(file: SavedFile) -> Self {
        Self { path: file.path, display_name: file.display_name }
    }
}

/// A text file sent with a message: its content or its path goes into the prompt.
#[napi(object)]
pub struct AttachedTextFile {
    pub name: String,
    pub content: String,
    pub file_path: Option<String>,
    pub mime_type: Option<String>,
    pub size: Option<f64>,
}

/// A file that is neither text nor an image: the prompt names its path.
#[napi(object)]
pub struct AttachedBinaryFile {
    pub name: String,
    pub file_path: String,
    pub mime_type: String,
    pub size: f64,
}

#[napi(object)]
pub struct SavedAttachments {
    pub files: Vec<SavedAttachmentFile>,
    pub texts: Vec<AttachedTextFile>,
    pub binaries: Vec<AttachedBinaryFile>,
}

/// Everything a message's files and images come to.
#[napi(object)]
pub struct MessageAttachments {
    pub files: Vec<SavedAttachmentFile>,
    /// The prompt's description of the files.
    pub context: String,
    pub file_paths: Vec<String>,
    /// The images the history keeps: places in the attachments, or in the
    /// message's `images` when `fromImages`.
    pub image_indexes: Vec<u32>,
    pub from_images: bool,
    pub accepted: Option<Vec<AcceptedAttachment>>,
}

/// A decoded data URL. `extension` is set for images.
#[napi(object)]
pub struct DecodedDataUrl {
    pub mime_type: String,
    pub extension: Option<String>,
    pub buffer: Buffer,
}

/// Images saved to a new temp folder.
#[napi(object)]
pub struct SavedImages {
    pub temp_dir: String,
    pub files: Vec<SavedAttachmentFile>,
}

fn files(saved: Vec<SavedFile>) -> Vec<SavedAttachmentFile> {
    saved.into_iter().map(Into::into).collect()
}

/// Decode a base64 data URL; only an image one with `images_only`.
#[napi]
pub fn decode_data_url(data_url: String, images_only: bool) -> Option<DecodedDataUrl> {
    if images_only {
        let (mime_type, extension, bytes) = attachments::parse_image_data_url(&data_url)?;
        return Some(DecodedDataUrl {
            mime_type,
            extension: Some(extension),
            buffer: bytes.into(),
        });
    }
    let (mime_type, bytes) = attachments::parse_data_url(&data_url)?;
    Some(DecodedDataUrl { mime_type, extension: None, buffer: bytes.into() })
}

/// The usable files among those sent (at most 10).
#[napi]
pub fn accept_attachments(uploads: Vec<AttachmentUpload>) -> Vec<AcceptedAttachment> {
    let accepted = attachments::accept(uploads.into_iter().map(Into::into).collect());
    accepted.iter().map(Into::into).collect()
}

/// Write the usable files among those sent into `dir`.
#[napi]
pub fn save_attachments(uploads: Vec<AttachmentUpload>, dir: String) -> Result<SavedAttachments> {
    let accepted = attachments::accept(uploads.into_iter().map(Into::into).collect());
    let saved = attachments::save(&accepted, &dir).map_err(thrown)?;
    let texts = saved.texts.into_iter().map(|file| AttachedTextFile {
        name: file.name,
        content: file.content,
        file_path: file.file_path,
        mime_type: file.mime_type,
        size: file.size,
    });
    let binaries = saved.binaries.into_iter().map(|file| AttachedBinaryFile {
        name: file.name,
        file_path: file.file_path,
        mime_type: file.mime_type,
        size: file.size,
    });
    Ok(SavedAttachments {
        files: files(saved.files),
        texts: texts.collect(),
        binaries: binaries.collect(),
    })
}

/// The prompt's `<attached_file>` blocks for these files.
#[napi]
pub fn describe_attachments(
    texts: Vec<AttachedTextFile>,
    binaries: Vec<AttachedBinaryFile>,
) -> String {
    let texts: Vec<TextFile> = texts
        .into_iter()
        .map(|file| TextFile {
            name: file.name,
            content: file.content,
            file_path: file.file_path,
            mime_type: file.mime_type,
            size: file.size,
        })
        .collect();
    let binaries: Vec<BinaryFile> = binaries
        .into_iter()
        .map(|file| BinaryFile {
            name: file.name,
            file_path: file.file_path,
            mime_type: file.mime_type,
            size: file.size,
        })
        .collect();
    attachments::describe(&texts, &binaries)
}

/// Decode images into a new folder under `tmp_dir`.
#[napi]
pub fn save_image_data_urls(images: Vec<String>, tmp_dir: String) -> Result<SavedImages> {
    let images = images.iter().map(String::as_str);
    let (temp_dir, saved) = attachments::save_images(images, &tmp_dir).map_err(thrown)?;
    Ok(SavedImages { temp_dir, files: files(saved) })
}

/// Save and describe what a message carries. In `images`, `null` stands for an
/// entry that is not text.
#[napi]
pub fn process_message_attachments(
    uploads: Option<Vec<AttachmentUpload>>,
    images: Vec<Option<String>>,
    dir: String,
    tmp_dir: String,
) -> Result<MessageAttachments> {
    let uploads = uploads.map(|uploads| uploads.into_iter().map(Into::into).collect());
    let message = attachments::process_message(uploads, &images, &dir, &tmp_dir).map_err(thrown)?;
    Ok(MessageAttachments {
        files: files(message.files),
        context: message.context,
        file_paths: message.file_paths,
        image_indexes: message.image_indexes.into_iter().map(|index| index as u32).collect(),
        from_images: message.from_images,
        accepted: message.accepted.map(|accepted| accepted.iter().map(Into::into).collect()),
    })
}

/// Remove a temp folder or file. Best effort.
#[napi]
pub fn remove_temp_path(path: String) {
    attachments::remove_temp(&path);
}
