//! WhatsApp media and inbound-image rules: raster signatures, outbound
//! attachment validation, the user-safe image error texts and the bot's
//! status vocabulary.

/// 10 MiB, WhatsApp's practical limit for one attachment.
pub const WHATSAPP_MEDIA_MAX_BYTES: usize = 10 * 1024 * 1024;

/// Whether the MIME type names an image the bridge accepts (lowercase only).
pub fn is_raster_image_mime_type(mime_type: &str) -> bool {
    matches!(mime_type, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

/// Whether the leading bytes match the declared raster image type.
pub fn has_raster_image_signature(mime_type: &str, data: &[u8]) -> bool {
    match mime_type {
        "image/png" => data.starts_with(&[137, 80, 78, 71, 13, 10, 26, 10]),
        "image/jpeg" => data.starts_with(&[255, 216, 255]),
        "image/gif" => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        "image/webp" => data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP",
        _ => false,
    }
}

fn is_mime_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c)
}

fn is_mime_type(value: &str) -> bool {
    let mut parts = value.split('/');
    let (Some(kind), Some(subtype), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    [kind, subtype].iter().all(|part| !part.is_empty() && part.chars().all(is_mime_token_char))
}

/// `Some("invalid" | "size-limit")` for an attachment that must not be sent.
/// Checks decoded bytes only; the caller checks that the bot is connected.
pub fn validate_whatsapp_media(
    bytes: &[u8],
    filename: &str,
    mime_type: &str,
) -> Option<&'static str> {
    let bad_filename = filename.trim_matches(super::js::is_js_whitespace).is_empty()
        || filename.chars().any(|c| matches!(c, '/' | '\\' | '\u{0}'..='\u{1f}' | '\u{7f}'));
    if bytes.is_empty() || bad_filename || !is_mime_type(mime_type) {
        return Some("invalid");
    }
    if bytes.len() > WHATSAPP_MEDIA_MAX_BYTES {
        return Some("size-limit");
    }
    let mime_type = mime_type.to_ascii_lowercase();
    if is_raster_image_mime_type(&mime_type) && !has_raster_image_signature(&mime_type, bytes) {
        return Some("invalid");
    }
    None
}

/// Safe to show to users: never includes provider bodies, URLs or credentials.
pub fn image_download_error_message(code: &str) -> Option<&'static str> {
    Some(match code {
        "unsupported" => "Unsupported image. Send a PNG, JPEG, GIF or WebP image.",
        "size-limit" => "Image is too large. Send a smaller image.",
        "timeout" => "Image download timed out. Send the image again.",
        "cancelled" => "Image download was cancelled. Send the image again.",
        "download" => "Could not download the image. Send the image again.",
        "access-denied" => {
            "Image access was denied. Check read permissions or paste the image directly into the message."
        }
        _ => return None,
    })
}

/// Safe WhatsApp attachment error text.
pub fn whatsapp_media_error_message(code: &str) -> Option<&'static str> {
    Some(match code {
        "invalid" => "Invalid WhatsApp attachment.",
        "size-limit" => "WhatsApp attachment exceeds the 10 MiB limit.",
        "disconnected" => "WhatsApp is not connected.",
        "timeout" => "WhatsApp attachment send timed out; delivery is unknown.",
        "send" => "WhatsApp attachment send failed; delivery is unknown.",
        _ => return None,
    })
}

/// The bot's status for a connector status; unknown values pass through.
pub fn bot_status(status: &str) -> &str {
    match status {
        "pairing" => "qr-pending",
        "busy" => "creating-group",
        "authenticating" => "connecting",
        "error" => "disconnected",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

    #[test]
    fn signatures() {
        assert!(has_raster_image_signature("image/png", &PNG));
        assert!(has_raster_image_signature("image/jpeg", &[255, 216, 255, 0]));
        assert!(has_raster_image_signature("image/gif", b"GIF89a.."));
        assert!(has_raster_image_signature("image/webp", b"RIFF\0\0\0\0WEBPx"));
        assert!(!has_raster_image_signature("image/webp", b"RIFF"));
        assert!(!has_raster_image_signature("image/png", b"GIF89a"));
        assert!(!has_raster_image_signature("image/svg+xml", b"<svg"));
        assert!(!is_raster_image_mime_type("IMAGE/PNG"));
    }

    #[test]
    fn media_validation() {
        assert_eq!(validate_whatsapp_media(&PNG, "a.png", "image/png"), None);
        assert_eq!(validate_whatsapp_media(&PNG, "a.png", "IMAGE/PNG"), None);
        assert_eq!(validate_whatsapp_media(b"hello", "a.txt", "text/plain"), None);
        assert_eq!(validate_whatsapp_media(b"", "a.txt", "text/plain"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", " ", "text/plain"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", "a/b", "text/plain"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", "a\nb", "text/plain"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", "a", "text"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", "a", "a/b/c"), Some("invalid"));
        assert_eq!(validate_whatsapp_media(b"x", "a.png", "image/png"), Some("invalid"));
        let big = vec![0u8; WHATSAPP_MEDIA_MAX_BYTES + 1];
        assert_eq!(validate_whatsapp_media(&big, "a.bin", "application/pdf"), Some("size-limit"));
    }

    #[test]
    fn statuses_and_messages() {
        assert_eq!(bot_status("pairing"), "qr-pending");
        assert_eq!(bot_status("busy"), "creating-group");
        assert_eq!(bot_status("authenticating"), "connecting");
        assert_eq!(bot_status("error"), "disconnected");
        assert_eq!(bot_status("connected"), "connected");
        assert!(image_download_error_message("timeout").is_some());
        assert!(image_download_error_message("nope").is_none());
        assert_eq!(whatsapp_media_error_message("invalid"), Some("Invalid WhatsApp attachment."));
    }
}
