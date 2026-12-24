//! An artifact as a file of its kind, to download, show or share.

use super::ids::is_artifact_canvas_type;
use crate::comments::page::node_base64_decode;
use crate::transcripts::json::{field_str, Json};

#[derive(Clone, Debug, PartialEq)]
pub struct ArtifactFile<'a> {
    /// `markdown`, `code`, `svg`, `excalidraw`, `html` or `image`.
    pub kind: &'a str,
    pub content_type: &'a str,
    /// Without its dot.
    pub extension: &'static str,
    pub bytes: Vec<u8>,
}

/// The kind of an artifact; `None` of a canvas.
pub fn artifact_kind(record: &Json) -> Option<&str> {
    let kind = text(record, "type");
    let is_svg = kind == "code" && text(record, "language") == "svg";
    is_artifact_canvas_type(kind).then_some(if is_svg { "svg" } else { kind })
}

/// `None` of a canvas, and of an image whose type isn't known.
pub fn artifact_file(record: &Json) -> Option<ArtifactFile<'_>> {
    let (kind, content) = (artifact_kind(record)?, text(record, "content"));
    let mime_type = text(record, "mimeType");
    let (content_type, extension) = match (kind, mime_type) {
        ("markdown", _) => ("text/markdown; charset=utf-8", "md"),
        ("code", _) => ("text/plain; charset=utf-8", "txt"),
        ("svg", _) => ("image/svg+xml; charset=utf-8", "svg"),
        ("excalidraw", _) => ("application/json; charset=utf-8", "excalidraw"),
        ("html", _) => ("text/html; charset=utf-8", "html"),
        ("image", "image/png") => (mime_type, "png"),
        ("image", "image/jpeg") => (mime_type, "jpg"),
        ("image", "image/gif") => (mime_type, "gif"),
        ("image", "image/webp") => (mime_type, "webp"),
        _ => return None,
    };
    let bytes = match kind {
        "image" => node_base64_decode(&content.encode_utf16().collect::<Vec<_>>()),
        _ => content.as_bytes().to_vec(),
    };
    Some(ArtifactFile { kind, content_type, extension, bytes })
}

fn text<'a>(record: &'a Json, key: &str) -> &'a str {
    field_str(Some(record), key).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(fields: &str) -> Json {
        Json::parse(&format!("{{\"id\":\"a\",{fields}}}")).unwrap()
    }

    #[test]
    fn every_kind_has_its_type_and_ending() {
        for (fields, kind, content_type, extension) in [
            (r#""type":"markdown""#, "markdown", "text/markdown; charset=utf-8", "md"),
            (r#""type":"code","language":"rust""#, "code", "text/plain; charset=utf-8", "txt"),
            (r#""type":"code","language":"svg""#, "svg", "image/svg+xml; charset=utf-8", "svg"),
            (
                r#""type":"excalidraw""#,
                "excalidraw",
                "application/json; charset=utf-8",
                "excalidraw",
            ),
            (r#""type":"html""#, "html", "text/html; charset=utf-8", "html"),
        ] {
            let record = record(&format!("{fields},\"content\":\"é\""));
            let file = artifact_file(&record).unwrap();
            assert_eq!(
                (file.kind, file.content_type, file.extension),
                (kind, content_type, extension)
            );
            assert_eq!(file.bytes, "é".as_bytes());
        }
    }

    #[test]
    fn an_image_is_decoded() {
        for (mime, extension) in [
            ("image/png", "png"),
            ("image/jpeg", "jpg"),
            ("image/gif", "gif"),
            ("image/webp", "webp"),
        ] {
            let image = record(&format!(r#""type":"image","mimeType":"{mime}","content":"AAH/""#));
            let file = artifact_file(&image).unwrap();
            assert_eq!((file.content_type, file.extension), (mime, extension));
            assert_eq!(file.bytes, [0, 1, 255]);
        }
        let unknown = record(r#""type":"image","mimeType":"image/tiff","content":"AAH/""#);
        assert_eq!(artifact_file(&unknown), None);
    }

    #[test]
    fn a_canvas_is_no_file() {
        assert_eq!(artifact_file(&record(r#""type":"kusto","content":"{}""#)), None);
    }
}
