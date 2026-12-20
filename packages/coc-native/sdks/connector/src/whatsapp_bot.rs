//! The WhatsApp bot: lifecycle, status and inbound filtering over
//! `whatsapp::WhatsAppConnector`.
//!
//! Every start owns a fresh connector. Stop and restart revoke the old
//! connector's callbacks and pending requests at once (`epoch`), and the
//! auth-store shutdown is serialized behind `lifecycle` so a new connector
//! never opens the store while the old one still holds it.

use crate::request::{error, failure, Pending, Requests};
use messaging_connector::{
    CancellationToken, ErrorCode, MessagingError, MessagingTarget, SendOptions,
};
use napi::{
    bindgen_prelude::{Buffer, Function, Promise, PromiseRaw},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
    Env, Error, Result,
};
use napi_derive::napi;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use whatsapp::{
    async_trait, validate_whatsapp_media, ConnectorObserver, ConnectorOptions, ConnectorStatus,
    InboundImage, InboundWAMessage, WhatsAppConnector, WhatsAppError, WhatsAppOutboundMedia,
};

const STATUS_BROADCAST: &str = "status@broadcast";

fn bot_status(status: ConnectorStatus) -> &'static str {
    match status {
        ConnectorStatus::Disconnected => "disconnected",
        ConnectorStatus::Connecting => "connecting",
        ConnectorStatus::QrPending => "qr-pending",
        ConnectorStatus::Connected => "connected",
        ConnectorStatus::CreatingGroup => "creating-group",
    }
}

/// The shared connector vocabulary for a bot status.
fn connector_status(status: &str) -> &str {
    match status {
        "qr-pending" => "pairing",
        "creating-group" => "busy",
        other => other,
    }
}

/// Fail closed when conversation evidence is missing or inconsistent, and
/// ignore the status broadcast list.
fn accepts(chat_jid: &str, sender_jid: &str) -> bool {
    !chat_jid.is_empty() && chat_jid == sender_jid && chat_jid != STATUS_BROADCAST
}

#[napi(object)]
pub struct NativeWhatsAppBotOptions {
    pub session_dir: String,
    pub device_name: Option<String>,
    pub receive_images: Option<bool>,
    pub print_qr: Option<bool>,
}

#[napi(object)]
pub struct NativeBotMedia {
    pub bytes: Buffer,
    pub filename: String,
    pub mime_type: String,
    pub caption: Option<String>,
}

#[napi(object)]
pub struct NativeBotGroup {
    pub jid: String,
    pub name: String,
}

#[napi(object, object_from_js = false)]
pub struct NativeBotMessage {
    pub chat_jid: String,
    pub participant_jid: Option<String>,
    pub from_me: bool,
    pub sender_jid: String,
    pub message_id: String,
    pub quoted_message_id: Option<String>,
    pub text: String,
    pub sender_name: Option<String>,
    pub images: Vec<NativeBotImage>,
}

/// `kind` is `status`, `qr` or `message`.
#[napi(object, object_from_js = false)]
pub struct NativeBotEvent {
    pub generation: u32,
    pub kind: String,
    pub status: Option<String>,
    pub qr: Option<String>,
    pub message: Option<NativeBotMessage>,
}

type Callback =
    ThreadsafeFunction<NativeBotEvent, Promise<()>, NativeBotEvent, napi::Status, false, true>;

struct Shared {
    epoch: AtomicU32,
    closed: AtomicBool,
    status: Mutex<&'static str>,
    last_qr: Mutex<Option<String>>,
    last_error: Mutex<Option<String>>,
    connector: Mutex<Option<Arc<WhatsAppConnector>>>,
    requests: Arc<Requests>,
    callback: Callback,
    receive_images: bool,
}

impl Shared {
    fn event(&self, kind: &str) -> NativeBotEvent {
        NativeBotEvent {
            generation: self.epoch.load(Ordering::Acquire),
            kind: kind.into(),
            status: None,
            qr: None,
            message: None,
        }
    }

    fn set_status(&self, status: &'static str) {
        *self.status.lock().unwrap() = status;
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        self.callback.call(
            NativeBotEvent {
                status: Some(status.into()),
                ..self.event("status")
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }

    fn current_status(&self) -> &'static str {
        *self.status.lock().unwrap()
    }

    /// Revoke everything the current epoch started.
    fn revoke(&self, keep: Option<u32>) {
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.requests.cancel_all(keep);
    }
}

struct Observer {
    shared: Arc<Shared>,
    epoch: u32,
}

impl Observer {
    fn active(&self) -> bool {
        self.shared.epoch.load(Ordering::Acquire) == self.epoch
            && !self.shared.closed.load(Ordering::Acquire)
    }
}

#[async_trait]
impl ConnectorObserver for Observer {
    async fn on_message(&self, message: InboundWAMessage) {
        if !self.active() || !accepts(&message.chat_jid, &message.sender_jid) {
            return;
        }
        let images: Vec<InboundImage> = if self.shared.receive_images {
            message.images
        } else {
            Vec::new()
        };
        if message.text.is_empty() && images.is_empty() {
            return;
        }
        let event = NativeBotEvent {
            message: Some(NativeBotMessage {
                chat_jid: message.chat_jid,
                participant_jid: message.participant_jid,
                from_me: message.from_me,
                sender_jid: message.sender_jid,
                message_id: message.message_id,
                quoted_message_id: message.quoted_message_id,
                text: message.text,
                sender_name: message.sender_name,
                images: images
                    .into_iter()
                    .map(|image| NativeBotImage {
                        image,
                        requests: self.shared.requests.clone(),
                    })
                    .collect(),
            }),
            ..self.shared.event("message")
        };
        // Wait for the host's handler so inbound messages apply back-pressure.
        if let Ok(promise) = self.shared.callback.call_async_catch(event).await {
            let _ = promise.await;
        }
    }

    fn on_qr(&self, qr: &str) {
        if !self.active() {
            return;
        }
        *self.shared.last_qr.lock().unwrap() = Some(qr.into());
        *self.shared.last_error.lock().unwrap() = None;
        self.shared.set_status("qr-pending");
        // A status observer may have stopped or restarted the bot.
        if self.active() {
            self.shared.callback.call(
                NativeBotEvent {
                    qr: Some(qr.into()),
                    ..self.shared.event("qr")
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }
    }

    fn on_status_change(&self, status: ConnectorStatus) {
        if !self.active() {
            return;
        }
        if matches!(
            status,
            ConnectorStatus::Connected | ConnectorStatus::Disconnected
        ) {
            *self.shared.last_qr.lock().unwrap() = None;
        }
        if status == ConnectorStatus::Connected {
            *self.shared.last_error.lock().unwrap() = None;
        }
        self.shared.set_status(bot_status(status));
    }

    fn on_error(&self, error: WhatsAppError) {
        if self.active() {
            *self.shared.last_error.lock().unwrap() = Some(error.to_string());
        }
    }
}

/// A lazily downloaded inbound image.
#[napi]
pub struct NativeBotImage {
    image: InboundImage,
    requests: Arc<Requests>,
}

#[napi]
impl NativeBotImage {
    #[napi(getter)]
    pub fn mime_type(&self) -> String {
        self.image.mime_type.clone()
    }

    #[napi]
    pub fn download<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        max_bytes: u32,
        timeout_ms: Option<u32>,
    ) -> Result<PromiseRaw<'env, Buffer>> {
        if max_bytes == 0 || timeout_ms == Some(0) {
            return Err(error(MessagingError::new(ErrorCode::Invalid)));
        }
        let pending = Pending::new(self.requests.clone(), request_id)?;
        let image = self.image.clone();
        env.spawn_future(async move {
            let timeout =
                Duration::from_millis(u64::from(timeout_ms.unwrap_or(30_000).min(30_000)));
            let cancel = CancellationToken::new();
            let _guard = cancel.clone().drop_guard();
            let bytes = pending
                .run(false, image.download(max_bytes as usize, timeout, cancel))
                .await?;
            Ok(Buffer::from(bytes))
        })
    }

    #[napi]
    pub fn cancel(&self, request_id: u32) {
        self.requests.cancel(request_id);
    }
}

fn media_error(code: &str) -> Error {
    Error::from_reason(format!("[whatsapp-media]{code}"))
}

#[napi]
pub struct NativeWhatsAppBot {
    shared: Arc<Shared>,
    options: ConnectorOptions,
    lifecycle: Arc<tokio::sync::Mutex<()>>,
}

#[napi]
impl NativeWhatsAppBot {
    #[napi(constructor)]
    pub fn new(
        options: NativeWhatsAppBotOptions,
        callback: Function<'_, NativeBotEvent, Promise<()>>,
    ) -> Result<Self> {
        if options.session_dir.trim().is_empty() {
            return Err(error(MessagingError::new(ErrorCode::Configuration)));
        }
        let callback = callback
            .build_threadsafe_function()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let mut config = ConnectorOptions::new(
            options.session_dir,
            options.device_name.unwrap_or_else(|| "CoC".into()),
        );
        config.receive_images = options.receive_images.unwrap_or(false);
        config.print_qr = options.print_qr.unwrap_or(true);
        Ok(Self {
            shared: Arc::new(Shared {
                epoch: AtomicU32::new(0),
                closed: AtomicBool::new(false),
                status: Mutex::new("disconnected"),
                last_qr: Mutex::default(),
                last_error: Mutex::default(),
                connector: Mutex::default(),
                requests: Arc::default(),
                callback,
                receive_images: config.receive_images,
            }),
            options: config,
            lifecycle: Arc::default(),
        })
    }

    /// Bumped by every start and stop; events from older values are stale.
    #[napi(getter)]
    pub fn generation(&self) -> u32 {
        self.shared.epoch.load(Ordering::Acquire)
    }

    /// `disconnected`, `connecting`, `qr-pending`, `connected` or `creating-group`.
    #[napi]
    pub fn get_native_status(&self) -> String {
        self.shared.current_status().into()
    }

    /// The shared connector vocabulary: `qr-pending` is `pairing`, `creating-group` is `busy`.
    #[napi]
    pub fn get_status(&self) -> String {
        connector_status(self.shared.current_status()).into()
    }

    #[napi]
    pub fn is_connected(&self) -> bool {
        self.shared.current_status() == "connected"
    }

    #[napi]
    pub fn get_last_qr(&self) -> Option<String> {
        self.shared.last_qr.lock().unwrap().clone()
    }

    #[napi]
    pub fn get_last_error(&self) -> Option<String> {
        self.shared.last_error.lock().unwrap().clone()
    }

    #[napi]
    pub fn get_mirror_account_key(&self) -> Option<String> {
        self.shared
            .connector
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|c| c.get_mirror_account_key())
    }

    /// Revoke callbacks now; open the auth store only after the previous
    /// connector has shut down.
    #[napi]
    pub fn start<'env>(&self, env: &'env Env, request_id: u32) -> Result<PromiseRaw<'env, ()>> {
        let pending = self.begin(request_id)?;
        let shared = self.shared.clone();
        shared.revoke(Some(request_id));
        let epoch = shared.epoch.load(Ordering::Acquire);
        let previous = shared.connector.lock().unwrap().take();
        *shared.last_qr.lock().unwrap() = None;
        *shared.last_error.lock().unwrap() = None;
        shared.set_status("connecting");
        let options = self.options.clone();
        let lifecycle = self.lifecycle.clone();
        env.spawn_future(async move {
            let _lock = lifecycle.lock().await;
            if let Some(previous) = previous {
                previous.stop().await;
            }
            if shared.epoch.load(Ordering::Acquire) != epoch
                || shared.closed.load(Ordering::Acquire)
            {
                return Ok(());
            }
            let connector = Arc::new(WhatsAppConnector::new(
                options,
                Arc::new(Observer {
                    shared: shared.clone(),
                    epoch,
                }),
            ));
            *shared.connector.lock().unwrap() = Some(connector.clone());
            let result = pending.run(false, connector.start()).await;
            if let Err(failed) = &result {
                if shared.epoch.load(Ordering::Acquire) == epoch {
                    {
                        let mut slot = shared.connector.lock().unwrap();
                        if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &connector)) {
                            *slot = None;
                        }
                    }
                    *shared.last_error.lock().unwrap() = Some(failed.reason.clone());
                    shared.set_status("disconnected");
                    connector.stop().await;
                }
            }
            result
        })
    }

    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        let shared = self.shared.clone();
        shared.revoke(None);
        let connector = shared.connector.lock().unwrap().take();
        *shared.last_qr.lock().unwrap() = None;
        shared.set_status("disconnected");
        let lifecycle = self.lifecycle.clone();
        env.spawn_future(async move {
            let _lock = lifecycle.lock().await;
            if let Some(connector) = connector {
                connector.stop().await;
            }
            Ok(())
        })
    }

    #[napi]
    pub fn send<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        target: String,
        text: String,
        options: Option<SendOptions>,
    ) -> Result<PromiseRaw<'env, String>> {
        let pending = self.begin(request_id)?;
        let connector = self.require()?;
        env.spawn_future(async move {
            pending
                .run(
                    true,
                    connector.send(&target, &text, options.unwrap_or_default()),
                )
                .await
        })
    }

    /// Validates first, then requires a connected bot; throws
    /// `[whatsapp-media]<code>` for either.
    #[napi]
    pub fn send_media<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        target: String,
        media: NativeBotMedia,
        options: Option<SendOptions>,
    ) -> Result<PromiseRaw<'env, String>> {
        let media = WhatsAppOutboundMedia {
            bytes: media.bytes.to_vec(),
            filename: media.filename,
            mime_type: media.mime_type.to_ascii_lowercase(),
            caption: media.caption,
        };
        match validate_whatsapp_media(&media) {
            Ok(()) => {}
            Err(WhatsAppError::SizeLimit) => return Err(media_error("size-limit")),
            Err(_) => return Err(media_error("invalid")),
        }
        let connector = match self.shared.connector.lock().unwrap().clone() {
            Some(connector) if self.shared.current_status() == "connected" => connector,
            _ => return Err(media_error("disconnected")),
        };
        let pending = self.begin(request_id)?;
        env.spawn_future(async move {
            pending
                .run(
                    true,
                    connector.send_media(&target, media, options.unwrap_or_default()),
                )
                .await
        })
    }

    #[napi]
    pub fn react<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        jid: String,
        message_id: String,
        emoji: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        let pending = self.begin(request_id)?;
        let connector = self.require()?;
        env.spawn_future(async move {
            pending
                .run(true, connector.react(&jid, &message_id, &emoji))
                .await
        })
    }

    #[napi]
    pub fn list_groups<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<NativeBotGroup>>> {
        let pending = self.begin(request_id)?;
        let connector = self.require()?;
        env.spawn_future(async move {
            let groups = pending.run(false, connector.list_groups()).await?;
            Ok(groups
                .into_iter()
                .map(|g| NativeBotGroup {
                    jid: g.jid,
                    name: g.name,
                })
                .collect())
        })
    }

    #[napi]
    pub fn list_targets<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<MessagingTarget>>> {
        let pending = self.begin(request_id)?;
        let connector = self.require()?;
        env.spawn_future(async move { pending.run(false, connector.list_targets()).await })
    }

    #[napi]
    pub fn create_group<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        name: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let pending = self.begin(request_id)?;
        let connector = self.require()?;
        env.spawn_future(async move { pending.run(true, connector.create_group(&name)).await })
    }

    #[napi]
    pub fn cancel(&self, request_id: u32) {
        self.shared.requests.cancel(request_id);
    }

    #[napi]
    pub fn dispose(&self) {
        if self.shared.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.shared.revoke(None);
        let connector = self.shared.connector.lock().unwrap().take();
        let lifecycle = self.lifecycle.clone();
        if let Some(connector) = connector {
            napi::bindgen_prelude::spawn(async move {
                let _lock = lifecycle.lock().await;
                connector.stop().await;
            });
        }
    }
}

impl NativeWhatsAppBot {
    fn begin(&self, id: u32) -> Result<Pending> {
        if self.shared.closed.load(Ordering::Acquire) {
            return Err(error(MessagingError::new(ErrorCode::Closed)));
        }
        Pending::new(self.shared.requests.clone(), id)
    }

    fn require(&self) -> Result<Arc<WhatsAppConnector>> {
        self.shared
            .connector
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| error(failure(WhatsAppError::Disconnected, false)))
    }
}

impl Drop for NativeWhatsAppBot {
    fn drop(&mut self) {
        self.dispose();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_vocabulary() {
        assert_eq!(bot_status(ConnectorStatus::QrPending), "qr-pending");
        assert_eq!(bot_status(ConnectorStatus::CreatingGroup), "creating-group");
        assert_eq!(connector_status("qr-pending"), "pairing");
        assert_eq!(connector_status("creating-group"), "busy");
        assert_eq!(connector_status("connected"), "connected");
    }

    #[test]
    fn inbound_evidence_fails_closed() {
        assert!(accepts("1@s.whatsapp.net", "1@s.whatsapp.net"));
        assert!(!accepts("", ""));
        assert!(!accepts("1@s.whatsapp.net", "2@s.whatsapp.net"));
        assert!(!accepts(STATUS_BROADCAST, STATUS_BROADCAST));
    }
}
