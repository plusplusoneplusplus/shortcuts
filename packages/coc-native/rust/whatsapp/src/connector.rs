use crate::media::{is_raster, InboundImage};
use crate::*;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::future::Future;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex as StdMutex, RwLock};
use std::time::Duration;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;
use whatsapp_rust::bot::{Bot as SdkBot, BotHandle as SdkBotHandle};
use whatsapp_rust::download::MediaType;
use whatsapp_rust::futures::FutureExt;
use whatsapp_rust::proto_helpers::{MessageBuilderExt, MessageExt};
use whatsapp_rust::types::{
    events::{Event, EventKind},
    message::MessageInfo,
};
use whatsapp_rust::upload::UploadOptions;
use whatsapp_rust::wacore::{iq::groups::GroupCreateOptions, store::DevicePropsOverride};
use whatsapp_rust::waproto::whatsapp as wa;
use whatsapp_rust::{Client, Jid};
use whatsapp_rust_sqlite_storage::SqliteStore;

const RECENT_MESSAGE_LIMIT: usize = 500;
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Default)]
struct Snapshot {
    status: ConnectorStatus,
    qr: Option<String>,
    error: Option<String>,
    account_key: Option<String>,
    recent: VecDeque<CachedMessage>,
}

struct CachedMessage {
    chat: String,
    id: String,
    sender: String,
    from_me: bool,
    programmatic: bool,
    body: wa::Message,
}

struct Run {
    state: StdMutex<Snapshot>,
    observer: Arc<dyn ConnectorObserver>,
    cancel: CancellationToken,
    receive_images: bool,
    print_qr: bool,
}

impl Run {
    fn new(options: &ConnectorOptions, observer: Arc<dyn ConnectorObserver>) -> Self {
        Self {
            state: StdMutex::new(Snapshot::default()),
            observer,
            cancel: CancellationToken::new(),
            receive_images: options.receive_images,
            print_qr: options.print_qr,
        }
    }

    fn status(&self, status: ConnectorStatus) {
        let mut state = self.state.lock().unwrap();
        if self.cancel.is_cancelled() {
            return;
        }
        state.status = status;
        drop(state);
        self.notify_status(status);
    }

    fn notify_status(&self, status: ConnectorStatus) {
        let _ = catch_unwind(AssertUnwindSafe(|| self.observer.on_status_change(status)));
    }

    fn disconnect(&self) {
        self.cancel.cancel();
        {
            let mut state = self.state.lock().unwrap();
            state.status = ConnectorStatus::Disconnected;
            state.qr = None;
            state.account_key = None;
        }
        self.notify_status(ConnectorStatus::Disconnected);
    }

    fn remember(&self, message: CachedMessage) {
        let mut state = self.state.lock().unwrap();
        state.recent.retain(|m| m.chat != message.chat || m.id != message.id);
        state.recent.push_back(message);
        if state.recent.len() > RECENT_MESSAGE_LIMIT {
            state.recent.pop_front();
        }
    }

    fn quote(&self, chat: &str, options: &SendOptions, own_jid: &str) -> Option<wa::ContextInfo> {
        let id = options.reply_to_id.as_ref()?;
        let state = self.state.lock().unwrap();
        let cached = state.recent.iter().find(|m| m.chat == chat && &m.id == id);
        Some(wa::ContextInfo {
            stanza_id: Some(id.clone()),
            participant: Some(cached.map(|m| m.sender.as_str()).unwrap_or(own_jid).into()),
            quoted_message: cached.map(|m| *m.body.prepare_for_quote()).unwrap_or_default().into(),
            ..Default::default()
        })
    }

    fn ingest(&self, message: &wa::Message, info: &MessageInfo) -> Option<InboundWAMessage> {
        if self.cancel.is_cancelled() {
            return None;
        }
        let chat = info.source.chat.to_string();
        if chat == "status@broadcast" {
            return None;
        }
        if info.source.is_from_me
            && self
                .state
                .lock()
                .unwrap()
                .recent
                .iter()
                .any(|m| m.chat == chat && m.id == info.id && m.programmatic)
        {
            return None;
        }
        let body = if self.receive_images { message.get_base_message() } else { message };
        let image = self.receive_images.then(|| body.image_message.as_option()).flatten();
        let text = body
            .conversation
            .as_deref()
            .or_else(|| body.extended_text_message.as_option().and_then(|m| m.text.as_deref()))
            .or_else(|| image.and_then(|m| m.caption.as_deref()))
            .unwrap_or("");
        if text.is_empty() && image.is_none() {
            return None;
        }
        let context = body
            .extended_text_message
            .as_option()
            .and_then(|m| m.context_info.as_option())
            .or_else(|| image.and_then(|m| m.context_info.as_option()));
        self.remember(CachedMessage {
            chat: chat.clone(),
            id: info.id.clone(),
            sender: info.source.sender.to_string(),
            from_me: info.source.is_from_me,
            programmatic: false,
            body: body.clone(),
        });
        Some(InboundWAMessage {
            chat_jid: chat.clone(),
            sender_jid: chat,
            participant_jid: info.source.is_group.then(|| info.source.sender.to_string()),
            from_me: info.source.is_from_me,
            message_id: info.id.clone(),
            quoted_message_id: context.and_then(|c| c.stanza_id.clone()),
            text: text.into(),
            sender_name: (!info.push_name.is_empty()).then(|| info.push_name.clone()),
            images: image
                .map(|i| InboundImage::new(i.clone(), self.cancel.clone()))
                .into_iter()
                .collect(),
        })
    }

    async fn event(&self, event: &Event, client: &Client) {
        if self.cancel.is_cancelled() {
            return;
        }
        match event {
            Event::Connected(_) => {
                let mut state = self.state.lock().unwrap();
                if self.cancel.is_cancelled() {
                    return;
                }
                state.qr = None;
                state.error = None;
                state.account_key = client.pn().map(|jid| account_key(&jid));
                drop(state);
                self.status(ConnectorStatus::Connected);
            }
            Event::PairingQrCode(qr) => {
                {
                    let mut state = self.state.lock().unwrap();
                    if self.cancel.is_cancelled() {
                        return;
                    }
                    state.qr = Some(qr.code.clone());
                    state.error = None;
                }
                self.status(ConnectorStatus::QrPending);
                if self.print_qr {
                    if let Ok(code) = qrcode::QrCode::new(qr.code.as_bytes()) {
                        println!("{}", code.render::<qrcode::render::unicode::Dense1x2>().build());
                    }
                }
                let _ = catch_unwind(AssertUnwindSafe(|| self.observer.on_qr(&qr.code)));
            }
            Event::Disconnected(_) => self.status(ConnectorStatus::Connecting),
            Event::LoggedOut(_) | Event::PairingQrCodesExhausted(_) | Event::ClientOutdated(_) => {
                self.cancel.cancel();
                let mut state = self.state.lock().unwrap();
                state.status = ConnectorStatus::Disconnected;
                state.qr = None;
                state.account_key = None;
                state.error =
                    Some("WhatsApp disconnected; pairing or an SDK update may be required".into());
                drop(state);
                self.notify_status(ConnectorStatus::Disconnected);
                let _ = catch_unwind(AssertUnwindSafe(|| {
                    self.observer.on_error(WhatsAppError::Disconnected)
                }));
            }
            Event::ConnectFailure(_) | Event::PairError(_) | Event::StreamError(_) => {
                self.state.lock().unwrap().error = Some("WhatsApp connection failed".into());
                let _ =
                    catch_unwind(AssertUnwindSafe(|| self.observer.on_error(WhatsAppError::Start)));
            }
            Event::Messages(_) => {
                for inbound in event.messages() {
                    if let Some(message) = self.ingest(&inbound.message, &inbound.info) {
                        tokio::select! {
                            biased;
                            _ = self.cancel.cancelled() => break,
                            _ = AssertUnwindSafe(async { self.observer.on_message(message).await }).catch_unwind() => {},
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

struct Running {
    handle: SdkBotHandle,
    run: Arc<Run>,
}

/// Standalone WhatsApp messaging connector. Call stop before drop
/// to flush credentials. Dropping aborts the SDK handle and cancels callbacks.
/// No application writes are retried after failure or uncertain delivery.
pub struct WhatsAppConnector {
    options: ConnectorOptions,
    observer: Arc<dyn ConnectorObserver>,
    current: RwLock<Arc<Run>>,
    lifecycle: Mutex<Option<Running>>,
}

impl WhatsAppConnector {
    pub const PROVIDER: &'static str = "whatsapp";

    pub fn new(options: ConnectorOptions, observer: Arc<dyn ConnectorObserver>) -> Self {
        let run = Arc::new(Run::new(&options, observer.clone()));
        Self { options, observer, current: RwLock::new(run), lifecycle: Mutex::new(None) }
    }

    fn run(&self) -> Arc<Run> {
        self.current.read().unwrap().clone()
    }

    /// Initializes storage and starts the SDK reconnect loop; pairing and
    /// connected status arrive asynchronously through the observer.
    pub async fn start(&self) -> Result<(), WhatsAppError> {
        let mut lifecycle = self.lifecycle.lock().await;
        if let Some(old) = lifecycle.take() {
            shutdown(old).await;
        }
        let run = Arc::new(Run::new(&self.options, self.observer.clone()));
        *self.current.write().unwrap() = run.clone();
        run.status(ConnectorStatus::Connecting);
        let result = self.build(run.clone()).await;
        match result {
            Ok(connector) => {
                *lifecycle = Some(Running { handle: connector.spawn(), run });
                Ok(())
            }
            Err(error) => {
                run.state.lock().unwrap().error = Some(error.to_string());
                run.status(ConnectorStatus::Disconnected);
                Err(error)
            }
        }
    }

    async fn build(&self, run: Arc<Run>) -> Result<SdkBot, WhatsAppError> {
        let path = &self.options.session_dir;
        tokio::fs::create_dir_all(path).await.map_err(|_| WhatsAppError::Storage)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|_| WhatsAppError::Storage)?;
        }
        let database = path.join("whatsapp.db");
        let backend = SqliteStore::new(database.to_str().ok_or(WhatsAppError::Storage)?)
            .await
            .map_err(|_| WhatsAppError::Storage)?;
        SdkBot::builder()
            .with_backend(backend)
            .with_http_client(crate::media::http_client((WHATSAPP_MEDIA_MAX_BYTES + 26) as u64))
            .with_device_props(DevicePropsOverride::new().with_os(&self.options.device_name))
            .skip_history_sync()
            .on_event_for(
                &[
                    EventKind::Connected,
                    EventKind::Disconnected,
                    EventKind::LoggedOut,
                    EventKind::PairingQrCode,
                    EventKind::PairingQrCodesExhausted,
                    EventKind::ClientOutdated,
                    EventKind::ConnectFailure,
                    EventKind::PairError,
                    EventKind::StreamError,
                    EventKind::Messages,
                ],
                move |event, client| {
                    let run = run.clone();
                    async move {
                        run.event(&event, &client).await;
                    }
                },
            )
            .build()
            .await
            .map_err(|_| WhatsAppError::Start)
    }

    pub async fn stop(&self) {
        let mut lifecycle = self.lifecycle.lock().await;
        if let Some(running) = lifecycle.take() {
            shutdown(running).await;
        } else {
            self.run().disconnect();
        }
    }

    async fn connection(&self) -> Result<(Arc<Client>, Arc<Run>), WhatsAppError> {
        let lifecycle = self.lifecycle.lock().await;
        let running = lifecycle.as_ref().ok_or(WhatsAppError::Disconnected)?;
        if running.run.cancel.is_cancelled()
            || !matches!(
                running.run.state.lock().unwrap().status,
                ConnectorStatus::Connected | ConnectorStatus::CreatingGroup
            )
        {
            return Err(WhatsAppError::Disconnected);
        }
        Ok((running.handle.client(), running.run.clone()))
    }

    pub fn is_connected(&self) -> bool {
        self.get_native_status() == ConnectorStatus::Connected
    }
    pub fn get_native_status(&self) -> ConnectorStatus {
        self.run().state.lock().unwrap().status
    }
    pub fn get_status(&self) -> &'static str {
        self.get_native_status().connector_status()
    }
    pub fn get_last_qr(&self) -> Option<String> {
        self.run().state.lock().unwrap().qr.clone()
    }
    pub fn get_last_error(&self) -> Option<String> {
        self.run().state.lock().unwrap().error.clone()
    }
    pub fn get_mirror_account_key(&self) -> Option<String> {
        self.run().state.lock().unwrap().account_key.clone()
    }

    pub async fn send(
        &self,
        jid: &str,
        text: &str,
        options: SendOptions,
    ) -> Result<String, WhatsAppError> {
        let to = parse_jid(jid)?;
        let (client, run) = self.connection().await?;
        let own = client.pn().map(|j| j.to_string()).unwrap_or_default();
        let message = match run.quote(jid, &options, &own) {
            Some(context) => wa::Message::text_with_context(text, context),
            None => wa::Message::text(text),
        };
        dispatch(&client, &run, &to, message, WRITE_TIMEOUT).await
    }

    pub async fn send_media(
        &self,
        jid: &str,
        media: WhatsAppOutboundMedia,
        options: SendOptions,
    ) -> Result<String, WhatsAppError> {
        validate_whatsapp_media(&media)?;
        let to = parse_jid(jid)?;
        let (client, run) = self.connection().await?;
        bounded(&run.cancel, WRITE_TIMEOUT, WhatsAppError::Send, async {
            let mime = media.mime_type.to_ascii_lowercase();
            let raster = is_raster(&mime);
            let upload = client
                .upload(
                    media.bytes,
                    if raster { MediaType::Image } else { MediaType::Document },
                    UploadOptions::default(),
                )
                .await?;
            let own = client.pn().map(|j| j.to_string()).unwrap_or_default();
            let context = run.quote(jid, &options, &own).map(Into::into).unwrap_or_default();
            let message = if raster {
                wa::Message {
                    image_message: wa::message::ImageMessage {
                        url: Some(upload.url),
                        direct_path: Some(upload.direct_path),
                        media_key: Some(upload.media_key.to_vec()),
                        file_sha256: Some(upload.file_sha256.to_vec()),
                        file_enc_sha256: Some(upload.file_enc_sha256.to_vec()),
                        file_length: Some(upload.file_length),
                        media_key_timestamp: Some(upload.media_key_timestamp),
                        mimetype: Some(mime),
                        caption: media.caption,
                        context_info: context,
                        ..Default::default()
                    }
                    .into(),
                    ..Default::default()
                }
            } else {
                wa::Message {
                    document_message: wa::message::DocumentMessage {
                        url: Some(upload.url),
                        direct_path: Some(upload.direct_path),
                        media_key: Some(upload.media_key.to_vec()),
                        file_sha256: Some(upload.file_sha256.to_vec()),
                        file_enc_sha256: Some(upload.file_enc_sha256.to_vec()),
                        file_length: Some(upload.file_length),
                        media_key_timestamp: Some(upload.media_key_timestamp),
                        mimetype: Some(mime),
                        file_name: Some(media.filename),
                        caption: media.caption,
                        context_info: context,
                        ..Default::default()
                    }
                    .into(),
                    ..Default::default()
                }
            };
            // The outer deadline covers upload and dispatch together.
            dispatch(&client, &run, &to, message, WRITE_TIMEOUT)
                .await
                .map_err(whatsapp_rust::anyhow::Error::from)
        })
        .await
    }

    pub async fn react(
        &self,
        chat_jid: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<(), WhatsAppError> {
        if message_id.is_empty() {
            return Err(WhatsAppError::Invalid);
        }
        let to = parse_jid(chat_jid)?;
        let (client, run) = self.connection().await?;
        let key = {
            let state = run.state.lock().unwrap();
            let cached = state.recent.iter().find(|m| m.chat == chat_jid && m.id == message_id);
            wa::MessageKey {
                remote_jid: Some(chat_jid.into()),
                id: Some(message_id.into()),
                from_me: Some(cached.is_none_or(|m| m.from_me)),
                participant: cached
                    .filter(|_| chat_jid.ends_with("@g.us"))
                    .map(|m| m.sender.clone()),
            }
        };
        bounded(
            &run.cancel,
            Duration::from_secs(5),
            WhatsAppError::Send,
            client.send_reaction(&to, key, emoji),
        )
        .await?;
        Ok(())
    }

    pub async fn list_groups(&self) -> Result<Vec<WhatsAppGroup>, WhatsAppError> {
        let (client, run) = self.connection().await?;
        let groups = bounded(&run.cancel, WRITE_TIMEOUT, WhatsAppError::Groups, async {
            client.groups().get_participating().await
        })
        .await?;
        Ok(groups
            .into_iter()
            .map(|(jid, metadata)| {
                let jid = jid.to_string();
                WhatsAppGroup {
                    name: if metadata.subject.is_empty() { jid.clone() } else { metadata.subject },
                    jid,
                }
            })
            .collect())
    }

    pub async fn list_targets(&self) -> Result<Vec<MessagingTarget>, WhatsAppError> {
        Ok(self
            .list_groups()
            .await?
            .into_iter()
            .map(|g| MessagingTarget { id: g.jid, name: g.name })
            .collect())
    }

    pub async fn resolve_target(&self, name: &str) -> Result<String, WhatsAppError> {
        self.create_group(name).await
    }

    pub async fn create_group(&self, name: &str) -> Result<String, WhatsAppError> {
        if name.trim().is_empty() {
            return Err(WhatsAppError::Invalid);
        }
        let (client, run) = self.connection().await?;
        run.status(ConnectorStatus::CreatingGroup);
        let _restore = GroupStatusGuard(run.clone());
        let result = bounded(&run.cancel, WRITE_TIMEOUT, WhatsAppError::Send, async {
            client.groups().create_group(GroupCreateOptions::new(name)).await
        })
        .await?;
        Ok(result.metadata.id.to_string())
    }
}

impl Drop for WhatsAppConnector {
    fn drop(&mut self) {
        self.run().cancel.cancel();
    }
}

struct GroupStatusGuard(Arc<Run>);
impl Drop for GroupStatusGuard {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        if !self.0.cancel.is_cancelled() && state.status == ConnectorStatus::CreatingGroup {
            state.status = ConnectorStatus::Connected;
            drop(state);
            self.0.notify_status(ConnectorStatus::Connected);
        }
    }
}

async fn shutdown(running: Running) {
    running.run.disconnect();
    // SDK shutdown flushes auth and cancels its reconnect loop. Bound a stalled
    // shutdown; dropping the consumed handle aborts the SDK task on timeout.
    let _ = tokio::time::timeout(WRITE_TIMEOUT, running.handle.shutdown()).await;
}

async fn bounded<T, E, F: Future<Output = Result<T, E>>>(
    cancel: &CancellationToken,
    timeout: Duration,
    error: WhatsAppError,
    future: F,
) -> Result<T, WhatsAppError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(WhatsAppError::Cancelled),
        result = tokio::time::timeout(timeout, future) => {
            if cancel.is_cancelled() { return Err(WhatsAppError::Cancelled); }
            result.map_err(|_| WhatsAppError::Timeout)?.map_err(|_| error)
        }
    }
}

async fn dispatch(
    client: &Client,
    run: &Run,
    to: &Jid,
    message: wa::Message,
    timeout: Duration,
) -> Result<String, WhatsAppError> {
    let id = client.generate_message_id();
    // Register before dispatch so a fast own echo cannot enter command routing.
    run.remember(CachedMessage {
        chat: to.to_string(),
        id: id.clone(),
        sender: client.pn().map(|j| j.to_string()).unwrap_or_default(),
        from_me: true,
        programmatic: true,
        body: message.clone(),
    });
    let result = bounded(
        &run.cancel,
        timeout,
        WhatsAppError::Send,
        client.send_message_with_options(
            to.clone(),
            message,
            whatsapp_rust::SendOptions::default().with_message_id(&id),
        ),
    )
    .await?;
    if result.message_id.is_empty() {
        return Err(WhatsAppError::Send);
    }
    Ok(result.message_id)
}

fn parse_jid(value: &str) -> Result<Jid, WhatsAppError> {
    if !value.contains('@') || value.chars().any(char::is_whitespace) {
        return Err(WhatsAppError::Invalid);
    }
    value.parse().map_err(|_| WhatsAppError::Invalid)
}

fn account_key(jid: &Jid) -> String {
    // Jid::to_non_ad removes the paired-device suffix, keeping account identity.
    format!("{:x}", Sha256::digest(jid.to_non_ad().to_string().as_bytes()))
}

#[cfg(test)]
#[path = "connector_tests.rs"]
mod tests;
