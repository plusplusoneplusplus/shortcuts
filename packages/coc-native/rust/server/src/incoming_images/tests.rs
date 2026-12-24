//! The cases of coc's `incoming-images.test.ts`, with made-up images.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use messaging_connector::ImageSource;

use super::*;

const PNG: &[u8] = &[137, 80, 78, 71, 13, 10, 26, 10, 0];

type Reply = Result<Vec<u8>, ErrorCode>;

/// An image that takes `wait` to arrive, and what was asked of it.
struct Picture {
    wait: Duration,
    reply: Reply,
    asked: AtomicUsize,
    limits: Mutex<Option<(usize, Duration)>>,
    /// Cancelled as the image arrives.
    cancels: Option<CancellationToken>,
}

#[async_trait]
impl ImageSource for Picture {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Vec<u8>, MessagingError> {
        self.asked.fetch_add(1, Ordering::Relaxed);
        *self.limits.lock().unwrap() = Some((options.max_bytes, options.timeout));
        tokio::time::sleep(self.wait).await;
        if let Some(token) = &self.cancels {
            token.cancel();
        }
        self.reply.clone().map_err(MessagingError::new)
    }
}

fn picture(reply: Reply, seconds: u64) -> Picture {
    Picture {
        wait: Duration::from_secs(seconds),
        reply,
        asked: AtomicUsize::new(0),
        limits: Mutex::default(),
        cancels: None,
    }
}

fn image(mime_type: &str, picture: &Arc<Picture>) -> InboundImage {
    InboundImage { mime_type: mime_type.into(), source: picture.clone() }
}

fn png() -> InboundImage {
    image("image/png", &Arc::new(picture(Ok(PNG.to_vec()), 0)))
}

struct Data(tempfile::TempDir);

impl Data {
    fn new() -> Self {
        Self(tempfile::tempdir().unwrap())
    }

    async fn prepare(&self, images: &[InboundImage]) -> Result<IncomingImages, ImagesFailure> {
        self.prepare_until(images, &CancellationToken::new()).await
    }

    async fn prepare_until(
        &self,
        images: &[InboundImage],
        cancellation: &CancellationToken,
    ) -> Result<IncomingImages, ImagesFailure> {
        prepare(self.0.path().to_str().unwrap(), "ws", images, cancellation).await
    }

    /// What preparing `images` fails with; it must leave no files.
    async fn failure(&self, images: &[InboundImage]) -> &'static str {
        let failure = self.prepare(images).await.unwrap_err();
        assert!(!failure.message().is_empty());
        self.is_empty();
        failure.code()
    }

    fn is_empty(&self) {
        assert_eq!(std::fs::read_dir(self.0.path()).unwrap().count(), 0);
    }
}

#[tokio::test]
async fn saves_all_images_of_a_message_in_order() {
    let data = Data::new();
    let of = |mime_type, bytes: &[u8]| image(mime_type, &Arc::new(picture(Ok(bytes.to_vec()), 0)));
    let images = [
        png(),
        of("image/jpeg", &[255, 216, 255, 1]),
        of("image/gif", b"GIF89a1"),
        of("image/webp", b"RIFF0000WEBP1"),
        png(),
    ];
    let saved = data.prepare(&images).await.unwrap();
    let names = saved.files.iter().map(|file| Path::new(&file.path).file_name().unwrap());
    let names: Vec<_> = names.collect();
    assert_eq!(names, ["image-1.png", "image-2.jpg", "image-3.gif", "image-4.webp", "image-5.png"]);
    let root = data.0.path().join("repos").join("ws").join("attachments");
    assert_eq!(Path::new(&saved.dir).parent().unwrap(), root);
    assert_eq!(std::fs::read(&saved.files[0].path).unwrap(), PNG);
    let types: Vec<_> = saved.accepted.iter().map(|image| image.mime_type.as_str()).collect();
    assert_eq!(types, ["image/png", "image/jpeg", "image/gif", "image/webp", "image/png"]);

    let other = data.prepare(&[png()]).await.unwrap();
    assert_ne!(other.dir, saved.dir);
}

#[tokio::test]
async fn one_bad_image_fails_them_all() {
    let data = Data::new();
    for (mime_type, reply, code) in [
        ("image/png", Err(ErrorCode::Read), "download"),
        ("image/png", Err(ErrorCode::Permission), "access-denied"),
        ("image/png", Err(ErrorCode::SizeLimit), "size-limit"),
        ("image/svg+xml", Ok(b"<svg/>".to_vec()), "unsupported"),
        ("image/png", Ok(b"not an image".to_vec()), "unsupported"),
    ] {
        let bad = image(mime_type, &Arc::new(picture(reply, 0)));
        assert_eq!(data.failure(&[png(), bad]).await, code);
    }
    assert_eq!(data.failure(&[]).await, "batch-limit");
    let asked = Arc::new(picture(Ok(PNG.to_vec()), 0));
    let many: Vec<_> = (0..6).map(|_| image("image/png", &asked)).collect();
    assert_eq!(data.failure(&many).await, "batch-limit");
    assert_eq!(asked.asked.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn the_images_share_one_size_limit() {
    let data = Data::new();
    let mut large = PNG.to_vec();
    large.resize(MAX_BATCH_BYTES - PNG.len(), 0);
    let large = image("image/png", &Arc::new(picture(Ok(large), 0)));
    assert_eq!(data.failure(&[large.clone(), png(), png()]).await, "size-limit");
    assert_eq!(data.prepare(&[large, png()]).await.unwrap().files.len(), 2);

    let data = Data::new();
    let mut larger = PNG.to_vec();
    larger.resize(MAX_BATCH_BYTES + 1, 0);
    let larger = image("image/png", &Arc::new(picture(Ok(larger), 0)));
    assert_eq!(data.failure(&[larger]).await, "size-limit");
}

#[tokio::test(start_paused = true)]
async fn the_images_share_thirty_seconds() {
    let data = Data::new();
    let first = image("image/png", &Arc::new(picture(Ok(PNG.to_vec()), 20)));
    let second = Arc::new(picture(Ok(PNG.to_vec()), 60));
    let start = Instant::now();
    assert_eq!(data.failure(&[first, image("image/png", &second)]).await, "timeout");
    assert_eq!(start.elapsed().as_secs(), 30);
    let limits = second.limits.lock().unwrap().unwrap();
    assert_eq!(limits, (MAX_BATCH_BYTES - PNG.len(), Duration::from_secs(10)));
}

#[tokio::test(start_paused = true)]
async fn a_bridge_that_stops_ends_the_download() {
    let data = Data::new();
    let cancelled = Err(ImagesFailure::Download(DownloadFailure::Cancelled));
    let slow = Arc::new(picture(Ok(PNG.to_vec()), 20));
    let token = CancellationToken::new();
    let stop = async {
        tokio::time::sleep(Duration::from_secs(1)).await;
        token.cancel();
    };
    let images = [image("image/png", &slow)];
    let (result, ()) = tokio::join!(data.prepare_until(&images, &token), stop);
    assert_eq!(result, cancelled);

    // Already stopped: nothing is asked for.
    assert_eq!(data.prepare_until(&images, &token).await, cancelled);
    assert_eq!(slow.asked.load(Ordering::Relaxed), 1);

    // Stopped as the last image arrives: nothing is saved.
    let token = CancellationToken::new();
    let last = Picture { cancels: Some(token.clone()), ..picture(Ok(PNG.to_vec()), 0) };
    let images = [image("image/png", &Arc::new(last))];
    assert_eq!(data.prepare_until(&images, &token).await, cancelled);
    data.is_empty();
}
