use crate::{WhatsAppError, WhatsAppOutboundMedia};
use std::io::{self, Cursor, Seek, SeekFrom, Write};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use tokio_util::sync::CancellationToken;
use whatsapp_rust::download::{DownloadParams, DownloadWriter, MediaDownloader, MediaType};
use whatsapp_rust::http::UreqHttpClient;
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::TokioRuntime;

pub const WHATSAPP_MEDIA_MAX_BYTES: usize = 10 * 1024 * 1024;

pub(crate) fn http_client(max_body_bytes: u64) -> UreqHttpClient {
    let agent = ureq::Agent::config_builder()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into();
    UreqHttpClient::with_agent(agent).with_max_body_bytes(max_body_bytes)
}

pub(crate) fn is_raster(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

pub(crate) fn has_signature(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[255, 216, 255]),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        _ => false,
    }
}

pub fn validate_whatsapp_media(media: &WhatsAppOutboundMedia) -> Result<(), WhatsAppError> {
    let valid_token = |s: &str| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
    };
    let valid_mime =
        media.mime_type.split_once('/').is_some_and(|(a, b)| valid_token(a) && valid_token(b));
    if media.bytes.is_empty()
        || media.filename.trim().is_empty()
        || !valid_mime
        || media.filename.chars().any(|c| c == '/' || c == '\\' || c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(WhatsAppError::InvalidMedia);
    }
    if media.bytes.len() > WHATSAPP_MEDIA_MAX_BYTES {
        return Err(WhatsAppError::SizeLimit);
    }
    let mime = media.mime_type.to_ascii_lowercase();
    if is_raster(&mime) && !has_signature(&mime, &media.bytes) {
        return Err(WhatsAppError::InvalidMedia);
    }
    Ok(())
}

/// Holds authenticated message metadata only. No download occurs until requested.
#[derive(Clone)]
pub struct InboundImage {
    pub mime_type: String,
    image: Arc<wa::message::ImageMessage>,
    lifetime: CancellationToken,
}

impl InboundImage {
    pub(crate) fn new(image: wa::message::ImageMessage, lifetime: CancellationToken) -> Self {
        Self {
            mime_type: image
                .mimetype
                .as_deref()
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase(),
            image: Arc::new(image),
            lifetime,
        }
    }

    /// Downloads from the SDK's fixed WhatsApp CDN hosts. Message-supplied URLs
    /// are never used. Limits apply to decoded bytes, including dishonest lengths.
    pub async fn download(
        &self,
        max_bytes: usize,
        timeout: Duration,
        cancel: CancellationToken,
    ) -> Result<Vec<u8>, WhatsAppError> {
        if max_bytes == 0 || timeout.is_zero() {
            return Err(WhatsAppError::Invalid);
        }
        if !is_raster(&self.mime_type) {
            return Err(WhatsAppError::UnsupportedImage);
        }
        let image = &self.image;
        let path = image.direct_path.as_deref().ok_or(WhatsAppError::Download)?;
        if !path.starts_with('/')
            || path.starts_with("//")
            || image.media_key.as_ref().is_none_or(|k| k.len() != 32)
        {
            return Err(WhatsAppError::Download);
        }
        if image.file_length.is_some_and(|n| n > max_bytes as u64) {
            return Err(WhatsAppError::SizeLimit);
        }
        let params = DownloadParams::encrypted(
            path,
            image.media_key.as_deref().unwrap_or_default(),
            image.file_sha256.as_deref().unwrap_or_default(),
            image.file_enc_sha256.as_deref().unwrap_or_default(),
            image.file_length.unwrap_or(0),
            MediaType::Image,
        );
        let child = self.lifetime.child_token();
        let _guard = child.clone().drop_guard();
        let exceeded = Arc::new(AtomicBool::new(false));
        let writer = LimitedWriter {
            data: Cursor::new(Vec::new()),
            max: max_bytes,
            exceeded: exceeded.clone(),
            cancel: child.clone(),
        };
        let downloader = MediaDownloader::with_default_hosts(
            // Encrypted CBC padding and authentication add at most 26 bytes.
            Arc::new(http_client((max_bytes as u64).saturating_add(26))),
            Arc::new(TokioRuntime),
        );
        let result = tokio::select! {
            biased;
            _ = child.cancelled() => return Err(WhatsAppError::Cancelled),
            _ = cancel.cancelled() => return Err(WhatsAppError::Cancelled),
            result = tokio::time::timeout(timeout.min(Duration::from_secs(30)), downloader.download_to_writer(&params, writer)) => result,
        };
        if child.is_cancelled() || cancel.is_cancelled() {
            return Err(WhatsAppError::Cancelled);
        }
        if exceeded.load(Ordering::Relaxed) {
            return Err(WhatsAppError::SizeLimit);
        }
        let bytes = result
            .map_err(|_| WhatsAppError::Timeout)?
            .map_err(|_| WhatsAppError::Download)?
            .data
            .into_inner();
        if !has_signature(&self.mime_type, &bytes) {
            return Err(WhatsAppError::UnsupportedImage);
        }
        Ok(bytes)
    }
}

struct LimitedWriter {
    data: Cursor<Vec<u8>>,
    max: usize,
    exceeded: Arc<AtomicBool>,
    cancel: CancellationToken,
}

impl Write for LimitedWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::other("cancelled"));
        }
        if self.data.position().saturating_add(bytes.len() as u64) > self.max as u64 {
            self.exceeded.store(true, Ordering::Relaxed);
            return Err(io::Error::other("byte limit"));
        }
        self.data.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Seek for LimitedWriter {
    fn seek(&mut self, position: SeekFrom) -> io::Result<u64> {
        self.data.seek(position)
    }
}

impl DownloadWriter for LimitedWriter {
    fn truncate(&mut self, len: u64) -> io::Result<()> {
        self.data.get_mut().truncate(usize::try_from(len).unwrap_or(usize::MAX));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_before_dispatch() {
        let mut media = WhatsAppOutboundMedia {
            bytes: b"\x89PNG\r\n\x1a\n".to_vec(),
            filename: "capture.png".into(),
            mime_type: "image/png".into(),
            caption: None,
        };
        assert_eq!(validate_whatsapp_media(&media), Ok(()));
        media.filename = "../capture.png".into();
        assert_eq!(validate_whatsapp_media(&media), Err(WhatsAppError::InvalidMedia));
        media.filename = "capture.png".into();
        media.bytes = b"not a PNG".to_vec();
        assert_eq!(validate_whatsapp_media(&media), Err(WhatsAppError::InvalidMedia));
        media.mime_type = "application/pdf".into();
        assert_eq!(validate_whatsapp_media(&media), Ok(()));
        media.bytes.resize(WHATSAPP_MEDIA_MAX_BYTES + 1, 0);
        assert_eq!(validate_whatsapp_media(&media), Err(WhatsAppError::SizeLimit));
    }

    #[test]
    fn decoded_limit_does_not_trust_declared_length() {
        let exceeded = Arc::new(AtomicBool::new(false));
        let cancel = CancellationToken::new();
        let mut writer = LimitedWriter {
            data: Cursor::new(vec![]),
            max: 4,
            exceeded: exceeded.clone(),
            cancel: cancel.clone(),
        };
        writer.write_all(b"1234").unwrap();
        assert!(writer.write_all(b"5").is_err());
        assert!(exceeded.load(Ordering::Relaxed));
        assert_eq!(writer.data.get_ref(), b"1234");
        cancel.cancel();
        writer.seek(SeekFrom::Start(0)).unwrap();
        assert!(writer.write_all(b"1").is_err());
    }

    #[tokio::test]
    async fn download_checks_metadata_and_cancellation_before_network() {
        let lifetime = CancellationToken::new();
        let mut image = wa::message::ImageMessage {
            mimetype: Some("image/png".into()),
            direct_path: Some("//untrusted.example/media".into()),
            media_key: Some(vec![0; 32]),
            file_sha256: Some(vec![0; 32]),
            file_enc_sha256: Some(vec![0; 32]),
            file_length: Some(20),
            ..Default::default()
        };
        let untrusted = InboundImage::new(image.clone(), lifetime.clone());
        assert_eq!(
            untrusted.download(100, Duration::from_secs(1), CancellationToken::new()).await,
            Err(WhatsAppError::Download)
        );
        image.direct_path = Some("/media/image".into());
        let valid = InboundImage::new(image, lifetime.clone());
        assert_eq!(
            valid.download(10, Duration::from_secs(1), CancellationToken::new()).await,
            Err(WhatsAppError::SizeLimit)
        );
        lifetime.cancel();
        assert_eq!(
            valid.download(100, Duration::from_secs(1), CancellationToken::new()).await,
            Err(WhatsAppError::Cancelled)
        );
    }
}
