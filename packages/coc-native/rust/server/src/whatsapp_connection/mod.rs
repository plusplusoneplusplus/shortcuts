//! The WhatsApp connection when this front owns the `whatsapp` store: the
//! linked device, its settings (`messaging/whatsapp/native/config.json`) and
//! its sign-in (`auth/` beside them). The TypeScript twin is coc's
//! `messaging/whatsapp-messaging-manager.ts`. It must not be made for a store
//! owned here; `FrontWhatsApp` takes its place in Node.
//!
//! What happens here is told to Node in order ([`WhatsAppConnection::relay`]):
//! after every change the whole [`State`] as Node shows it, and each inbound
//! message, as long as Node has the commands and the answers. The state also
//! counts how often the connection was reset and made, so Node misses neither
//! when it gets only the newest state. When this process owns the `messaging`
//! store too, it hears the messages itself ([`WhatsAppConnection::hear`]).
//!
//! Message text, pairing codes and account ids are never logged.
//!
//! `tests/fixtures/whatsapp-connection.json` is a script that checks both
//! owners: `tests.rs` here runs it, coc's
//! `test/server/messaging/whatsapp-connection-parity.test.ts` runs and records
//! it. Tests never reach WhatsApp.

use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use base64::prelude::{Engine, BASE64_STANDARD};
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::incoming_images::Image;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use messaging_connector::{ErrorCode as Kind, ImageDownloadOptions, ImageSource};
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use whatsapp::{
    ConnectorObserver, ConnectorOptions, ConnectorStatus, InboundWAMessage, SendOptions,
    WhatsAppBackend, WhatsAppConnector, WhatsAppError, WhatsAppGroup,
};

use crate::incoming_images::{DownloadFailure, IncomingImage};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::whatsapp_answers::requests::Message;

#[cfg(test)]
mod tests;

const START_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_IMAGE_WAIT: Duration = Duration::from_secs(30);
/// Images of recent messages that can still be downloaded.
const MAX_IMAGES: usize = 2_000;
/// Longest device and group name, in UTF-16 units as JavaScript counts them.
const MAX_NAME: usize = 100;
/// How often a message that Node did not take is told again.
const TELL_AGAIN: usize = 5;

/// Makes the bot of one connection, which reports to the observer.
pub type MakeBot = Arc<
    dyn Fn(ConnectorOptions, Arc<dyn ConnectorObserver>) -> Arc<dyn WhatsAppBackend> + Send + Sync,
>;

/// Why a call failed; coc's `front-whatsapp.ts` makes the error of it that
/// Node's own connection throws.
#[derive(Clone, Debug, PartialEq)]
pub enum Failure {
    NotConnected,
    /// WhatsApp failed; `unknown` when a write may have been done all the same.
    Messaging {
        code: Kind,
        unknown: bool,
    },
    Message(String),
}

impl Failure {
    fn new(message: impl Into<String>) -> Self {
        Failure::Message(message.into())
    }

    fn of(error: WhatsAppError, write: bool) -> Self {
        let code = match error {
            WhatsAppError::Disconnected => Kind::Disconnected,
            WhatsAppError::Storage => Kind::Storage,
            WhatsAppError::Start => Kind::Connection,
            WhatsAppError::Invalid | WhatsAppError::InvalidMedia => Kind::Invalid,
            WhatsAppError::SizeLimit => Kind::SizeLimit,
            WhatsAppError::UnsupportedImage => Kind::Unsupported,
            WhatsAppError::Timeout => Kind::Timeout,
            WhatsAppError::Cancelled => Kind::Cancelled,
            WhatsAppError::Send => Kind::Send,
            WhatsAppError::Groups => Kind::Read,
            WhatsAppError::Download => Kind::Download,
        };
        Failure::Messaging { code, unknown: write && error.delivery_unknown() }
    }

    fn delivery(unknown: bool) -> &'static str {
        if unknown {
            "Unknown"
        } else {
            "NotAttempted"
        }
    }

    fn json(&self) -> Value {
        match self {
            Failure::NotConnected => json!({ "kind": "not-connected" }),
            Failure::Messaging { code, unknown } => json!({
                "kind": "messaging",
                "code": format!("{code:?}"),
                "delivery": Self::delivery(*unknown),
            }),
            Failure::Message(message) => json!({ "kind": "message", "message": message }),
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Failure::NotConnected => f.write_str("WhatsApp channel is unavailable"),
            Failure::Messaging { code, unknown } => {
                write!(f, "Messaging operation failed: {code:?} ({}).", Self::delivery(*unknown))
            }
            Failure::Message(message) => f.write_str(message),
        }
    }
}

type Outcome<T> = Result<T, Failure>;

#[derive(Clone, Debug, PartialEq)]
struct Config {
    enabled: bool,
    device_name: String,
    group_jid: Option<String>,
    group_name: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Config { enabled: false, device_name: "CoC".into(), group_jid: None, group_name: None }
    }
}

impl Config {
    fn read(directory: &Path) -> Outcome<Config> {
        let failed =
            |why: String| Failure::new(format!("Cannot read WhatsApp configuration: {why}"));
        let text = match std::fs::read_to_string(directory.join("config.json")) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Config::default());
            }
            Err(error) => return Err(failed(error.to_string())),
        };
        let saved: Value = serde_json::from_str(&text).map_err(|e| failed(e.to_string()))?;
        Self::saved(&saved).ok_or_else(|| failed("Invalid WhatsApp configuration".into()))
    }

    fn saved(saved: &Value) -> Option<Config> {
        let text = |key: &str| match saved.get(key)? {
            Value::Null => Some(None),
            value => value.as_str().map(|text| Some(text.to_owned()).filter(|t| !t.is_empty())),
        };
        Some(Config {
            enabled: saved["enabled"].as_bool()?,
            device_name: text("deviceName")?.filter(|name| !js_trim(name).is_empty())?,
            group_jid: text("groupJid")?,
            group_name: text("groupName")?,
        })
    }

    /// The fields, in the order they are saved and shown.
    fn fields(&self) -> Vec<(String, Js)> {
        let text = |value: &Option<String>| value.clone().map_or(Js::Null, Js::Str);
        vec![
            ("enabled".into(), Js::Bool(self.enabled)),
            ("deviceName".into(), Js::Str(self.device_name.clone())),
            ("groupJid".into(), text(&self.group_jid)),
            ("groupName".into(), text(&self.group_name)),
        ]
    }

    fn write(&self, directory: &Path) -> std::io::Result<()> {
        use std::io::Write;
        std::fs::create_dir_all(directory)?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let text = Js::Obj(self.fields()).to_pretty_json().unwrap_or_default();
        options.open(directory.join("config.json"))?.write_all(text.as_bytes())
    }
}

/// The settings one call changes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Patch {
    enabled: Option<bool>,
    device_name: Option<String>,
    group_jid: Option<Option<String>>,
    group_name: Option<Option<String>>,
}

impl Patch {
    /// `None` for what Node refuses as an "Invalid WhatsApp configuration".
    pub fn parse(config: &Js) -> Option<Patch> {
        let Js::Obj(fields) = config else { return None };
        let name =
            |text: &str| !js_trim(text).is_empty() && text.encode_utf16().count() <= MAX_NAME;
        let mut patch = Patch::default();
        for (key, value) in fields {
            match (key.as_str(), value) {
                ("enabled", Js::Bool(on)) => patch.enabled = Some(*on),
                ("deviceName", Js::Str(text)) if name(text) => {
                    patch.device_name = Some(text.clone());
                }
                ("groupJid", Js::Null) => patch.group_jid = Some(None),
                ("groupJid", Js::Str(text)) if is_group(text) => {
                    patch.group_jid = Some(Some(text.clone()));
                }
                ("groupName", Js::Null) => patch.group_name = Some(None),
                ("groupName", Js::Str(text)) if name(text) => {
                    patch.group_name = Some(Some(text.clone()));
                }
                _ => return None,
            }
        }
        (patch != Patch::default()).then_some(patch)
    }
}

/// `/^[^@\s]+@g\.us$/`.
fn is_group(jid: &str) -> bool {
    jid.strip_suffix("@g.us").is_some_and(|name| {
        !name.is_empty() && !name.contains(|c: char| c == '@' || js_trim(&c.to_string()).is_empty())
    })
}

/// A new group's name as Node takes it; `None` for one it refuses.
pub fn group_name(name: &str) -> Option<&str> {
    let trimmed = js_trim(name);
    (!trimmed.is_empty() && name.encode_utf16().count() <= MAX_NAME).then_some(trimmed)
}

fn status_name(status: ConnectorStatus) -> &'static str {
    match status {
        ConnectorStatus::Disconnected => "disconnected",
        ConnectorStatus::Connecting => "connecting",
        ConnectorStatus::QrPending => "qr-pending",
        ConnectorStatus::Connected => "connected",
        ConnectorStatus::CreatingGroup => "creating-group",
    }
}

/// Whether messages go through. Making a group is a moment of a connection.
fn is_up(status: ConnectorStatus) -> bool {
    matches!(status, ConnectorStatus::Connected | ConnectorStatus::CreatingGroup)
}

/// The linked device of one connection.
#[derive(Clone)]
struct Bot {
    backend: Arc<dyn WhatsAppBackend>,
    /// Ends its requests and its events as soon as it is stopped.
    stopped: CancellationToken,
}

impl Bot {
    async fn stop(&self) {
        self.stopped.cancel();
        self.backend.stop().await;
    }

    /// Runs one request; it ends with the bot.
    async fn run<T>(
        &self,
        write: bool,
        request: impl Future<Output = Result<T, WhatsAppError>>,
    ) -> Outcome<T> {
        tokio::select! {
            biased;
            _ = self.stopped.cancelled() => Err(Failure::of(WhatsAppError::Cancelled, write)),
            answer = request => answer.map_err(|error| Failure::of(error, write)),
        }
    }
}

#[derive(Default)]
struct State {
    directory: PathBuf,
    config: Config,
    status: ConnectorStatus,
    error: Option<String>,
    qr: Option<String>,
    bot: Option<Bot>,
    /// Changes with every connect and disconnect; work of an older one ends.
    generation: u64,
    /// Counts the changes, so Node keeps the newest of two states.
    revision: u64,
    /// How often what Node keeps for a connection, such as images that wait for
    /// their instructions, had to go.
    resets: u64,
    /// How often WhatsApp connected.
    connects: u64,
    /// Ends with the next reset.
    lifetime: CancellationToken,
    images: VecDeque<(String, Arc<dyn ImageSource>)>,
    /// Who hears the messages in this process instead of Node.
    heard: Option<mpsc::UnboundedSender<Inbound>>,
}

/// What somebody in this process hears, in order.
pub enum Inbound {
    /// The connection ended: what is kept for it has to go.
    Reset,
    Connected,
    /// A message, and what ends with its connection.
    Message(Message, CancellationToken),
}

/// An image of a message heard here.
struct HeardImage {
    mime_type: String,
    source: Arc<dyn ImageSource>,
    /// Ends with the connection.
    lifetime: CancellationToken,
}

#[async_trait]
impl IncomingImage for HeardImage {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        let options =
            ImageDownloadOptions { timeout: options.timeout.min(MAX_IMAGE_WAIT), ..options };
        let bytes = tokio::select! {
            biased;
            () = self.lifetime.cancelled() => return Err(DownloadFailure::Cancelled),
            bytes = self.source.download(options) => bytes?,
        };
        Ok(Image { mime_type: self.mime_type.clone(), bytes })
    }
}

impl State {
    fn reset(&mut self) {
        self.lifetime.cancel();
        self.lifetime = CancellationToken::new();
        self.images.clear();
        self.resets += 1;
        self.hear(Inbound::Reset);
    }

    fn hear(&self, inbound: Inbound) {
        if let Some(heard) = &self.heard {
            let _ = heard.send(inbound);
        }
    }

    fn connected_bot(&self) -> Outcome<Bot> {
        let connected = self.config.enabled && self.status == ConnectorStatus::Connected;
        self.bot.clone().filter(|_| connected).ok_or(Failure::NotConnected)
    }

    fn group(&self) -> Outcome<String> {
        let group = self.config.group_jid.clone();
        group.ok_or_else(|| Failure::new("WhatsApp group is not configured"))
    }

    /// What `GetMessagingConnection` shows.
    fn status(&self) -> Js {
        let text = |value: &Option<String>| value.clone().map_or(Js::Null, Js::Str);
        let mut fields = self.config.fields();
        fields.push(("status".into(), Js::Str(status_name(self.status).into())));
        fields.push(("error".into(), text(&self.error)));
        fields.push(("qr".into(), text(&self.qr)));
        Js::Obj(fields)
    }

    /// What Node keeps.
    fn json(&self) -> Value {
        json!({
            "revision": self.revision, "resets": self.resets, "connects": self.connects,
            "accountKey": self.bot.as_ref().and_then(|bot| bot.backend.account_key()),
            "enabled": self.config.enabled, "deviceName": self.config.device_name,
            "groupJid": self.config.group_jid, "groupName": self.config.group_name,
            "status": status_name(self.status), "error": self.error, "qr": self.qr,
        })
    }
}

/// What Node is told, in order.
enum Told {
    /// Something changed.
    State,
    /// A message, with the `resets` it belongs to.
    Message(u64, Value),
}

#[derive(Clone)]
pub struct WhatsAppConnection(Arc<Shared>);

struct Shared {
    make_bot: MakeBot,
    state: Mutex<State>,
    /// Held while a bot starts, so the next one opens its sign-in after it.
    starting: tokio::sync::Mutex<()>,
    told: mpsc::UnboundedSender<Told>,
    untold: Mutex<Option<mpsc::UnboundedReceiver<Told>>>,
}

impl Default for WhatsAppConnection {
    fn default() -> Self {
        Self::new(Arc::new(|options, observer| Arc::new(WhatsAppConnector::new(options, observer))))
    }
}

impl WhatsAppConnection {
    pub fn new(make_bot: MakeBot) -> Self {
        let (told, untold) = mpsc::unbounded_channel();
        Self(Arc::new(Shared {
            make_bot,
            state: Mutex::default(),
            starting: tokio::sync::Mutex::default(),
            told,
            untold: Mutex::new(Some(untold)),
        }))
    }

    /// Never hold this across a call into the bot: it reports back here.
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the state and tells Node.
    fn change<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.state();
        let result = change(&mut state);
        state.revision += 1;
        let _ = self.0.told.send(Told::State);
        result
    }

    /// What comes in from now on, which Node is not told any more. Only the last
    /// caller hears it.
    pub fn hear(&self) -> mpsc::UnboundedReceiver<Inbound> {
        let (heard, inbound) = mpsc::unbounded_channel();
        self.state().heard = Some(heard);
        inbound
    }

    pub fn status(&self) -> Js {
        self.state().status()
    }

    pub fn is_enabled(&self) -> bool {
        self.state().config.enabled
    }

    /// Whether it is connected and has a group to write to.
    pub fn is_ready(&self) -> bool {
        let state = self.state();
        state.config.enabled
            && state.status == ConnectorStatus::Connected
            && state.group().is_ok_and(|group| !group.is_empty())
    }

    /// The group it writes to.
    pub fn group(&self) -> Option<String> {
        self.state().config.group_jid.clone()
    }

    /// Whether the last connection failed.
    pub fn has_error(&self) -> bool {
        self.state().error.is_some()
    }

    /// Reads the settings of `data_dir`. Connects to nothing.
    pub fn configure(&self, data_dir: &Path) -> Outcome<()> {
        let directory = data_dir.join("messaging").join("whatsapp").join("native");
        let open = self.state().directory.clone();
        if open == directory {
            return Ok(());
        }
        if open != PathBuf::new() {
            return Err(Failure::new("the whatsapp store is open on another data directory"));
        }
        let config = Config::read(&directory)?;
        self.change(|state| (state.directory, state.config) = (directory, config));
        Ok(())
    }

    pub async fn update(&self, patch: Patch) -> Outcome<()> {
        let was_enabled = self.is_enabled();
        if patch.enabled == Some(false) {
            self.disconnect().await;
        }
        let enabled = self.change(|state| {
            let mut next = state.config.clone();
            let new_group = patch.group_jid.is_some();
            next.enabled = patch.enabled.unwrap_or(next.enabled);
            next.device_name = patch.device_name.unwrap_or(next.device_name);
            next.group_jid = patch.group_jid.unwrap_or(next.group_jid);
            next.group_name = patch.group_name.unwrap_or(next.group_name);
            next.write(&state.directory).map_err(|error| Failure::new(error.to_string()))?;
            state.config = next;
            if new_group {
                state.reset();
            }
            if !state.config.enabled {
                state.error = None;
            }
            Ok(state.config.enabled)
        })?;
        if enabled && !was_enabled {
            self.connect(false).await?;
        }
        Ok(())
    }

    /// Connects anew; `repair` forgets the sign-in first, so the phone has to
    /// link CoC again. A newer connect or disconnect ends this one quietly.
    pub async fn connect(&self, repair: bool) -> Outcome<()> {
        let (generation, old) = self.change(|state| {
            if !state.config.enabled {
                return Err(Failure::new("WhatsApp integration is disabled"));
            }
            state.generation += 1;
            state.reset();
            state.status = ConnectorStatus::Connecting;
            (state.error, state.qr) = (None, None);
            Ok((state.generation, state.bot.take()))
        })?;
        if let Some(old) = old {
            old.stop().await;
        }
        let result = {
            let _starting = self.0.starting.lock().await;
            self.start(generation, repair).await
        };
        let Err(failure) = result else { return Ok(()) };
        let bot = self.change(|state| {
            if state.generation != generation {
                return Err(());
            }
            state.reset();
            state.status = ConnectorStatus::Disconnected;
            state.error = Some(failure.to_string());
            Ok(state.bot.take())
        });
        let Ok(bot) = bot else { return Ok(()) };
        if let Some(bot) = bot {
            bot.stop().await;
        }
        Err(failure)
    }

    async fn start(&self, generation: u64, repair: bool) -> Outcome<()> {
        let bot = {
            let mut state = self.state();
            if state.generation != generation || !state.config.enabled {
                return Ok(());
            }
            let sign_in = state.directory.join("auth");
            if repair {
                forget_sign_in(&sign_in)?;
            }
            let mut options = ConnectorOptions::new(sign_in, state.config.device_name.clone());
            options.receive_images = true;
            let stopped = CancellationToken::new();
            let observer =
                Observer { connection: self.clone(), generation, stopped: stopped.clone() };
            let backend = (self.0.make_bot)(options, Arc::new(observer));
            let bot = Bot { backend, stopped };
            state.bot = Some(bot.clone());
            bot
        };
        bot.run(false, async {
            let started = tokio::time::timeout(START_TIMEOUT, bot.backend.start()).await;
            started.unwrap_or(Err(WhatsAppError::Timeout))
        })
        .await
    }

    pub async fn disconnect(&self) {
        let bot = self.change(|state| {
            state.generation += 1;
            state.reset();
            state.status = ConnectorStatus::Disconnected;
            state.qr = None;
            state.bot.take()
        });
        if let Some(bot) = bot {
            bot.stop().await;
        }
    }

    /// Sends to the chosen group; answers the message's id.
    pub async fn send(&self, text: &str, reply_to: Option<&str>) -> Outcome<String> {
        let (bot, group) = {
            let state = self.state();
            (state.connected_bot()?, state.group()?)
        };
        let reply_to_id = reply_to.map(str::to_owned);
        let options = SendOptions { reply_to_id, ..SendOptions::default() };
        bot.run(true, bot.backend.send(&group, text, options)).await
    }

    /// A thumbs up on a message of the chosen group.
    pub async fn react(&self, message_id: &str) -> Outcome<()> {
        let (group, bot) = {
            let state = self.state();
            (state.group()?, state.connected_bot()?)
        };
        bot.run(true, bot.backend.react(&group, message_id, "👍")).await
    }

    pub async fn groups(&self) -> Outcome<Vec<WhatsAppGroup>> {
        let bot = self.state().connected_bot()?;
        bot.run(false, bot.backend.list_groups()).await
    }

    /// Makes a group and chooses it.
    pub async fn create_group(&self, name: &str) -> Outcome<WhatsAppGroup> {
        let (bot, lifetime) = {
            let state = self.state();
            (state.connected_bot()?, state.lifetime.clone())
        };
        let jid = tokio::select! {
            biased;
            _ = lifetime.cancelled() => Err(Failure::of(WhatsAppError::Cancelled, true)),
            jid = bot.run(true, bot.backend.create_group_with(name, &[])) => jid,
        }?;
        // The setup can change just as the group is made. The group never
        // replaces a newer choice, and is never made twice.
        if lifetime.is_cancelled() {
            return Err(Failure::new("WhatsApp group was created after setup changed; select the existing group to continue"));
        }
        let (group_jid, group_name) = (Some(Some(jid.clone())), Some(Some(name.to_owned())));
        self.update(Patch { group_jid, group_name, ..Patch::default() }).await?;
        Ok(WhatsAppGroup { jid, name: name.to_owned() })
    }

    /// The bytes of a message's image; the failure is what `ImageDownloadError`
    /// calls it.
    async fn download(
        &self,
        id: &str,
        max_bytes: usize,
        timeout: Duration,
    ) -> Result<Vec<u8>, &'static str> {
        let (image, cancellation) = {
            let state = self.state();
            let image = state.images.iter().find(|(known, _)| known == id);
            // It went with its connection.
            let (_, image) = image.ok_or("cancelled")?;
            (Arc::clone(image), state.lifetime.child_token())
        };
        let timeout = timeout.min(MAX_IMAGE_WAIT);
        let options = ImageDownloadOptions { max_bytes, timeout, cancellation };
        image.download(options).await.map_err(|error| DownloadFailure::from(error).code())
    }

    /// Passes a message on, unless it says nothing or where it was said is unclear.
    fn inbound(
        &self,
        observer: &Observer,
        message: InboundWAMessage,
        images: Vec<(String, Arc<dyn ImageSource>)>,
    ) {
        let chat = &message.chat_jid;
        if chat.is_empty() || *chat != message.sender_jid || chat == "status@broadcast" {
            return;
        }
        if message.text.is_empty() && images.is_empty() {
            return;
        }
        let mut state = self.state();
        if !observer.is_current(&state) || !state.config.enabled || !is_up(state.status) {
            return;
        }
        if state.heard.is_some() {
            let lifetime = &state.lifetime;
            let image = |(mime_type, source)| {
                let lifetime = lifetime.clone();
                Arc::new(HeardImage { mime_type, source, lifetime }) as Arc<dyn IncomingImage>
            };
            let heard = Message {
                chat: message.chat_jid,
                id: message.message_id,
                text: message.text,
                from_me: message.from_me,
                quoted: message.quoted_message_id.filter(|id| !id.is_empty()),
                images: images.into_iter().map(image).collect(),
            };
            state.hear(Inbound::Message(heard, state.lifetime.clone()));
            return;
        }
        let mut told = json!({
            "resets": state.resets, "chatJid": message.chat_jid, "fromMe": message.from_me,
            "senderJid": message.sender_jid, "messageId": message.message_id, "text": message.text,
            "images": [],
        });
        let optional = [
            ("participantJid", message.participant_jid.filter(|jid| !jid.is_empty())),
            ("quotedMessageId", message.quoted_message_id),
            ("senderName", message.sender_name),
        ];
        for (key, value) in optional {
            if let Some(value) = value {
                told[key] = value.into();
            }
        }
        for (mime_type, image) in images {
            let id = uuid::Uuid::new_v4().to_string();
            if let Some(told) = told["images"].as_array_mut() {
                told.push(json!({ "id": id, "mimeType": mime_type }));
            }
            state.images.push_back((id, image));
        }
        while state.images.len() > MAX_IMAGES {
            state.images.pop_front();
        }
        let _ = self.0.told.send(Told::Message(state.resets, told));
    }

    /// Tells Node what happens here, in order, for as long as this front runs.
    pub async fn relay(self, node: Upstream) {
        let untold = self.0.untold.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some(mut untold) = untold else { return };
        let mut last = 0;
        while let Some(told) = untold.recv().await {
            match told {
                Told::State => loop {
                    let state = self.state().json();
                    let revision = state["revision"].as_u64().unwrap_or_default();
                    // An earlier turn told this one already.
                    if revision == last || tell(&node, "whatsapp-state", "state", &state).await {
                        last = revision;
                        break;
                    }
                    tokio::time::sleep(Duration::from_secs(1)).await;
                },
                // Node knows a message it already has by its id.
                Told::Message(resets, message) => {
                    for _ in 0..TELL_AGAIN {
                        let gone = self.state().resets != resets;
                        if gone || tell(&node, "whatsapp-message", "message", &message).await {
                            break;
                        }
                        tokio::time::sleep(Duration::from_secs(1)).await;
                    }
                }
            }
        }
    }

    /// Serve what Node calls on the internal channel.
    pub fn register(&self, registry: &mut Registry) {
        for op in [
            "configure",
            "update",
            "connect",
            "disconnect",
            "send",
            "react",
            "groups",
            "create-group",
        ] {
            let connection = self.clone();
            registry.register(StoreId::Whatsapp.as_str(), op, move |body| {
                let connection = connection.clone();
                // As its own task: a caller that goes away must not stop a send
                // or a connect halfway.
                let call = tokio::spawn(async move { connection.call(op, &body).await });
                async move {
                    call.await.map_err(|e| ChannelError::new(ErrorCode::Internal, e.to_string()))?
                }
            });
        }
        let connection = self.clone();
        registry.register(StoreId::Whatsapp.as_str(), "download-image", move |body| {
            let connection = connection.clone();
            async move {
                let (Some(id), Some(max), Some(wait)) =
                    (body["id"].as_str(), body["maxBytes"].as_u64(), body["timeoutMs"].as_u64())
                else {
                    return Err(invalid("id, maxBytes and timeoutMs are required"));
                };
                let max = usize::try_from(max).unwrap_or(usize::MAX);
                let bytes = connection.download(id, max, Duration::from_millis(wait)).await;
                Ok(match bytes {
                    Ok(bytes) => json!({ "bytes": BASE64_STANDARD.encode(bytes) }),
                    Err(code) => json!({ "failure": code }),
                })
            }
        });
    }

    /// `{ state, result }`, or `{ state, failure }`.
    async fn call(&self, op: &str, body: &Value) -> Result<Value, ChannelError> {
        let text =
            |key: &str| body[key].as_str().ok_or_else(|| invalid(&format!("{key} is required")));
        let result = match op {
            "configure" => self.configure(Path::new(text("dataDir")?)).map(|()| Value::Null),
            "update" => {
                let patch = Patch::parse(&Js::from_value(&body["config"]))
                    .ok_or_else(|| invalid("Invalid WhatsApp configuration"))?;
                self.update(patch).await.map(|()| Value::Null)
            }
            "connect" => self.connect(body["repair"] == true).await.map(|()| Value::Null),
            "disconnect" => {
                self.disconnect().await;
                Ok(Value::Null)
            }
            "send" => self.send(text("text")?, body["replyTo"].as_str()).await.map(Value::from),
            "react" => self.react(text("messageId")?).await.map(|()| Value::Null),
            "groups" => self.groups().await.map(|groups| json!(groups)),
            _ => self.create_group(text("name")?).await.map(|group| json!(group)),
        };
        let state = self.state().json();
        Ok(match result {
            Ok(result) => json!({ "state": state, "result": result }),
            Err(failure) => json!({ "state": state, "failure": failure.json() }),
        })
    }
}

fn invalid(message: &str) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

async fn tell(node: &Upstream, event: &str, field: &str, value: &Value) -> bool {
    rpc::send_event(node, event, &json!({ field: value.to_string() })).await
}

fn forget_sign_in(folder: &Path) -> Outcome<()> {
    let failed = |error: std::io::Error| Failure::new(error.to_string());
    match std::fs::symlink_metadata(folder) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(failed(error)),
        // `is_dir` is false for a link.
        Ok(found) if !found.is_dir() => Err(Failure::new("WhatsApp auth path is not a directory")),
        Ok(_) => std::fs::remove_dir_all(folder).map_err(failed),
    }
}

/// Hears one bot.
struct Observer {
    connection: WhatsAppConnection,
    generation: u64,
    stopped: CancellationToken,
}

impl Observer {
    fn is_current(&self, state: &State) -> bool {
        state.generation == self.generation && !self.stopped.is_cancelled()
    }

    fn change(&self, change: impl FnOnce(&mut State)) {
        self.connection.change(|state| {
            if self.is_current(state) {
                change(state);
            }
        });
    }
}

#[async_trait]
impl ConnectorObserver for Observer {
    async fn on_message(&self, mut message: InboundWAMessage) {
        let images = std::mem::take(&mut message.images)
            .into_iter()
            .map(|image| (image.mime_type.clone(), Arc::new(image) as Arc<dyn ImageSource>));
        self.connection.inbound(self, message, images.collect());
    }

    fn on_qr(&self, qr: &str) {
        self.change(|state| {
            state.qr = Some(qr.to_owned());
            state.status = ConnectorStatus::QrPending;
        });
    }

    fn on_status_change(&self, status: ConnectorStatus) {
        self.change(|state| {
            let previous = std::mem::replace(&mut state.status, status);
            if is_up(previous) && !is_up(status) {
                state.reset();
            }
            // Coming back from making a group is not a new connection.
            if status == ConnectorStatus::Connected && previous != ConnectorStatus::CreatingGroup {
                state.qr = None;
                state.connects += 1;
                state.hear(Inbound::Connected);
            }
        });
    }
}
