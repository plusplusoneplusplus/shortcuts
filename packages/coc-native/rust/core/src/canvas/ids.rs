//! Record identity and path-shape rules: canvas ids, language hints, the
//! record types, and the canvas-relative file path checks.

use super::js::utf16_len;

/// Every record type the store accepts.
pub const CANVAS_TYPES: [&str; 7] =
    ["markdown", "code", "excalidraw", "html", "image", "kusto", "copilot-extension"];

/// Static types: stored under `artifacts/`; the rest stay under `canvases/`.
pub const ARTIFACT_CANVAS_TYPES: [&str; 5] = ["markdown", "code", "excalidraw", "html", "image"];

/// Accepted image extensions and their MIME types, in declaration order.
pub const IMAGE_ARTIFACT_MIME_TYPES: [(&str, &str); 5] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
];

/// Largest file `save_artifact_file` accepts, before base64 encoding.
pub const MAX_ARTIFACT_FILE_BYTES: u32 = 10 * 1024 * 1024;
/// Snapshots kept per record.
pub const MAX_CANVAS_VERSIONS: u32 = 50;
/// Snapshots kept per image record.
pub const MAX_IMAGE_VERSIONS: u32 = 10;
pub const MAX_COMMENT_ANCHOR_LENGTH: u32 = 500;
pub const MAX_COMMENT_BODY_LENGTH: u32 = 4000;

pub fn is_canvas_type(value: &str) -> bool {
    CANVAS_TYPES.contains(&value)
}

pub fn is_artifact_canvas_type(value: &str) -> bool {
    ARTIFACT_CANVAS_TYPES.contains(&value)
}

/// `/^[a-z0-9][a-z0-9-]{0,127}$/` and no `..`.
pub fn is_valid_canvas_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

/// Trimmed, lowercased, `/^[a-z0-9+#.-]{1,32}$/`; `None` when unusable.
pub fn normalize_canvas_language(raw: &str) -> Option<String> {
    let language = crate::transcripts::turns::js_trim(raw).to_lowercase();
    let ok = (1..=32).contains(&language.len())
        && language
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"+#.-".contains(&b));
    ok.then_some(language)
}

/// The slug part of a generated id: lowercase, runs of anything but
/// `[a-z0-9]` become `-`, edges trimmed, at most 48 characters.
pub fn canvas_id_slug(title: &str) -> String {
    let mut slug = String::new();
    let mut dash = false;
    for ch in title.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            if dash {
                slug.push('-');
                dash = false;
            }
            slug.push(ch);
        } else if !slug.is_empty() {
            dash = true;
        }
    }
    slug.truncate(48);
    slug
}

/// A filesystem-safe id: the title's slug plus a random 6-hex suffix.
pub fn generate_canvas_id(title: &str) -> String {
    let random = uuid::Uuid::new_v4();
    let b = random.as_bytes();
    let suffix = format!("{:02x}{:02x}{:02x}", b[0], b[1], b[2]);
    let slug = canvas_id_slug(title);
    if slug.is_empty() {
        format!("canvas-{suffix}")
    } else {
        format!("{slug}-{suffix}")
    }
}

/// True when a still-percent-encoded path holds `%2e`, `%2f`, `%5c`, `%00`
/// or `%25` (any case).
pub fn has_encoded_path_escape(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.windows(3).any(|w| {
        w[0] == b'%' && {
            let pair = [w[1].to_ascii_lowercase(), w[2].to_ascii_lowercase()];
            matches!(&pair, b"2e" | b"2f" | b"5c" | b"00" | b"25")
        }
    })
}

/// Shape check of a decoded canvas-relative file path (layer 1 of 4).
pub fn is_safe_canvas_file_path(path: &str) -> bool {
    let len = utf16_len(path);
    if len == 0 || len > 1024 {
        return false;
    }
    if path.chars().any(|c| (c as u32) <= 0x1f || c == '\u{7f}') || path.contains('\\') {
        return false;
    }
    let b = path.as_bytes();
    if b.windows(3).any(|w| w[0] == b'%' && w[1].is_ascii_hexdigit() && w[2].is_ascii_hexdigit()) {
        return false;
    }
    if path.starts_with('/') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':') {
        return false;
    }
    if path.contains("..") {
        return false;
    }
    !path.split('/').any(|segment| segment.is_empty() || segment == ".")
}
