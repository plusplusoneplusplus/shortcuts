//! Streams a chat's pages to dashboards, and plays their mouse and keyboard
//! back. It takes the fixed messages of coc-shared's
//! `BrowserStreamClientMessage`, never raw DevTools commands. Pages outlive
//! their viewers: a dropped connection only stops the frames.

use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tokio::task::AbortHandle;
use tokio_tungstenite::tungstenite::Message;

use super::annotation::Mode;
use super::apps::{Apps, Seen};
use super::browser::Browser;
use super::screencast::FrameViewer;
use super::signed_in::SignedIn;
use super::tab::{Tab, BLANK};
use super::{chat_key, js, json_text, length, number, pins, text, ToJs, CHAT_QUERY};
use crate::rpc::{self, Upstream};
use crate::websocket::{self, closing, Socket, SocketHandler};

/// How long a viewer waits for Node's first update, which has the settings.
const CONNECT_WAIT: Duration = Duration::from_secs(10);
const HEARTBEAT: Duration = Duration::from_secs(30);
/// Page events come in bursts; viewers get one tab list for each.
const TABS_DELAY: Duration = Duration::from_millis(30);
/// Pages change their title without any event, so a watched one is asked.
const TITLES: Duration = Duration::from_secs(1);
const MOST_COOKIES: usize = 500;
const SHORTEST_KEY: usize = 32;
const SHARING_OFF: &str = "Sharing sign-ins is turned off on this server (Admin > Browser)";

/// What Node's settings say.
#[derive(Clone, Copy, PartialEq)]
pub struct Settings {
    pub enabled: bool,
    pub sharing: bool,
    pub apps: bool,
}

impl Settings {
    pub fn of(said: &Js) -> Self {
        let on = |key: &str| said.prop(key) == Js::Bool(true);
        let enabled = on("enabled");
        Self { enabled, sharing: on("sharing"), apps: enabled && on("apps") }
    }
}

struct Watching {
    tab: Arc<Tab>,
    frames: Arc<FrameViewer>,
    titles: AbortHandle,
}

#[derive(Default)]
struct State {
    /// The signed-in window this viewer shared or resumed; no other viewer
    /// learns that it exists.
    signed_in: Option<String>,
    watching: Option<Watching>,
    /// The comment mode this viewer opened, by its own name for it.
    comments: Option<(Js, Arc<Mode>)>,
    /// Whether a tab list is about to be sent.
    tabs_soon: bool,
    app: Seen,
    /// Whether news of the chat's app is about to be sent.
    app_soon: bool,
    gone: bool,
}

struct Viewer {
    chat: String,
    send: mpsc::UnboundedSender<Message>,
    state: Mutex<State>,
}

impl Viewer {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn tell(&self, message: &Js) {
        let _ = self.send.send(Message::text(json_text(message)));
    }

    fn unwatch(&self) {
        if let Some(watching) = self.state().watching.take() {
            watching.titles.abort();
            watching.tab.unwatch(&watching.frames);
        }
    }

    fn comments(&self, request: &Js) -> Option<Arc<Mode>> {
        let state = self.state();
        let open = state.comments.as_ref().filter(|(open, _)| open == request);
        open.map(|(_, mode)| Arc::clone(mode))
    }
}

pub struct Viewers {
    browser: Arc<Browser>,
    apps: Arc<Apps>,
    signed_in: Arc<SignedIn>,
    open: Mutex<Vec<Arc<Viewer>>>,
    /// Unknown until Node has said, and once its updates have ended.
    settings: watch::Sender<Option<Settings>>,
    node: OnceLock<Upstream>,
    /// Until `start` follows them.
    changes: Mutex<Option<Changes>>,
}

/// Keys of windows whose tabs changed, and of chats whose app did.
type Changes = (mpsc::UnboundedReceiver<String>, mpsc::UnboundedReceiver<String>);

fn window_key(chat: &str, secret: &Js) -> String {
    json_text(&vec![Js::str(chat), secret.clone()].to_js())
}

/// Runs `work` at once until it first has to wait, and the rest beside the
/// caller: messages of one viewer take effect in order, but a slow one holds up
/// no other.
async fn begin(work: impl Future<Output = ()> + Send + 'static) {
    let mut work = Box::pin(work);
    let now = std::future::poll_fn(|cx| std::task::Poll::Ready(work.as_mut().poll(cx)));
    if tokio::task::unconstrained(now).await.is_pending() {
        tokio::spawn(work);
    }
}

impl Viewers {
    pub fn new(
        browser: Arc<Browser>,
        apps: Arc<Apps>,
        tab_changes: mpsc::UnboundedReceiver<String>,
        app_changes: mpsc::UnboundedReceiver<String>,
    ) -> Arc<Self> {
        Arc::new(Self {
            apps,
            signed_in: SignedIn::new(Arc::clone(&browser)),
            browser,
            open: Mutex::default(),
            settings: watch::Sender::new(None),
            node: OnceLock::new(),
            changes: Mutex::new(Some((tab_changes, app_changes))),
        })
    }

    fn open(&self) -> Vec<Arc<Viewer>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    pub fn settings(&self) -> Option<Settings> {
        *self.settings.borrow()
    }

    pub fn start(self: &Arc<Self>, node: Upstream) {
        let _ = self.node.set(node);
        let changes = self.changes.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some((mut changes, mut app_changes)) = changes else { return };
        let apps = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(key) = app_changes.recv().await {
                for viewer in apps.open().iter().filter(|viewer| viewer.chat == key) {
                    apps.send_app_soon(viewer);
                }
            }
        });
        let viewers = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(key) = changes.recv().await {
                for viewer in viewers.open() {
                    if viewer.chat == key || viewer.state().signed_in.as_ref() == Some(&key) {
                        viewers.send_tabs_soon(&viewer);
                    }
                }
            }
        });
    }

    /// Disconnects viewers once the browser is off, and ends shared sign-ins
    /// once those are.
    pub fn apply(self: &Arc<Self>, settings: Settings) {
        let before = self.settings.send_replace(Some(settings));
        if !settings.enabled || !settings.sharing {
            self.end_signed_in();
        }
        if !settings.enabled {
            self.disconnect(&closing(4003, "Server browser is off"));
        }
        if before.is_some_and(|before| before.apps != settings.apps) {
            for viewer in self.open() {
                self.send_tabs_soon(&viewer);
            }
        }
    }

    pub fn lose(self: &Arc<Self>) {
        self.settings.send_replace(None);
        self.end_signed_in();
        self.disconnect(&closing(1001, "Server connection lost"));
    }

    fn end_signed_in(self: &Arc<Self>) {
        let signed_in = Arc::clone(&self.signed_in);
        tokio::spawn(async move { signed_in.end_all().await });
    }

    fn disconnect(&self, close: &Message) {
        for viewer in self.open() {
            let _ = viewer.send.send(close.clone());
        }
    }

    /// Answers WebSocket handshakes. The caller has checked who asks.
    pub fn sockets(self: &Arc<Self>) -> SocketHandler {
        let viewers = Arc::clone(self);
        Arc::new(move |req| {
            let viewers = Arc::clone(&viewers);
            let [workspace, process] = ["workspaceId", "processId"]
                .map(|name| websocket::query(req.uri(), name).unwrap_or_default());
            websocket::open(req, move |socket| viewers.serve(socket, workspace, process))
        })
    }

    /// The settings as they are now, once they have arrived here (a change that
    /// was just saved may still be on its way), and whether the chat is known.
    pub async fn latest(&self, workspace: &str, process: &str) -> Result<(Settings, bool), String> {
        let late = || "The browser's settings did not arrive in time".to_owned();
        let mut arrived = self.settings.subscribe();
        let connected = tokio::time::timeout(CONNECT_WAIT, arrived.wait_for(Option::is_some)).await;
        connected.map_err(|_| late())?.map_err(|_| late())?;
        let node = self.node.get().ok_or_else(late)?;
        let chat = json!({ "workspaceId": workspace, "processId": process });
        let chat = rpc::query(node, CHAT_QUERY, &chat).await.map_err(|error| error.to_string())?;
        let now = Settings::of(&Js::from_value(&chat["settings"]));
        let same = arrived.wait_for(|settings| *settings == Some(now));
        tokio::time::timeout(CONNECT_WAIT, same).await.map_err(|_| late())?.map_err(|_| late())?;
        Ok((now, chat["known"] == true))
    }

    /// Whether the viewer may watch this chat; else why its connection ends.
    async fn admit(&self, workspace: &str, process: &str) -> Result<(), Message> {
        match self.latest(workspace, process).await {
            Ok((settings, _)) if !settings.enabled => Err(closing(4003, "Server browser is off")),
            Ok((_, true)) => Ok(()),
            Ok(_) => Err(closing(4001, "Unknown chat")),
            Err(error) => {
                eprintln!("[coc-server] a browser viewer's chat could not be looked up: {error}");
                Err(closing(1011, "Internal server error"))
            }
        }
    }

    async fn serve(self: Arc<Self>, socket: Socket, workspace: String, process: String) {
        let (mut write, mut read) = socket.split();
        let (send, mut queued) = mpsc::unbounded_channel::<Message>();
        // Its own task: a viewer that reads slowly must not hold up its input.
        let mut writer = tokio::spawn(async move {
            while let Some(message) = queued.recv().await {
                let last = message.is_close();
                if write.send(message).await.is_err() || last {
                    break;
                }
            }
        });
        let viewer = Arc::new(Viewer {
            chat: chat_key(&workspace, &process),
            send,
            state: Mutex::default(),
        });
        // Messages sent right after connecting are kept while the chat is looked up.
        let mut early = Vec::new();
        let mut admitted = false;
        let admission = {
            let viewers = Arc::clone(&self);
            async move { viewers.admit(&workspace, &process).await }
        };
        tokio::pin!(admission);
        let mut heartbeat = tokio::time::interval(HEARTBEAT);
        heartbeat.tick().await;
        let mut alive = true;
        loop {
            tokio::select! {
                verdict = &mut admission, if !admitted => {
                    if let Err(close) = verdict {
                        let _ = viewer.send.send(close);
                        let _ = writer.await;
                        return;
                    }
                    admitted = true;
                    self.open.lock().unwrap_or_else(PoisonError::into_inner).push(Arc::clone(&viewer));
                    // Turned off just before it was listed here.
                    if !self.settings().is_some_and(|settings| settings.enabled) {
                        let _ = viewer.send.send(closing(4003, "Server browser is off"));
                    }
                    self.send_tabs(&viewer);
                    self.send_app(&viewer);
                    let (viewers, viewer) = (Arc::clone(&self), Arc::clone(&viewer));
                    let early = std::mem::take(&mut early);
                    begin(async move {
                        for message in early {
                            viewers.receive(&viewer, message).await;
                        }
                    }).await;
                }
                message = read.next() => match message {
                    Some(Ok(Message::Pong(_))) => alive = true,
                    Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                        let message = message.into_data();
                        if admitted {
                            let (viewers, viewer) = (Arc::clone(&self), Arc::clone(&viewer));
                            begin(async move { viewers.receive(&viewer, message).await }).await;
                        } else {
                            early.push(message);
                        }
                    }
                    Some(Ok(Message::Ping(_) | Message::Frame(_))) => {}
                    Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                },
                _ = heartbeat.tick() => {
                    if !std::mem::take(&mut alive) {
                        writer.abort();
                        break;
                    }
                    let _ = viewer.send.send(Message::Ping(Bytes::new()));
                    // A page somebody is looking at is in use, even when nothing on it changes.
                    let (page, output) = {
                        let state = viewer.state();
                        (state.watching.is_some(), state.app.wants_output())
                    };
                    if page {
                        self.browser.touch();
                    }
                    if page || output {
                        self.apps.touch(&viewer.chat);
                    }
                }
                // The connection failed, or the server closed it.
                _ = &mut writer => break,
            }
        }
        self.open
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|open| !Arc::ptr_eq(open, &viewer));
        let comments = {
            let mut state = viewer.state();
            state.gone = true;
            state.comments.take()
        };
        viewer.unwatch();
        self.leave_signed_in(&viewer);
        if let Some((_, mode)) = comments {
            drop(mode.stop("stop"));
        }
    }

    async fn receive(self: &Arc<Self>, viewer: &Arc<Viewer>, message: Bytes) {
        let Some(message @ Js::Obj(_)) = Js::parse(&String::from_utf8_lossy(&message)) else {
            return;
        };
        let kind = text(&message, "type").unwrap_or_default();
        if kind == "drawn" {
            if let Some(watching) = &viewer.state().watching {
                watching.tab.drawn(&watching.frames);
            }
            return;
        }
        let Err(error) = self.handle(viewer, kind, &message).await else { return };
        // The error may name an address, but never quotes a cookie.
        eprintln!("[coc-server] a browser viewer's {kind:?} failed: {error}");
        let tab = message.get("tab").filter(|tab| **tab != Js::Null);
        if let Some(tab) = tab.filter(|_| kind != "input" && kind != "watch") {
            viewer.tell(&js!({ "type": "error", "tab": tab, "message": error }));
        }
    }

    async fn handle(
        self: &Arc<Self>,
        viewer: &Arc<Viewer>,
        kind: &str,
        message: &Js,
    ) -> Result<(), String> {
        self.browser.touch();
        let url = || message.prop("url").js_string();
        match kind {
            "open" => {
                let tab = self.browser.open_tab(&viewer.chat, text(message, "tab")).await?;
                if tab.url() == BLANK {
                    tab.navigate(&url()).await?;
                }
                return Ok(());
            }
            "share" => return self.share(viewer, message).await,
            "resume" => {
                let window = window_key(&viewer.chat, &message.prop("key"));
                if self.signed_in.has(&window) {
                    self.join_signed_in(viewer, &window);
                    self.signed_in.watched(&window, true);
                    self.send_tabs(viewer);
                }
                return Ok(());
            }
            "stopSharing" => {
                let window = viewer.state().signed_in.clone();
                if let Some(window) = window {
                    self.signed_in.end(&window).await;
                }
                return Ok(());
            }
            "app" => return self.app(viewer, message).await,
            "watch" => viewer.unwatch(),
            _ => {}
        }
        let name = text(message, "tab");
        let tab = self.tabs(viewer).into_iter().find(|tab| Some(&*tab.view()) == name);
        let Some(tab) = tab else { return Ok(()) };
        match kind {
            "watch" => watch(viewer, &tab, message).await,
            "navigate" => tab.navigate(&url()).await,
            "nav" => tab.go(text(message, "action").unwrap_or_default()).await,
            "input" => tab.input(&message.prop("input")).await,
            "annotate" => annotate(viewer, &tab, message).await,
            "pins" => {
                let command = message.prop("command");
                if !pins::is_valid(&command) {
                    return Err("Invalid page pins".into());
                }
                let report = tab.show_pins(&command).await.ok();
                viewer.tell(&js!({ "type": "pins", "tab": name, "report": report }));
                Ok(())
            }
            "close" => self.browser.close_tab(&tab.id).await,
            _ => Ok(()),
        }
    }

    /// Starts or stops the chat's app, or says whether the viewer shows it.
    async fn app(self: &Arc<Self>, viewer: &Arc<Viewer>, message: &Js) -> Result<(), String> {
        match text(message, "action") {
            Some("start") => self.apps.start(&viewer.chat, text(message, "command")).await,
            Some("stop") => {
                self.apps.stop(&viewer.chat).await;
                Ok(())
            }
            Some("show") => {
                viewer.state().app.want_output(true);
                self.apps.prepare(&viewer.chat).await
            }
            Some("hide") => {
                viewer.state().app.want_output(false);
                Ok(())
            }
            _ => Ok(()),
        }
    }

    async fn share(self: &Arc<Self>, viewer: &Arc<Viewer>, message: &Js) -> Result<(), String> {
        if !self.settings().is_some_and(|settings| settings.sharing) {
            return Err(SHARING_OFF.into());
        }
        let (key, cookies) = (message.prop("key"), message.prop("cookies"));
        let valid = matches!(&key, Js::Str(key) if length(key) >= SHORTEST_KEY)
            && matches!(&cookies, Js::Arr(cookies) if cookies.len() <= MOST_COOKIES);
        if !valid {
            return Err("Invalid sign-in".into());
        }
        let window = window_key(&viewer.chat, &key);
        self.join_signed_in(viewer, &window);
        self.signed_in.share(&window, &message.prop("url").js_string(), &cookies).await?;
        // The viewer may have gone while the page opened.
        self.signed_in.watched(&window, self.is_viewed(&window));
        viewer.tell(&js!({ "type": "shared", "tab": message.prop("tab") }));
        Ok(())
    }

    /// The chat's pages, plus those of the viewer's own signed-in window.
    fn tabs(&self, viewer: &Viewer) -> Vec<Arc<Tab>> {
        let window = viewer.state().signed_in.clone();
        let mut tabs = self.browser.tabs(&viewer.chat);
        tabs.extend(window.map(|window| self.browser.tabs(&window)).unwrap_or_default());
        tabs
    }

    fn join_signed_in(self: &Arc<Self>, viewer: &Viewer, window: &str) {
        if viewer.state().signed_in.as_deref() != Some(window) {
            self.leave_signed_in(viewer);
        }
        let mut state = viewer.state();
        if !state.gone {
            state.signed_in = Some(window.to_owned());
        }
    }

    fn leave_signed_in(self: &Arc<Self>, viewer: &Viewer) {
        let window = viewer.state().signed_in.take();
        if let Some(window) = window.filter(|window| !self.is_viewed(window)) {
            self.signed_in.watched(&window, false);
        }
    }

    fn is_viewed(&self, window: &str) -> bool {
        self.open().iter().any(|viewer| viewer.state().signed_in.as_deref() == Some(window))
    }

    fn send_tabs_soon(self: &Arc<Self>, viewer: &Arc<Viewer>) {
        if std::mem::replace(&mut viewer.state().tabs_soon, true) {
            return;
        }
        let (viewers, viewer) = (Arc::clone(self), Arc::clone(viewer));
        tokio::spawn(async move {
            tokio::time::sleep(TABS_DELAY).await;
            viewer.state().tabs_soon = false;
            viewers.send_tabs(&viewer);
        });
    }

    fn send_app_soon(self: &Arc<Self>, viewer: &Arc<Viewer>) {
        if std::mem::replace(&mut viewer.state().app_soon, true) {
            return;
        }
        let (viewers, viewer) = (Arc::clone(self), Arc::clone(viewer));
        tokio::spawn(async move {
            tokio::time::sleep(TABS_DELAY).await;
            viewers.send_app(&viewer);
        });
    }

    fn send_app(&self, viewer: &Viewer) {
        let mut state = viewer.state();
        state.app_soon = false;
        for news in self.apps.news(&viewer.chat, &mut state.app) {
            viewer.tell(&news);
        }
    }

    fn send_tabs(&self, viewer: &Viewer) {
        // A page that is still opening has no address yet.
        let tabs = self.tabs(viewer).into_iter().filter(|tab| tab.url() != BLANK);
        let tabs: Vec<Js> = tabs.map(|tab| tab.shown()).collect();
        let apps = self.settings().is_some_and(|settings| settings.apps);
        viewer.tell(
            &js!({ "type": "tabs", "tabs": tabs, "comments": true, "apps": apps.then_some(true) }),
        );
    }
}

async fn watch(viewer: &Arc<Viewer>, tab: &Arc<Tab>, message: &Js) -> Result<(), String> {
    let scale = number(message, "scale");
    let frames = Arc::new(FrameViewer {
        scale: if scale.is_nan() { 1.0 } else { scale.clamp(1.0, 3.0) },
        mark: (number(message, "seq") as i64 & 0xff) as u8,
        send: viewer.send.clone(),
    });
    {
        let mut state = viewer.state();
        if state.gone {
            return Ok(());
        }
        let followed = Arc::clone(tab);
        let titles = tokio::spawn(async move {
            loop {
                tokio::time::sleep(TITLES).await;
                followed.follow().await;
            }
        });
        state.watching = Some(Watching {
            tab: Arc::clone(tab),
            frames: Arc::clone(&frames),
            titles: titles.abort_handle(),
        });
    }
    if message.prop("width").truthy() && message.prop("height").truthy() {
        tab.resize(number(message, "width"), number(message, "height")).await?;
    }
    let started = {
        let state = viewer.state();
        // Another watch may have replaced this one while the page was resized.
        let own = |watching: &Watching| Arc::ptr_eq(&watching.frames, &frames);
        state.watching.as_ref().is_some_and(own).then(|| tab.watch(&frames))
    };
    match started {
        Some(started) => started.await,
        None => Ok(()),
    }
}

async fn annotate(viewer: &Arc<Viewer>, tab: &Arc<Tab>, message: &Js) -> Result<(), String> {
    let request = message.prop("requestId");
    match text(message, "action") {
        Some("stop") => {
            if let Some(mode) = viewer.comments(&request) {
                mode.stop("stop").await;
            }
            return Ok(());
        }
        Some("remove") => {
            return match viewer.comments(&request) {
                Some(mode) => mode.remove(&message.prop("id")).await,
                None => Ok(()),
            };
        }
        _ => {}
    }
    let before = viewer.state().comments.take();
    if let Some((_, mode)) = before {
        mode.stop("stop").await;
    }
    let answer = {
        let (viewer, tab, request) = (Arc::clone(viewer), message.prop("tab"), request.clone());
        move |event: Js| {
            viewer.tell(&js!({
                "type": "annotation", "tab": tab, "requestId": request, "event": event,
            }));
        }
    };
    let (mode, started) =
        tab.annotate(Box::new(answer.clone()), message.prop("pick") == Js::Bool(true));
    let left = {
        let mut state = viewer.state();
        let left = state.gone || state.comments.is_some();
        if !left {
            state.comments = Some((request, Arc::clone(&mode)));
        }
        left
    };
    if left {
        drop(mode.stop("stop"));
    }
    let active = started.await;
    answer(js!({ "type": "started", "active": active }));
    Ok(())
}
