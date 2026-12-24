//! The server's own headless Chromium (`COC_STORE_OWNER_SERVER_BROWSER=server`):
//! its process, every chat's pages, the frames and input of whoever watches
//! them (`/ws/browser`), comments on pages, the agent's `browser` tool
//! commands, and the app each chat previews ([`apps`]). What needs no process is decided by
//! `coc_native_core::server_browser`, which the addon runs when Node owns the
//! browser.
//!
//! The agents' commands come from `agent_tools/browser.rs`, or from Node, which
//! calls `execute`: a stream of one line that
//! stays open while the command runs, since a caller that goes away stops it.
//! It tells whether the browser may run over its `browser-updates` stream.
//! When that breaks the setting is unknown, so the browser stops and every
//! viewer is disconnected, as after a server restart.
//!
//! What runs inside a page is JavaScript, in `scripts/`: made from coc's
//! `browser-control/`, which the desktop app shares.
//!
//! Node's side is coc's `server/server-browser/front-server-browser.ts`.

mod agent;
mod annotation;
mod apps;
mod browser;
mod chromium;
mod frames;
mod page;
pub mod pdf;
mod pins;
mod screencast;
mod signed_in;
mod simulator;
mod tab;
mod viewers;

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use crate::internal::{self, ChannelError, ErrorCode};
use crate::rpc::{self, RpcError, Upstream};
use crate::services::Registry;

use apps::Apps;
use browser::Browser;
use viewers::{Settings, Viewers};

const SOCKET_PATH: &str = "/ws/browser";
const UPDATES_STREAM: &str = "browser-updates";
/// Node's answer to whether a chat is of a workspace, and where it works.
const CHAT_QUERY: &str = "browser-chat";
const RECONNECT_DELAY: Duration = Duration::from_secs(1);

/// The scripts that run inside a page.
mod scripts {
    pub const DOM: &str = include_str!("scripts/browserDom.js");
    pub const CLIP_RECT: &str = include_str!("scripts/browserClipRect.js");
    pub const FRAME_OWNER: &str = include_str!("scripts/frameOwnerGeometry.js");
    pub const ANNOTATION: &str = include_str!("scripts/browserAnnotation.js");
    pub const ANNOTATION_SNAPSHOT: &str = include_str!("scripts/browserAnnotationSnapshot.js");
    pub const PINS: &str = include_str!("scripts/browserPins.js");
}

/// An object as JavaScript writes one; a `None` is a field left out.
macro_rules! js {
    ({ $($key:literal : $value:expr),* $(,)? }) => {
        ::coc_native_core::ralph::json::Js::obj(vec![
            $(($key, $crate::server_browser::ToJs::to_js(&$value))),*
        ])
    };
}
use js;

trait ToJs {
    fn to_js(&self) -> Js;
}

impl ToJs for Js {
    fn to_js(&self) -> Js {
        self.clone()
    }
}

impl ToJs for f64 {
    fn to_js(&self) -> Js {
        Js::Num(*self)
    }
}

impl ToJs for bool {
    fn to_js(&self) -> Js {
        Js::Bool(*self)
    }
}

impl ToJs for str {
    fn to_js(&self) -> Js {
        Js::str(self)
    }
}

impl ToJs for String {
    fn to_js(&self) -> Js {
        Js::str(self.as_str())
    }
}

impl<T: ToJs + ?Sized> ToJs for &T {
    fn to_js(&self) -> Js {
        (**self).to_js()
    }
}

impl<T: ToJs> ToJs for Option<T> {
    fn to_js(&self) -> Js {
        self.as_ref().map_or(Js::Undef, ToJs::to_js)
    }
}

impl<T: ToJs> ToJs for Vec<T> {
    fn to_js(&self) -> Js {
        Js::Arr(self.iter().map(ToJs::to_js).collect())
    }
}

/// A field's text, if it is text.
fn text<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

fn number(value: &Js, key: &str) -> f64 {
    value.get(key).map_or(f64::NAN, Js::to_number)
}

/// `text.length`.
fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `text.slice(from, to)`. Half a character becomes U+FFFD.
fn slice(text: &str, from: usize, to: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().skip(from).take(to.saturating_sub(from)).collect();
    String::from_utf16_lossy(&units)
}

/// Node's `process.platform`.
fn platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

/// The JSON text of a value.
fn json_text(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".to_owned())
}

/// The name of a chat's window. The `browser` tool only ever looks up this one.
fn chat_key(workspace: &str, process: &str) -> String {
    json_text(&vec![workspace, process].to_js())
}

/// Does what a call asks, and answers with a stream of one line.
async fn answer_line<Work>(
    body: Value,
    work: impl FnOnce(Js, mpsc::Sender<Value>) -> Work,
) -> Result<mpsc::Receiver<Value>, ChannelError>
where
    Work: Future<Output = Result<Js, String>> + Send + 'static,
{
    // JSON text, so a command keeps its exact fields.
    let request = body["request"]
        .as_str()
        .and_then(Js::parse)
        .ok_or_else(|| ChannelError::new(ErrorCode::InvalidArgument, "request is required"))?;
    let (send, lines) = mpsc::channel(1);
    let work = work(request, send.clone());
    // Its own task: what Chromium was asked is always waited for.
    tokio::spawn(async move {
        let line = match work.await {
            Ok(answer) => json!({ "answer": json_text(&answer) }),
            Err(error) => json!({ "error": error }),
        };
        let _ = send.send(line).await;
    });
    Ok(lines)
}

/// The server's browser and whoever watches its pages.
#[derive(Clone)]
pub struct ServerBrowser {
    browser: Arc<Browser>,
    apps: Arc<Apps>,
    viewers: Arc<Viewers>,
}

impl Default for ServerBrowser {
    fn default() -> Self {
        let (changed, changes) = mpsc::unbounded_channel();
        let browser = Browser::new(changed);
        let (app_changed, app_changes) = mpsc::unbounded_channel();
        let apps = Apps::new(Arc::clone(&browser), app_changed);
        let viewers = Viewers::new(Arc::clone(&browser), Arc::clone(&apps), changes, app_changes);
        Self { browser, apps, viewers }
    }
}

impl ServerBrowser {
    /// Follow Node's settings for as long as this process runs.
    pub fn connect(&self, node: &Upstream) {
        self.apps.use_node(node.clone());
        self.viewers.start(node.clone());
        let (this, node) = (self.clone(), node.clone());
        tokio::spawn(async move {
            loop {
                let error = this.follow(&node).await;
                this.viewers.lose();
                this.apps.turn(false);
                this.browser.stop().await;
                rpc::before_reconnect("the browser updates", &error, RECONNECT_DELAY).await;
            }
        });
    }

    async fn follow(&self, node: &Upstream) -> RpcError {
        let mut updates = match rpc::stream(node, UPDATES_STREAM, &json!({})).await {
            Ok(updates) => updates,
            Err(error) => return error,
        };
        loop {
            let update = match updates.next_js().await {
                Ok(update) => update,
                Err(error) => return error,
            };
            let on = |key: &str| update.prop(key) == Js::Bool(true);
            let enabled = on("enabled");
            let settings =
                Settings { enabled, sharing: on("sharing"), apps: enabled && on("apps") };
            self.apps.turn(settings.apps);
            self.viewers.apply(settings);
            if !settings.enabled {
                let browser = Arc::clone(&self.browser);
                tokio::spawn(async move { browser.stop().await });
            }
        }
    }

    /// Whether agents use this browser; `None` while Node's settings are unknown.
    pub fn enabled(&self) -> Option<bool> {
        self.viewers.settings().map(|settings| settings.enabled)
    }

    /// Runs an agent's command; dropping this stops it.
    pub async fn execute(&self, request: Js) -> Result<Js, String> {
        self.touch_app(&request);
        let (caller, _open) = mpsc::channel(1);
        let browser = Arc::clone(&self.browser);
        let (done, answer) = oneshot::channel();
        // Its own task: what Chromium was asked is always waited for.
        tokio::spawn(async move {
            let _ = done.send(agent::execute(&browser, &request, &caller).await);
        });
        answer.await.unwrap_or_else(|_| Err("The browser command failed".to_owned()))
    }

    fn touch_app(&self, request: &Js) {
        let field = |key: &str| text(request, key).unwrap_or_default();
        self.apps.touch(&chat_key(field("workspaceId"), field("processId")));
    }

    /// Runs the agent's `app_preview` tool on its chat's app.
    pub async fn app(&self, context: &Js, args: &Js) -> Result<Js, String> {
        let field = |key: &str| text(context, key).unwrap_or_default();
        self.apps.tool(&chat_key(field("workspaceId"), field("processId")), args).await
    }

    /// Closes a deleted chat's tabs, stops its app and forgets what its pages stored.
    pub async fn close_chat(&self, workspace: &str, process: &str) -> Result<(), String> {
        let key = chat_key(workspace, process);
        self.apps.forget(&key).await;
        self.browser.close_chat(&key).await
    }

    /// Ends the apps and Chromium, and gives it a moment to clean up.
    pub async fn stop(&self) {
        self.apps.stop_all().await;
        self.browser.stop().await;
    }

    /// Serve Node's calls and the sockets it hands on.
    pub fn register(&self, registry: &mut internal::Registry) {
        let store = StoreId::ServerBrowser.as_str();
        let this = self.clone();
        registry.register_stream(store, "execute", move |body| {
            let this = this.clone();
            answer_line(body, move |request, caller| async move {
                this.touch_app(&request);
                agent::execute(&this.browser, &request, &caller).await
            })
        });
        let this = self.clone();
        registry.register_stream(store, "app", move |body| {
            let this = this.clone();
            answer_line(body, move |request, _| async move {
                this.app(&request, &request.prop("args")).await
            })
        });
        let this = self.clone();
        registry.register(store, "close-chat", move |body| {
            let this = this.clone();
            async move {
                let field = |key: &str| body[key].as_str().unwrap_or_default().to_owned();
                let closed = this.close_chat(&field("workspaceId"), &field("processId")).await;
                closed.map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                Ok(Value::Null)
            }
        });
        registry.accept_sockets("browser", self.viewers.sockets());
    }

    /// Answer the viewers' connections here.
    pub fn accept(&self, registry: &mut Registry) {
        registry.accept_sockets(SOCKET_PATH, self.viewers.sockets());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_is_cut_as_javascript_cuts_it() {
        assert_eq!(length("a😀"), 3);
        assert_eq!(slice("a😀b", 1, 3), "😀");
        assert_eq!(slice("a😀b", 0, 2), "a\u{fffd}");
        assert_eq!(slice("ab", 5, 9), "");
        assert_eq!(slice("ab", 1, 0), "");
    }

    #[test]
    fn a_missing_value_is_a_field_left_out() {
        let value = js!({ "a": Some("x"), "b": None::<f64>, "c": vec![1.0, 2.0] });
        assert_eq!(json_text(&value), r#"{"a":"x","c":[1,2]}"#);
        assert_eq!(chat_key("w", "p\""), r#"["w","p\""]"#);
    }
}
