//! The WhatsApp connection: the linked device, its settings
//! (`messaging/whatsapp/native/config.json`) and its sign-in (`auth/` beside
//! them). [`crate::messaging`] hears its messages, in order
//! ([`WhatsAppConnection::hear`]).
//!
//! Message text, pairing codes and account ids are never logged.
//!
//! Tests never reach WhatsApp.

use std::fmt;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::messaging::incoming_images::Image;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use messaging_connector::{ErrorCode as Kind, ImageDownloadOptions, ImageSource};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use whatsapp::{
    ConnectorObserver, ConnectorOptions, ConnectorStatus, InboundWAMessage, SendOptions,
    WhatsAppBackend, WhatsAppConnector, WhatsAppError, WhatsAppGroup,
};

use crate::incoming_images::{DownloadFailure, IncomingImage};
use crate::whatsapp_answers::requests::Message;

#[cfg(test)]
mod tests;

const START_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_IMAGE_WAIT: Duration = Duration::from_secs(30);
/// Longest device and group name, in UTF-16 units as JavaScript counts them.
const MAX_NAME: usize = 100;

/// Makes the bot of one connection, which reports to the observer.
pub type MakeBot = Arc<
    dyn Fn(ConnectorOptions, Arc<dyn ConnectorObserver>) -> Arc<dyn WhatsAppBackend> + Send + Sync,
>;

/// Why a call failed.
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
    /// `None` for an "Invalid WhatsApp configuration".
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

/// A new group's name as it is made; `None` for one that is refused.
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
    /// Ends with the next reset.
    lifetime: CancellationToken,
    /// Who hears the messages.
    heard: Option<mpsc::UnboundedSender<Inbound>>,
}

/// What is heard of the connection, in order.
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

}

#[derive(Clone)]
pub struct WhatsAppConnection(Arc<Shared>);

struct Shared {
    make_bot: MakeBot,
    state: Mutex<State>,
    /// Held while a bot starts, so the next one opens its sign-in after it.
    starting: tokio::sync::Mutex<()>,
}

impl Default for WhatsAppConnection {
    fn default() -> Self {
        Self::new(Arc::new(|options, observer| Arc::new(WhatsAppConnector::new(options, observer))))
    }
}

impl WhatsAppConnection {
    pub fn new(make_bot: MakeBot) -> Self {
        Self(Arc::new(Shared {
            make_bot,
            state: Mutex::default(),
            starting: tokio::sync::Mutex::default(),
        }))
    }

    /// Never hold this across a call into the bot: it reports back here.
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn change<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        change(&mut self.state())
    }

    /// What comes in from now on. Only the last caller hears it.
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
        let mut state = self.state();
        (state.directory, state.config) = (directory, config);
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
        let state = self.state();
        if !observer.is_current(&state) || !state.config.enabled || !is_up(state.status) {
            return;
        }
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
    }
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
                state.hear(Inbound::Connected);
            }
        });
    }
}
