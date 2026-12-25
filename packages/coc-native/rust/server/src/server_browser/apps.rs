//! The app a chat works on (setting `browserControl.appPreviewEnabled`): its
//! start command runs in the chat's folder on a port of its own, and its page
//! opens as a tab of the chat's browser, which the user watches and the agent
//! drives like any other.
//!
//! A chat has one app. It stops with the chat, with the browser, and once
//! nobody has used it for a while. One that names an iPhone Simulator gets it
//! first ([`simulator`](super::simulator)). The command that worked is kept for each
//! repository, in `<dataDir>/app-commands.json`.

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use coc_native_core::child_process::{is_switch, spawn_error_message};
use coc_native_core::ralph::json::Js;
use coc_native_core::{sandbox_cache, sandbox_repo_url, settings_files};
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::net::TcpStream;
use tokio::process::Child;
use tokio::sync::{mpsc, watch, Mutex as Queue};
use tokio::time::{sleep, timeout, Instant};
use tokio_util::sync::CancellationToken;

use super::browser::Browser;
use super::simulator::{self, Simulator, Simulators};
use super::{js, ToJs};
use crate::pull_request_opener::remote_url;
use crate::rpc::{self, Upstream};
use crate::shell_scripts::{shell, Started};

const COMMANDS_FILE: &str = "app-commands.json";
const OFF: &str = "App previews are turned off on this server (Admin > Browser)";
/// How long an app may take until something answers on its port.
const START_LIMIT: Duration = Duration::from_secs(180);
/// The same where the command builds an app for a simulator first.
const BUILD_LIMIT: Duration = Duration::from_secs(30 * 60);
const PORT_POLL: Duration = Duration::from_millis(200);
/// How often a running app's chat is looked up.
const CHAT_POLL: Duration = Duration::from_secs(60);
const IDLE: Duration = Duration::from_secs(30 * 60);
/// The same for a simulator, which takes much of a Mac's memory.
const SIMULATOR_IDLE: Duration = Duration::from_secs(10 * 60);
/// The output that is kept.
const MOST_OUTPUT: usize = 64 * 1024;
/// The end of it that an agent gets.
const AGENT_OUTPUT: usize = 6 * 1024;

#[derive(Clone, Debug, PartialEq)]
enum Status {
    Starting,
    Running,
    Stopped,
    Failed(String),
}

impl Status {
    fn is_live(&self) -> bool {
        matches!(self, Self::Starting | Self::Running)
    }
}

/// The last output, and how much came before it.
#[derive(Default)]
struct Output {
    text: String,
    dropped: usize,
}

impl Output {
    fn push(&mut self, more: &str) {
        self.text.push_str(more);
        if self.text.len() > MOST_OUTPUT {
            let from = self.text.ceil_char_boundary(self.text.len() - MOST_OUTPUT);
            self.text.drain(..from);
            self.dropped += from;
        }
    }

    fn end(&self) -> usize {
        self.dropped + self.text.len()
    }

    /// What came after `seen`, and whether that follows on from it.
    fn after(&self, seen: usize) -> (&str, bool) {
        match seen.checked_sub(self.dropped).and_then(|at| self.text.get(at..)) {
            Some(more) => (more, true),
            None => (&self.text, false),
        }
    }

    fn tail(&self, most: usize) -> &str {
        &self.text[self.text.ceil_char_boundary(self.text.len().saturating_sub(most))..]
    }
}

/// One run of a chat's app, or its command before the first.
struct App {
    /// The chat's key.
    chat: String,
    run: u64,
    command: String,
    port: u16,
    status: watch::Sender<Status>,
    output: Mutex<Output>,
    stop: CancellationToken,
    used: Mutex<Instant>,
    /// The simulator it runs in, and whether the next run takes that over.
    simulator: OnceLock<String>,
    hands_over: AtomicBool,
}

impl App {
    fn new(chat: &str, run: u64, command: String, port: u16, status: Status) -> Arc<Self> {
        Arc::new(Self {
            chat: chat.to_owned(),
            run,
            command,
            port,
            status: watch::Sender::new(status),
            output: Mutex::default(),
            stop: CancellationToken::new(),
            used: Mutex::new(Instant::now()),
            simulator: OnceLock::new(),
            hands_over: AtomicBool::new(false),
        })
    }

    fn output(&self) -> MutexGuard<'_, Output> {
        self.output.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn url(&self) -> String {
        format!("http://localhost:{}/", self.port)
    }

    /// `{ status, command, url?, error? }`.
    fn shown(&self) -> Js {
        let (status, error) = match &*self.status.borrow() {
            Status::Starting => ("starting", None),
            Status::Running => ("running", None),
            Status::Stopped => ("stopped", None),
            Status::Failed(error) => ("failed", Some(error.clone())),
        };
        let url = (status == "running").then_some(self.url());
        js!({ "status": status, "command": self.command, "url": url, "error": error })
    }

    /// Ends it, and waits for its processes to be gone.
    async fn end(&self) {
        self.stop.cancel();
        let _ = self.status.subscribe().wait_for(|status| !status.is_live()).await;
    }
}

/// How much of a chat's app a viewer has.
#[derive(Default)]
pub struct Seen {
    shown: Option<String>,
    /// The run and the end of its output that it got; set while it wants output.
    output: Option<(u64, usize)>,
}

impl Seen {
    pub fn want_output(&mut self, wanted: bool) {
        self.output = wanted.then_some((0, 0));
    }

    pub fn wants_output(&self) -> bool {
        self.output.is_some()
    }
}

/// What Node says about a chat.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Chat {
    known: bool,
    #[serde(default)]
    done: bool,
    folder: Option<String>,
    #[serde(default)]
    data_dir: String,
}

pub struct Apps {
    browser: Arc<Browser>,
    node: OnceLock<Upstream>,
    on: AtomicBool,
    runs: AtomicU64,
    apps: Mutex<HashMap<String, Arc<App>>>,
    /// Starting, one at a time.
    launch: Queue<()>,
    simulators: Simulators,
    /// Hears the key of a chat whose app changed or wrote something.
    changed: mpsc::UnboundedSender<String>,
}

/// The view id of the panel tab that shows a chat's app.
fn view_id(chat: &str) -> String {
    let [_, process] = ids(chat);
    format!("app:{process}")
}

/// The workspace and process of a chat's key.
fn ids(chat: &str) -> [String; 2] {
    serde_json::from_str(chat).unwrap_or_default()
}

/// A port nothing listens on: `before` if that is free again, so that a
/// restarted app keeps its address.
fn free_port(before: Option<u16>) -> io::Result<u16> {
    let free = |port| TcpListener::bind((Ipv4Addr::LOCALHOST, port))?.local_addr();
    let kept = before.filter(|port| *port != 0).and_then(|port| free(port).ok());
    kept.map_or_else(|| free(0), Ok).map(|address| address.port())
}

async fn answers(port: u16) -> bool {
    TcpStream::connect((Ipv4Addr::LOCALHOST, port)).await.is_ok()
        || TcpStream::connect((Ipv6Addr::LOCALHOST, port)).await.is_ok()
}

/// What a repository's command is kept under. A folder without a remote has
/// its own.
async fn repo_key(folder: &str) -> String {
    let url = remote_url(folder.to_owned()).await.ok();
    let repo = url.and_then(|url| sandbox_repo_url::parse(&url).ok());
    repo.map_or_else(
        || folder.to_owned(),
        |repo| sandbox_cache::repo_key(&repo.host, &repo.segments),
    )
}

fn commands(text: Option<&str>) -> Map<String, Value> {
    text.and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default()
}

impl Chat {
    fn commands_file(&self) -> String {
        Path::new(&self.data_dir).join(COMMANDS_FILE).to_string_lossy().into_owned()
    }

    /// The command that last worked in this repository.
    async fn command(&self) -> Option<String> {
        let folder = self.folder.as_deref()?;
        let kept = settings_files::current_text(&self.commands_file()).ok().flatten();
        commands(kept.as_deref()).get(&repo_key(folder).await)?.as_str().map(str::to_owned)
    }

    async fn keep(&self, command: &str) -> Result<(), String> {
        let Some(folder) = &self.folder else { return Ok(()) };
        let key = repo_key(folder).await;
        settings_files::change(&self.commands_file(), |text| {
            let mut kept = commands(text);
            kept.insert(key, command.into());
            serde_json::to_string_pretty(&kept).unwrap_or_default()
        })
    }
}

impl Apps {
    pub fn new(browser: Arc<Browser>, changed: mpsc::UnboundedSender<String>) -> Arc<Self> {
        Arc::new(Self {
            browser,
            node: OnceLock::new(),
            on: AtomicBool::new(false),
            runs: AtomicU64::new(1),
            apps: Mutex::default(),
            launch: Queue::default(),
            simulators: Simulators::default(),
            changed,
        })
    }

    pub fn use_node(&self, node: Upstream) {
        let _ = self.node.set(node);
    }

    /// Follows the setting. Turned off, every app stops.
    pub fn turn(self: &Arc<Self>, on: bool) {
        self.on.store(on, Ordering::SeqCst);
        if !on {
            let apps = Arc::clone(self);
            tokio::spawn(async move { apps.stop_all().await });
        }
    }

    pub fn is_on(&self) -> bool {
        self.on.load(Ordering::SeqCst)
    }

    fn apps(&self) -> MutexGuard<'_, HashMap<String, Arc<App>>> {
        self.apps.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn get(&self, chat: &str) -> Option<Arc<App>> {
        self.apps().get(chat).cloned()
    }

    fn notify(&self, chat: &str) {
        let _ = self.changed.send(chat.to_owned());
    }

    async fn chat(&self, chat: &str) -> Result<Chat, String> {
        let node = self.node.get().ok_or("the CoC server is still starting")?;
        let [workspace, process] = ids(chat);
        let asked = json!({ "workspaceId": workspace, "processId": process });
        rpc::query_as(node, super::CHAT_QUERY, &asked).await.map_err(|error| error.to_string())
    }

    /// Finds the command to offer before the chat's first run.
    pub async fn prepare(&self, chat: &str) -> Result<(), String> {
        if self.is_on() && self.get(chat).is_none() {
            let command = self.chat(chat).await?.command().await.unwrap_or_default();
            let app = App::new(chat, 0, command, 0, Status::Stopped);
            self.apps().entry(chat.to_owned()).or_insert(app);
        }
        self.notify(chat);
        Ok(())
    }

    /// Runs `command`, else the last one, in the chat's folder. An app that
    /// already runs there is replaced.
    pub async fn start(self: &Arc<Self>, chat: &str, command: Option<&str>) -> Result<(), String> {
        let _one = self.launch.lock().await;
        if !self.is_on() {
            return Err(OFF.into());
        }
        let place = self.chat(chat).await?;
        let folder = place.folder.clone().filter(|_| place.known && !place.done);
        let folder = folder.ok_or("This thread is closed, so its app can't run")?;
        if !Path::new(&folder).is_dir() {
            return Err(format!("The thread's folder is not on this machine: {folder}"));
        }
        if cfg!(windows) && folder.starts_with(r"\\") {
            return Err(format!("An app can't run in a WSL or network folder: {folder}"));
        }
        let before = self.get(chat);
        let mut command = command.map(str::trim).unwrap_or_default().to_owned();
        if command.is_empty() {
            command = match &before {
                Some(before) if !before.command.is_empty() => before.command.clone(),
                _ => place.command().await.ok_or("No command yet: say what starts the app")?,
            };
        }
        if let Some(before) = &before {
            before.hands_over.store(command.contains(simulator::PLACEHOLDER), Ordering::SeqCst);
            before.end().await;
        }
        let port =
            free_port(before.map(|before| before.port)).map_err(|error| error.to_string())?;
        let run = self.runs.fetch_add(1, Ordering::Relaxed);
        let app = App::new(chat, run, command, port, Status::Starting);
        self.apps().insert(chat.to_owned(), Arc::clone(&app));
        tokio::spawn(Arc::clone(self).supervise(Arc::clone(&app), folder, place));
        // Turned off just before it was listed here.
        if !self.is_on() {
            app.stop.cancel();
        }
        self.notify(chat);
        Ok(())
    }

    pub async fn stop(&self, chat: &str) {
        if let Some(app) = self.get(chat) {
            app.end().await;
        }
    }

    /// The chat is gone: its app is too.
    pub async fn forget(&self, chat: &str) {
        self.stop(chat).await;
        self.apps().remove(chat);
    }

    pub async fn stop_all(&self) {
        let apps: Vec<_> = self.apps().values().cloned().collect();
        join_all(apps.iter().map(|app| app.end())).await;
    }

    /// Somebody looks at the chat's pages, or uses them.
    pub fn touch(&self, chat: &str) {
        if let Some(app) = self.get(chat) {
            *app.used.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
        }
    }

    /// The messages that bring a viewer up to date.
    pub fn news(&self, chat: &str, seen: &mut Seen) -> Vec<Js> {
        let Some(app) = self.get(chat) else { return Vec::new() };
        let mut news = Vec::new();
        let mut shown = js!({ "type": "app" });
        for (key, value) in app.shown().spread_entries() {
            shown.set(&key, value);
        }
        let text = super::json_text(&shown);
        if seen.shown.as_ref() != Some(&text) {
            seen.shown = Some(text);
            news.push(shown);
        }
        if let Some((run, end)) = &mut seen.output {
            let output = app.output();
            let (more, follows) = output.after(if *run == app.run { *end } else { usize::MAX });
            if !follows || !more.is_empty() {
                news.push(js!({ "type": "appOutput", "text": more, "more": follows }));
            }
            (*run, *end) = (app.run, output.end());
        }
        news
    }

    /// The agent's `app_preview` tool: `{ action, command? }`.
    pub async fn tool(self: &Arc<Self>, chat: &str, args: &Js) -> Result<Js, String> {
        if !self.is_on() {
            return Err(OFF.into());
        }
        match super::text(args, "action") {
            Some("start") => {
                self.start(chat, super::text(args, "command")).await?;
                if let Some(app) = self.get(chat) {
                    let settled = |status: &Status| *status != Status::Starting;
                    let _ = app.status.subscribe().wait_for(settled).await;
                }
            }
            Some("stop") => self.stop(chat).await,
            Some("output") => self.touch(chat),
            _ => return Err("action must be start, stop or output".into()),
        }
        let Some(app) = self.get(chat).filter(|app| app.run > 0) else {
            return Err("This chat has not started its app".into());
        };
        let mut answer = app.shown();
        let view = view_id(chat);
        let tab = self.browser.tabs(chat).into_iter().find(|tab| tab.view() == view);
        answer.set("tab", tab.map(|tab| tab.id.clone()).to_js());
        answer.set("simulator", app.simulator.get().cloned().to_js());
        answer.set("output", Js::str(app.output().tail(AGENT_OUTPUT)));
        Ok(answer)
    }

    /// One run of `app`, from its start to its end.
    async fn supervise(self: Arc<Self>, app: Arc<App>, folder: String, place: Chat) {
        let mut simulator = None;
        let ended = match self.simulator(&app).await {
            Ok(Some((command, taken))) => {
                simulator = taken;
                match spawn(&command, &folder, app.port) {
                    Ok(child) => self.run(&app, child, &place).await,
                    Err(error) => Status::Failed(error),
                }
            }
            Ok(None) => Status::Stopped,
            Err(error) => Status::Failed(error),
        };
        if let Some(simulator) = simulator {
            if !app.hands_over.load(Ordering::SeqCst) {
                simulator.shut_down().await;
            }
        }
        app.status.send_replace(ended);
        self.notify(&app.chat);
    }

    /// The command to run, with the simulator it names; `None` once stopped.
    async fn simulator(&self, app: &App) -> Result<Option<(String, Option<Simulator>)>, String> {
        if !app.command.contains(simulator::PLACEHOLDER) {
            return Ok(Some((app.command.clone(), None)));
        }
        app.output().push("[CoC] Starting the iPhone Simulator\n");
        self.notify(&app.chat);
        let Some(simulator) = self.simulators.start(&app.stop).await? else { return Ok(None) };
        let _ = app.simulator.set(simulator.udid().to_owned());
        Ok(Some((simulator.command(&app.command), Some(simulator))))
    }

    /// Runs the command until it ends or has to.
    async fn run(self: &Arc<Self>, app: &Arc<App>, mut child: Child, place: &Chat) -> Status {
        let started = Started::by(&child);
        let output =
            child.stdout.take().map(|out| tokio::spawn(self.clone().read(app.clone(), out)));
        let errors =
            child.stderr.take().map(|out| tokio::spawn(self.clone().read(app.clone(), out)));
        let ended = tokio::select! {
            status = child.wait() => Status::Failed(match status {
                Ok(status) => format!("The app ended: {status}"),
                Err(error) => error.to_string(),
            }),
            () = app.stop.cancelled() => Status::Stopped,
            ended = self.follow(app, place) => ended,
        };
        started.end().await;
        let _ = child.wait().await;
        // Its last words; a process that got away could hold the pipes open.
        let read = join_all(output.into_iter().chain(errors));
        let _ = timeout(Duration::from_secs(1), read).await;
        ended
    }

    /// Shows the app once it answers. Returns how it has to end.
    async fn follow(&self, app: &App, place: &Chat) -> Status {
        let up = async {
            while !answers(app.port).await {
                sleep(PORT_POLL).await;
            }
        };
        let simulator = app.simulator.get().is_some();
        let (limit, idle) =
            if simulator { (BUILD_LIMIT, SIMULATOR_IDLE) } else { (START_LIMIT, IDLE) };
        if timeout(limit, up).await.is_err() {
            return Status::Failed(format!(
                "Nothing answered on port {} within {} seconds. The app must listen on the port in \
                 the PORT variable; put {{port}} in the command if it takes the port as an option",
                app.port,
                limit.as_secs(),
            ));
        }
        let tab = match self.browser.open_tab(&app.chat, Some(&view_id(&app.chat))).await {
            Ok(tab) => tab,
            Err(error) => return Status::Failed(error),
        };
        if let Err(error) = tab.navigate(&app.url()).await {
            app.output().push(&format!("[CoC] {error}\n"));
        }
        app.status.send_replace(Status::Running);
        self.touch(&app.chat);
        self.notify(&app.chat);
        if let Err(error) = place.keep(&app.command).await {
            eprintln!("[coc-server] an app's command could not be kept: {error}");
        }
        loop {
            sleep(CHAT_POLL).await;
            let used = *app.used.lock().unwrap_or_else(PoisonError::into_inner);
            let over = self.chat(&app.chat).await.is_ok_and(|chat| !chat.known || chat.done);
            if over || used.elapsed() > idle {
                return Status::Stopped;
            }
        }
    }

    /// Keeps what a stream says until it ends.
    async fn read(self: Arc<Self>, app: Arc<App>, mut stream: impl AsyncRead + Unpin) {
        let mut bytes = Vec::new();
        while matches!(stream.read_buf(&mut bytes).await, Ok(1..)) {
            // A character may still be on its way.
            let whole = match std::str::from_utf8(&bytes) {
                Err(error) if error.error_len().is_none() => error.valid_up_to(),
                _ => bytes.len(),
            };
            app.output().push(&String::from_utf8_lossy(&bytes[..whole]));
            bytes.drain(..whole);
            self.notify(&app.chat);
        }
    }
}

/// Starts the command, told the port by `PORT` and in place of `{port}`.
fn spawn(command: &str, folder: &str, port: u16) -> Result<Child, String> {
    let port = port.to_string();
    let (shell, mut process) = shell(&command.replace("{port}", &port));
    for (name, _) in std::env::vars_os().filter(|(name, _)| is_switch(name)) {
        process.env_remove(name);
    }
    // The output is shown as plain text, and the page in CoC alone.
    process.env_remove("FORCE_COLOR").env("NO_COLOR", "1").env("BROWSER", "none");
    process.env("PORT", port).current_dir(folder);
    let started = tokio::process::Command::from(process).spawn();
    started.map_err(|error| spawn_error_message(&shell, &error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_keeps_its_end_and_tells_what_is_new() {
        let mut output = Output::default();
        output.push("one");
        let seen = output.end();
        output.push(" two é");
        assert_eq!(output.after(seen), (" two é", true));
        assert_eq!(output.after(output.end()), ("", true));
        assert_eq!(output.tail(1), "");
        assert_eq!(output.tail(2), "é");
        output.push(&"é".repeat(MOST_OUTPUT));
        assert!(output.text.len() <= MOST_OUTPUT);
        let (all, follows) = output.after(seen);
        assert_eq!((all.len(), follows), (output.text.len(), false));
    }

    #[test]
    fn a_restarted_app_keeps_its_port_unless_it_is_taken() {
        let port = free_port(None).unwrap();
        assert_eq!(free_port(Some(port)).unwrap(), port);
        let _taken = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
        assert_ne!(free_port(Some(port)).unwrap(), port);
    }

    #[tokio::test]
    async fn a_repository_keeps_its_command() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().to_string_lossy().into_owned();
        let chat =
            Chat { known: true, done: false, folder: Some(path.clone()), data_dir: path.clone() };
        assert_eq!(chat.command().await, None);
        chat.keep("npm start").await.unwrap();
        chat.keep("npm run dev").await.unwrap();
        assert_eq!(chat.command().await.as_deref(), Some("npm run dev"));
        assert_eq!(view_id(r#"["w","p"]"#), "app:p");
    }

    #[test]
    fn a_viewer_gets_only_what_is_new() {
        let (changed, _changes) = mpsc::unbounded_channel();
        let apps = Apps::new(Browser::new(changed.clone()), changed);
        let mut seen = Seen::default();
        assert!(apps.news("c", &mut seen).is_empty());
        let app = App::new("c", 1, "run".into(), 80, Status::Running);
        app.output().push("a");
        apps.apps().insert("c".into(), Arc::clone(&app));
        let texts = |news: Vec<Js>| news.iter().map(super::super::json_text).collect::<Vec<_>>();
        let running =
            r#"{"type":"app","status":"running","command":"run","url":"http://localhost:80/"}"#;
        assert_eq!(texts(apps.news("c", &mut seen)), [running]);
        seen.want_output(true);
        let first = r#"{"type":"appOutput","text":"a","more":false}"#;
        assert_eq!(texts(apps.news("c", &mut seen)), [first]);
        assert!(apps.news("c", &mut seen).is_empty());
        app.output().push("b");
        let second = r#"{"type":"appOutput","text":"b","more":true}"#;
        assert_eq!(texts(apps.news("c", &mut seen)), [second]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_app_s_simulator_ends_with_it_unless_the_next_run_takes_it() {
        use super::simulator::tests::{asked, mac};
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().to_string_lossy().into_owned();
        let (changed, _changes) = mpsc::unbounded_channel();
        let apps = Apps {
            simulators: mac(folder.path()),
            ..Arc::into_inner(Apps::new(Browser::new(changed.clone()), changed)).unwrap()
        };
        let apps = Arc::new(apps);
        for hands_over in [true, false] {
            let command = "echo for {simulator}; exit 3".to_owned();
            let app = App::new("c", 1, command, free_port(None).unwrap(), Status::Starting);
            app.hands_over.store(hands_over, Ordering::SeqCst);
            let place = Chat { known: true, done: false, folder: None, data_dir: path.clone() };
            apps.clone().supervise(app.clone(), path.clone(), place).await;
            assert_eq!(
                *app.status.borrow(),
                Status::Failed("The app ended: exit status: 3".into())
            );
            assert_eq!(app.output().text, "[CoC] Starting the iPhone Simulator\nfor OWN\n");
            let ended = asked(folder.path()).contains(&"shutdown OWN".to_owned());
            assert_eq!(ended, !hands_over);
        }
    }
}
