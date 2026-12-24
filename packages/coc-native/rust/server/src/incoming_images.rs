//! The images somebody sends from a chat app, downloaded and saved for the
//! chat turn they start: the Rust side of coc's
//! `server/messaging/incoming-images.ts`. Either all images of a message are
//! saved or none.
//!
//! Not used yet: Node reads the messages.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::connector::media::{
    has_raster_image_signature, image_download_error_message, is_raster_image_mime_type,
};
use coc_native_core::messaging::incoming_images::{
    check, save, Image, IncomingImages, Refusal, MAX_BATCH_BYTES,
};
use messaging_connector::{ErrorCode, ImageDownloadOptions, InboundImage, MessagingError};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// How long the images of one message may take together.
const TIME_LIMIT: Duration = Duration::from_secs(30);

/// Why an image could not be downloaded. Says nothing of the service's answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadFailure {
    Unsupported,
    SizeLimit,
    Timeout,
    Cancelled,
    Download,
    AccessDenied,
}

impl DownloadFailure {
    /// What Node's `ImageDownloadError` calls it.
    pub fn code(self) -> &'static str {
        match self {
            DownloadFailure::Unsupported => "unsupported",
            DownloadFailure::SizeLimit => "size-limit",
            DownloadFailure::Timeout => "timeout",
            DownloadFailure::Cancelled => "cancelled",
            DownloadFailure::Download => "download",
            DownloadFailure::AccessDenied => "access-denied",
        }
    }
}

impl From<MessagingError> for DownloadFailure {
    fn from(error: MessagingError) -> Self {
        match error.code {
            ErrorCode::SizeLimit => DownloadFailure::SizeLimit,
            ErrorCode::Unsupported => DownloadFailure::Unsupported,
            ErrorCode::Timeout => DownloadFailure::Timeout,
            ErrorCode::Cancelled => DownloadFailure::Cancelled,
            ErrorCode::Permission => DownloadFailure::AccessDenied,
            _ => DownloadFailure::Download,
        }
    }
}

/// Why the images of a message can't be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImagesFailure {
    Download(DownloadFailure),
    Refused(Refusal),
}

impl ImagesFailure {
    pub fn code(self) -> &'static str {
        match self {
            ImagesFailure::Download(failure) => failure.code(),
            ImagesFailure::Refused(refusal) => refusal.code(),
        }
    }

    /// What the sender is told.
    pub fn message(self) -> String {
        match self {
            ImagesFailure::Download(failure) => {
                image_download_error_message(failure.code()).unwrap_or_default().into()
            }
            ImagesFailure::Refused(refusal) => refusal.message(),
        }
    }
}

impl From<DownloadFailure> for ImagesFailure {
    fn from(failure: DownloadFailure) -> Self {
        ImagesFailure::Download(failure)
    }
}

impl From<Refusal> for ImagesFailure {
    fn from(refusal: Refusal) -> Self {
        ImagesFailure::Refused(refusal)
    }
}

/// An image that can be downloaded with the bridge's sign-in. Some services
/// name its type only when they send it.
#[async_trait]
pub trait IncomingImage: Send + Sync {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Image, DownloadFailure>;
}

#[async_trait]
impl IncomingImage for InboundImage {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        let bytes = self.source.download(options).await?;
        Ok(Image { mime_type: self.mime_type.clone(), bytes })
    }
}

#[async_trait]
impl IncomingImage for Arc<dyn IncomingImage> {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        self.as_ref().download(options).await
    }
}

/// Downloads all `images`, then saves them in the repo's data. Call it only
/// once the message is recorded and its repo known.
pub async fn prepare(
    data_dir: &str,
    workspace_id: &str,
    images: &[impl IncomingImage],
    cancellation: &CancellationToken,
) -> Result<IncomingImages, ImagesFailure> {
    check(workspace_id, images.len())?;
    let deadline = Instant::now() + TIME_LIMIT;
    let mut left = MAX_BATCH_BYTES;
    let mut downloaded = Vec::with_capacity(images.len());
    for image in images {
        let image = download(image, left, deadline, cancellation).await?;
        left -= image.bytes.len();
        downloaded.push(image);
    }
    if cancellation.is_cancelled() {
        return Err(DownloadFailure::Cancelled.into());
    }
    let (data_dir, workspace_id) = (data_dir.to_owned(), workspace_id.to_owned());
    let saved = tokio::task::spawn_blocking(move || save(&data_dir, &workspace_id, downloaded));
    Ok(saved.await.map_err(|_| Refusal::Storage)??)
}

/// One image, checked again here: a bridge may ignore the limits.
async fn download(
    image: &impl IncomingImage,
    max_bytes: usize,
    deadline: Instant,
    cancellation: &CancellationToken,
) -> Result<Image, DownloadFailure> {
    if cancellation.is_cancelled() {
        return Err(DownloadFailure::Cancelled);
    }
    let timeout = deadline.saturating_duration_since(Instant::now());
    if timeout.is_zero() {
        return Err(DownloadFailure::Timeout);
    }
    if max_bytes == 0 {
        return Err(DownloadFailure::SizeLimit);
    }
    let options =
        ImageDownloadOptions { max_bytes, timeout, cancellation: cancellation.child_token() };
    let image = tokio::select! {
        biased;
        () = cancellation.cancelled() => Err(DownloadFailure::Cancelled),
        () = tokio::time::sleep_until(deadline) => Err(DownloadFailure::Timeout),
        image = image.download(options) => image,
    }?;
    if !is_raster_image_mime_type(&image.mime_type) {
        return Err(DownloadFailure::Unsupported);
    }
    if image.bytes.len() > max_bytes {
        return Err(DownloadFailure::SizeLimit);
    }
    if !has_raster_image_signature(&image.mime_type, &image.bytes) {
        return Err(DownloadFailure::Unsupported);
    }
    Ok(image)
}

#[cfg(test)]
mod tests;
