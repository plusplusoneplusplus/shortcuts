//! Tool results that carry images, as the `{ content: [...] }` JSON every
//! provider's tool rows store: the primary text first, then each distinct
//! base64 image (`png`, `jpeg`, `jpg`, `gif`, `webp`). Results without an
//! image keep the caller's own formatting (`None`).
//!
//! Ported from coc's agent `serializeToolResultWithImages`
//! (`tool-result-images.ts`), which now calls this.

use crate::transcripts::json::Json;

/// `{ ...content blocks }` JSON text, or `None` when `value` holds no image.
pub fn serialize_with_images(value: &Json) -> Option<String> {
    let root = record(value);
    let blocks: Vec<&Json> = match value {
        Json::Arr(items) => items.iter().collect(),
        Json::Obj(_) => {
            let mut blocks = vec![value];
            for key in ["binaryResultsForLlm", "contents", "content", "attachments"] {
                if let Some(Json::Arr(items)) = value.get(key) {
                    blocks.extend(items.iter());
                }
            }
            blocks
        }
        _ => Vec::new(),
    };
    let primary_text = root.and_then(|root| {
        ["content", "textResultForLlm", "output"]
            .iter()
            .filter_map(|key| root.get(key).and_then(Json::as_str))
            .find(|text| !text.is_empty())
    });
    let mut content = Vec::new();
    if let Some(text) = primary_text {
        content.push(text_block(text));
    }
    let mut images: Vec<(String, String)> = Vec::new();
    for block in blocks {
        if let Some((mime_type, data)) = image_block(block) {
            if !images.iter().any(|(m, d)| *m == mime_type && *d == data) {
                content.push(Json::Obj(vec![
                    ("type".into(), Json::Str("image".into())),
                    ("data".into(), Json::Str(data.clone())),
                    ("mimeType".into(), Json::Str(mime_type.clone())),
                ]));
                images.push((mime_type, data));
            }
        } else if primary_text.is_none() {
            if let Some(text) = record(block)
                .filter(|b| b.get("type").and_then(Json::as_str) == Some("text"))
                .and_then(|b| b.get("text"))
                .and_then(Json::as_str)
            {
                content.push(text_block(text));
            }
        }
    }
    if images.is_empty() {
        return None;
    }
    Some(Json::Obj(vec![("content".into(), Json::Arr(content))]).stringify())
}

fn text_block(text: &str) -> Json {
    Json::Obj(vec![
        ("type".into(), Json::Str("text".into())),
        ("text".into(), Json::Str(text.into())),
    ])
}

/// A plain object (not an array).
fn record(value: &Json) -> Option<&Json> {
    matches!(value, Json::Obj(_)).then_some(value)
}

/// `(mimeType, data)` of an image block: `{ type: 'image', data, mimeType }`,
/// `{ type: 'image', source: { type: 'base64', media_type, data } }` or
/// `{ type: 'file', url: 'data:image/...;base64,...' }`.
fn image_block(value: &Json) -> Option<(String, String)> {
    let block = record(value)?;
    let (data, mime_type) = match block.get("type").and_then(Json::as_str) {
        Some("image") => {
            let source = block.get("source").and_then(record);
            if source.and_then(|s| s.get("type")).and_then(Json::as_str) == Some("base64") {
                let source = source?;
                (source.get("data"), source.get("media_type"))
            } else {
                (block.get("data"), block.get("mimeType"))
            }
        }
        Some("file") => {
            let url = block.get("url").and_then(Json::as_str)?;
            let (mime_type, data) = parse_data_url(url)?;
            return Some((mime_type.to_owned(), data.to_owned()));
        }
        _ => return None,
    };
    let data = data?.as_str()?;
    let mime_type = mime_type?.as_str()?;
    (is_image_mime(mime_type) && is_base64(data)).then(|| (mime_type.to_owned(), data.to_owned()))
}

/// `/^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i`.
fn parse_data_url(url: &str) -> Option<(&str, &str)> {
    let rest = strip_prefix_ascii_ci(url, "data:")?;
    let semicolon = rest.find(';')?;
    let (mime_type, rest) = rest.split_at(semicolon);
    if !is_image_mime(mime_type) {
        return None;
    }
    let data = strip_prefix_ascii_ci(&rest[1..], "base64,")?;
    is_base64(data).then_some((mime_type, data))
}

fn strip_prefix_ascii_ci<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix).then(|| &text[prefix.len()..])
}

/// `/^image\/(?:png|jpeg|jpg|gif|webp)$/i`.
fn is_image_mime(mime_type: &str) -> bool {
    let Some(subtype) = strip_prefix_ascii_ci(mime_type, "image/") else {
        return false;
    };
    ["png", "jpeg", "jpg", "gif", "webp"].iter().any(|kind| subtype.eq_ignore_ascii_case(kind))
}

/// `/^[A-Za-z0-9+/]+={0,2}$/`.
pub(crate) fn is_base64(data: &str) -> bool {
    let body = data.trim_end_matches('=');
    let padding = data.len() - body.len();
    !body.is_empty()
        && padding <= 2
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}
