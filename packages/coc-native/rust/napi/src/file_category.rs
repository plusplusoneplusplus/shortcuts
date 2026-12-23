//! N-API binding for `core::file_category`; coc's `core/file-category.ts` wraps it.

use napi_derive::napi;

/// Whether a file is an image, text, or opaque bytes. Without a MIME type the
/// name decides.
#[napi(ts_return_type = "'image' | 'text' | 'binary'")]
pub fn file_category(file_name: String, mime_type: Option<String>) -> &'static str {
    match mime_type {
        Some(mime) => coc_native_core::file_category::file_category(&mime, &file_name),
        None => coc_native_core::file_category::file_category_by_name(&file_name),
    }
}
