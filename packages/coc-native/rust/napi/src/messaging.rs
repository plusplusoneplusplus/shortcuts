use messaging_connector::{
    async_trait, CancellationToken, ConnectorStatus as MessagingConnectorStatus, Delivery,
    ErrorCode, ImageDownloadOptions, InboundMessage, MessagingConnector, MessagingError,
    MessagingError as MessagingFailure, MessagingObserver, MessagingTarget, OutboundMedia,
    PairingChallenge as MessagingPairingChallenge, SendOptions as MessagingSendOptions,
};
use napi::{
    bindgen_prelude::{Buffer, Function, Promise, PromiseRaw},
    threadsafe_function::ThreadsafeFunction,
    Env, Error, Result,
};
use napi_derive::napi;
use std::{
    collections::HashMap,
    future::Future,
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

fn error(value: MessagingError) -> Error {
    // Serialize only the allowlisted neutral DTO, never a provider error source.
    Error::from_reason(format!("[messaging]{}", serde_json::to_string(&value.safe()).unwrap()))
}

#[napi(object)]
pub struct NativeWhatsAppConnectorOptions {
    pub session_dir: String,
    pub device_name: Option<String>,
    pub receive_images: Option<bool>,
    pub print_qr: Option<bool>,
}

#[napi(object)]
pub struct MessagingOutboundMedia {
    pub bytes: Buffer,
    pub filename: String,
    pub mime_type: String,
    pub caption: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct NativeMessagingMessage {
    pub conversation_id: String,
    pub message_id: String,
    pub reply_to_id: Option<String>,
    pub text: String,
    pub sender_name: Option<String>,
    pub sender_id: Option<String>,
    pub images: Vec<NativeMessagingImage>,
    /// Provider metadata serialized as JSON; never media keys or credentials.
    pub raw_json: Option<String>,
}

#[napi(object, object_from_js = false)]
pub struct NativeMessagingEvent {
    pub generation: u32,
    pub kind: String,
    pub message: Option<NativeMessagingMessage>,
    pub status: Option<MessagingConnectorStatus>,
    pub pairing: Option<MessagingPairingChallenge>,
    pub error: Option<MessagingFailure>,
}

type Callback = ThreadsafeFunction<
    NativeMessagingEvent,
    Promise<()>,
    NativeMessagingEvent,
    napi::Status,
    false,
    true,
>;

struct Observer {
    callback: Arc<Callback>,
    lifetime: Arc<Lifetime>,
}
impl Observer {
    async fn deliver(&self, mut event: NativeMessagingEvent) {
        if self.lifetime.closed.load(Ordering::Acquire)
            || !self.lifetime.events_enabled.load(Ordering::Acquire)
        {
            return;
        }
        event.generation = self.lifetime.generation.load(Ordering::Acquire);
        let cancel = self.lifetime.events.lock().unwrap().clone();
        tokio::select! {
            biased;
            _ = cancel.cancelled() => {},
            _ = async { if let Ok(promise) = self.callback.call_async_catch(event).await { let _ = promise.await; } } => {},
        }
    }
    fn emit(
        &self,
        kind: &str,
        status: Option<MessagingConnectorStatus>,
        pairing: Option<MessagingPairingChallenge>,
        failure: Option<MessagingError>,
    ) {
        if self.lifetime.closed.load(Ordering::Acquire)
            || !self.lifetime.events_enabled.load(Ordering::Acquire)
        {
            return;
        }
        let event = NativeMessagingEvent {
            generation: self.lifetime.generation.load(Ordering::Acquire),
            kind: kind.into(),
            message: None,
            status,
            pairing,
            error: failure,
        };
        let callback = self.callback.clone();
        let token = self.lifetime.events.lock().unwrap().clone();
        napi::bindgen_prelude::spawn(async move {
            tokio::select! {
                biased;
                _ = token.cancelled() => {},
                _ = async { if let Ok(promise) = callback.call_async_catch(event).await { let _ = promise.await; } } => {},
            }
        });
    }
}

#[async_trait]
impl MessagingObserver for Observer {
    async fn on_message(&self, value: InboundMessage) {
        let lifetime = self.lifetime.events.lock().unwrap().clone();
        self.deliver(NativeMessagingEvent {
            generation: 0,
            kind: "message".into(),
            status: None,
            pairing: None,
            error: None,
            message: Some(NativeMessagingMessage {
                conversation_id: value.conversation_id,
                message_id: value.message_id,
                reply_to_id: value.reply_to_id,
                text: value.text,
                sender_name: value.sender_name,
                sender_id: value.sender_id,
                images: value
                    .images
                    .into_iter()
                    .map(|image| NativeMessagingImage {
                        image,
                        lifetime: lifetime.clone(),
                        requests: Arc::default(),
                    })
                    .collect(),
                raw_json: value.raw.map(|raw| serde_json::to_string(&raw).unwrap()),
            }),
        })
        .await;
    }
    fn on_status_change(&self, status: MessagingConnectorStatus) {
        self.emit("status", Some(status), None, None);
    }
    fn on_pairing(&self, pairing: MessagingPairingChallenge) {
        self.emit("pairing", None, Some(pairing), None);
    }
    fn on_error(&self, failure: MessagingError) {
        self.emit("error", None, None, Some(failure.safe()));
    }
}

#[derive(Default)]
struct Lifetime {
    closed: AtomicBool,
    events_enabled: AtomicBool,
    generation: AtomicU32,
    events: Mutex<CancellationToken>,
    requests: Arc<Requests>,
}

impl Lifetime {
    fn revoke(&self, keep: Option<u32>) {
        self.events_enabled.store(false, Ordering::Release);
        self.generation.fetch_add(1, Ordering::AcqRel);
        let mut events = self.events.lock().unwrap();
        events.cancel();
        *events = CancellationToken::new();
        for (id, token) in self.requests.pending.lock().unwrap().iter() {
            if Some(*id) != keep {
                token.cancel();
            }
        }
    }
}

#[derive(Default)]
struct Requests {
    pending: Mutex<HashMap<u32, CancellationToken>>,
}
struct Pending {
    requests: Arc<Requests>,
    id: u32,
    token: CancellationToken,
}
impl Pending {
    fn new(requests: Arc<Requests>, id: u32) -> Result<Self> {
        let token = CancellationToken::new();
        let mut pending = requests.pending.lock().unwrap();
        if pending.contains_key(&id) || pending.len() >= 1024 {
            return Err(error(MessagingError::new(ErrorCode::Invalid)));
        }
        pending.insert(id, token.clone());
        drop(pending);
        Ok(Self { requests, id, token })
    }
    async fn run<T>(
        &self,
        write: bool,
        future: impl Future<Output = std::result::Result<T, MessagingError>>,
    ) -> Result<T> {
        let cancelled = || {
            error(MessagingError {
                code: ErrorCode::Cancelled,
                delivery: if write { Delivery::Unknown } else { Delivery::NotAttempted },
                ..MessagingError::new(ErrorCode::Cancelled)
            })
        };
        tokio::select! {
            biased;
            _ = self.token.cancelled() => Err(cancelled()),
            value = future => { if self.token.is_cancelled() { Err(cancelled()) } else { value.map_err(error) } }
        }
    }
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.token.cancel();
        self.requests.pending.lock().unwrap().remove(&self.id);
    }
}

/// A provider-neutral session. The constructor currently selects WhatsApp.
#[napi]
pub struct NativeMessagingConnector {
    connector: Arc<dyn MessagingConnector>,
    lifetime: Arc<Lifetime>,
    lifecycle: Arc<tokio::sync::Mutex<()>>,
}

#[napi]
impl NativeMessagingConnector {
    #[napi(constructor)]
    pub fn new(
        options: NativeWhatsAppConnectorOptions,
        callback: Function<'_, NativeMessagingEvent, Promise<()>>,
    ) -> Result<Self> {
        if options.session_dir.trim().is_empty() {
            return Err(error(MessagingError::new(ErrorCode::Configuration)));
        }
        let lifetime = Arc::new(Lifetime::default());
        let callback = callback
            .build_threadsafe_function()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let observer =
            Arc::new(Observer { callback: Arc::new(callback), lifetime: lifetime.clone() });
        let mut config = whatsapp::ConnectorOptions::new(
            options.session_dir,
            options.device_name.unwrap_or_else(|| "CoC".into()),
        );
        config.receive_images = options.receive_images.unwrap_or(false);
        config.print_qr = options.print_qr.unwrap_or(false);
        Ok(Self {
            connector: Arc::new(whatsapp::WhatsAppConnector::with_messaging_observer(
                config, observer,
            )),
            lifetime,
            lifecycle: Arc::default(),
        })
    }

    #[napi(getter)]
    pub fn provider(&self) -> String {
        self.connector.provider().into()
    }
    #[napi(getter)]
    pub fn generation(&self) -> u32 {
        self.lifetime.generation.load(Ordering::Acquire)
    }
    #[napi]
    pub fn get_status(&self) -> MessagingConnectorStatus {
        if self.lifetime.closed.load(Ordering::Acquire) {
            MessagingConnectorStatus::Disconnected
        } else {
            self.connector.status()
        }
    }
    #[napi]
    pub fn is_connected(&self) -> bool {
        self.get_status() == MessagingConnectorStatus::Connected
    }
    #[napi]
    pub fn get_last_error(&self) -> Option<String> {
        self.connector.last_error()
    }

    /// Opaque paired-account identity, revoked synchronously on stop/disposal.
    #[napi]
    pub fn get_mirror_account_key(&self) -> Option<String> {
        if self.lifetime.closed.load(Ordering::Acquire)
            || !self.lifetime.events_enabled.load(Ordering::Acquire)
        {
            None
        } else {
            self.connector.mirror_account_key()
        }
    }

    #[napi]
    pub fn start<'env>(&self, env: &'env Env, request_id: u32) -> Result<PromiseRaw<'env, ()>> {
        let pending = self.begin(request_id)?;
        self.lifetime.revoke(Some(request_id));
        let connector = self.connector.clone();
        let lifecycle = self.lifecycle.clone();
        let lifetime = self.lifetime.clone();
        let generation = self.generation();
        env.spawn_future(async move {
            let _lock = lifecycle.lock().await;
            if generation != lifetime.generation.load(Ordering::Acquire)
                || lifetime.closed.load(Ordering::Acquire)
                || pending.token.is_cancelled()
            {
                return Err(error(MessagingError::new(ErrorCode::Cancelled)));
            }
            connector.stop().await.map_err(error)?;
            lifetime.events_enabled.store(true, Ordering::Release);
            let result = pending.run(false, connector.start()).await;
            if result.is_err() {
                lifetime.events_enabled.store(false, Ordering::Release);
                lifetime.events.lock().unwrap().cancel();
                let _ = connector.stop().await;
            }
            result
        })
    }

    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.lifetime.revoke(None);
        let connector = self.connector.clone();
        let lifecycle = self.lifecycle.clone();
        let lifetime = self.lifetime.clone();
        let generation = self.generation();
        env.spawn_future(async move {
            let _lock = lifecycle.lock().await;
            if generation != lifetime.generation.load(Ordering::Acquire) {
                return Ok(());
            }
            connector.stop().await.map_err(error)
        })
    }

    #[napi]
    pub fn send<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        target: String,
        text: String,
        options: Option<MessagingSendOptions>,
    ) -> Result<PromiseRaw<'env, String>> {
        let pending = self.begin(request_id)?;
        let connector = self.connector.clone();
        env.spawn_future(async move {
            pending.run(true, connector.send(&target, &text, options.unwrap_or_default())).await
        })
    }
    #[napi]
    pub fn list_targets<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<MessagingTarget>>> {
        let pending = self.begin(request_id)?;
        let connector = self.connector.clone();
        env.spawn_future(async move { pending.run(false, connector.list_targets()).await })
    }
    #[napi]
    pub fn resolve_target<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        spec_json: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let spec = serde_json::from_str(&spec_json)
            .map_err(|_| error(MessagingError::new(ErrorCode::Invalid)))?;
        let pending = self.begin(request_id)?;
        let connector = self.connector.clone();
        env.spawn_future(async move { pending.run(true, connector.resolve_target(spec)).await })
    }
    #[napi]
    pub fn send_media<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        target: String,
        media: MessagingOutboundMedia,
        options: Option<MessagingSendOptions>,
    ) -> Result<PromiseRaw<'env, String>> {
        let media = OutboundMedia {
            bytes: media.bytes.to_vec(),
            filename: media.filename,
            mime_type: media.mime_type,
            caption: media.caption,
        };
        let pending = self.begin(request_id)?;
        let connector = self.connector.clone();
        env.spawn_future(async move {
            pending
                .run(true, connector.send_media(&target, media, options.unwrap_or_default()))
                .await
        })
    }
    #[napi]
    pub fn react<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        target: String,
        message_id: String,
        reaction: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        let pending = self.begin(request_id)?;
        let connector = self.connector.clone();
        env.spawn_future(async move {
            pending.run(true, connector.react(&target, &message_id, &reaction)).await
        })
    }
    #[napi]
    pub fn cancel(&self, request_id: u32) {
        if let Some(token) = self.lifetime.requests.pending.lock().unwrap().get(&request_id) {
            token.cancel();
        }
    }
    #[napi]
    pub fn dispose(&self) {
        if self.lifetime.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        self.lifetime.revoke(None);
        let connector = self.connector.clone();
        let lifecycle = self.lifecycle.clone();
        napi::bindgen_prelude::spawn(async move {
            let _lock = lifecycle.lock().await;
            let _ = connector.stop().await;
        });
    }
}
impl NativeMessagingConnector {
    fn begin(&self, id: u32) -> Result<Pending> {
        if self.lifetime.closed.load(Ordering::Acquire) {
            return Err(error(MessagingError::new(ErrorCode::Closed)));
        }
        Pending::new(self.lifetime.requests.clone(), id)
    }
}
impl Drop for NativeMessagingConnector {
    fn drop(&mut self) {
        self.dispose();
    }
}

#[napi]
pub struct NativeMessagingImage {
    image: messaging_connector::InboundImage,
    lifetime: CancellationToken,
    requests: Arc<Requests>,
}
#[napi]
impl NativeMessagingImage {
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
        let source = self.image.source.clone();
        let lifetime = self.lifetime.clone();
        env.spawn_future(async move {
            let child = lifetime.child_token();
            let _guard = child.clone().drop_guard();
            let options = ImageDownloadOptions {
                max_bytes: max_bytes as usize,
                timeout: Duration::from_millis(timeout_ms.unwrap_or(30_000).min(30_000) as u64),
                cancellation: child.clone(),
            };
            tokio::select! {
                biased;
                _ = lifetime.cancelled() => Err(error(MessagingError::new(ErrorCode::Cancelled))),
                bytes = pending.run(false, source.download(options)) => bytes.map(Buffer::from),
            }
        })
    }
    #[napi]
    pub fn cancel(&self, request_id: u32) {
        if let Some(token) = self.requests.pending.lock().unwrap().get(&request_id) {
            token.cancel();
        }
    }
}
