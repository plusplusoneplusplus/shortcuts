//! What the open pages, the server's own browser and their chats need when no
//! Node server runs (`without_node`): the streams `page-updates` and
//! `browser-updates`, the query `browser-chat`, and what goes with a deleted
//! chat. For `node` these are coc's `streaming/front-page-sockets.ts`,
//! `server-browser/front-server-browser.ts` and the hooks in `index.ts`.
//!
//! A page's `/ws` hears of each changed chat only for its browser, so an
//! update here has the three fields that reads: `id`, `workspaceId`, `status`.

use std::sync::Arc;

use coc_native_core::comments::page_store::PageCommentStore;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::chat_pads::ChatPads;
use coc_native_core::store::process_ops::get_process_head_json;
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::chat_database::ChatDatabase;
use crate::live_config::LiveConfig;
use crate::own_changes::OwnChanges;
use crate::server_browser::ServerBrowser;
use crate::stores::Stores;

/// The statuses that end what a chat's turn does in a browser.
const ENDS_BROWSING: [&str; 4] = ["completed", "cancelled", "failed", "cancelling"];
/// Deleted chats a follower may fall behind before its stream ends.
const WAITING: usize = 256;

pub struct OwnBrowser {
    settings: Option<LiveConfig>,
    chats: Option<ChatDatabase>,
    browser: Option<ServerBrowser>,
    changes: Arc<OwnChanges>,
    data_dir: String,
    /// The workspace and the id of each deleted chat.
    deleted: broadcast::Sender<(String, String)>,
}

impl OwnBrowser {
    pub fn new(stores: &Stores, changes: Arc<OwnChanges>, data_dir: String) -> Self {
        Self {
            settings: stores.settings.clone(),
            chats: stores.chats.clone(),
            browser: stores.server_browser.clone(),
            changes,
            data_dir,
            deleted: broadcast::Sender::new(WAITING),
        }
    }

    /// The lines of the stream `name`; `None` for one that is not known here.
    pub fn follow(&self, name: &str) -> Option<mpsc::UnboundedReceiver<Value>> {
        let settings = self.settings.clone()?;
        match name {
            "browser-updates" => Some(follow_settings(settings, browser_settings)),
            "page-updates" => self.follow_pages(settings),
            _ => None,
        }
    }

    /// The browser's rules, again after each change of the settings, and what
    /// happens to chats.
    fn follow_pages(&self, settings: LiveConfig) -> Option<mpsc::UnboundedReceiver<Value>> {
        let chats = self.chats.clone()?;
        let (send, lines) = mpsc::unbounded_channel();
        // Followed before the first line, so that nothing is missed after it.
        let (mut changes, mut deleted) = (self.changes.follow(), self.deleted.subscribe());
        let mut config = settings.changes();
        let data_dir = self.data_dir.clone();
        tokio::spawn(async move {
            let rules = || {
                let config = settings.snapshot()?.config;
                Some(json!({ "policy": page_policy(&config), "dataDir": data_dir }))
            };
            let mut now = rules().into_iter().collect::<Vec<_>>();
            loop {
                for line in now {
                    if send.send(line).is_err() {
                        return;
                    }
                }
                // A follower that falls behind loses the stream and starts over.
                now = tokio::select! {
                    () = send.closed() => return,
                    changed = config.changed() => match changed {
                        Ok(()) => rules().into_iter().collect(),
                        Err(_) => return,
                    },
                    gone = deleted.recv() => match gone {
                        Ok((workspace, chat)) => vec![json!({ "forget": place(&workspace, &chat) })],
                        Err(_) => return,
                    },
                    signals = changes.recv() => match signals {
                        Ok(signals) => {
                            let named = signals.iter().filter(|signal| signal.topic == "chats");
                            let ids = named.filter_map(|signal| signal.ids.clone()).flatten();
                            changed_chats(&chats, ids.collect()).await
                        }
                        Err(_) => return,
                    },
                };
            }
        });
        Some(lines)
    }

    /// `browser-chat`: whether a chat is of a workspace, the folder its app runs
    /// in until the chat is done, and the browser's settings now.
    pub async fn chat(&self, body: &Value, root: Option<String>) -> Result<Value, String> {
        let [workspace, chat] = ["workspaceId", "processId"].map(|key| body[key].as_str());
        let (Some(workspace), Some(chat)) = (workspace, chat) else {
            return Err("workspaceId and processId are required".into());
        };
        let chats = self.chats.as_ref().ok_or("the chats are in the chat database")?;
        let settings = self.settings.as_ref().and_then(LiveConfig::snapshot);
        let settings = settings.map(|settings| browser_settings(&settings.config));
        let unknown = json!({ "known": false, "settings": settings });
        let Some(record) = record(chats, chat.to_owned()).await? else { return Ok(unknown) };
        let metadata = record.prop("metadata");
        if metadata.prop("workspaceId") != Js::str(workspace) {
            return Ok(unknown);
        }
        let resolved = metadata.prop("threadResolution").prop("resolved") == Js::Bool(true);
        let done = resolved || record.prop("archived") == Js::Bool(true);
        let own = record.prop("workingDirectory");
        let folder = if own.is_nullish() { root } else { Some(own.js_string()) };
        let mut answer = json!({
            "known": true, "done": done, "dataDir": self.data_dir, "settings": settings,
        });
        if let Some(folder) = folder {
            answer["folder"] = json!(folder);
        }
        Ok(answer)
    }

    /// A chat was deleted; `chat` is the JSON text of what is left of it. Its
    /// pages, allowed sites, pad and page comments go too.
    pub async fn deleted(&self, chat: &str) {
        let chat: Value = serde_json::from_str(chat).unwrap_or_default();
        let workspace = chat["metadata"]["workspaceId"].as_str();
        let (Some(id), Some(workspace)) = (chat["id"].as_str(), workspace) else { return };
        // An error means that no page follows now.
        let _ = self.deleted.send((workspace.to_owned(), id.to_owned()));
        if let Some(browser) = self.browser.clone() {
            let (workspace, id) = (workspace.to_owned(), id.to_owned());
            // Chromium may take long, and the caller waits for this answer.
            tokio::spawn(async move {
                if let Err(error) = browser.close_chat(&workspace, &id).await {
                    eprintln!("[coc-server] cannot close the pages of a deleted chat: {error}");
                }
            });
        }
        let database = self.chats.as_ref().and_then(ChatDatabase::get);
        let (data_dir, workspace, id) =
            (self.data_dir.clone(), workspace.to_owned(), id.to_owned());
        let rest = tokio::task::spawn_blocking(move || {
            if let Some(database) = database {
                let pads = ChatPads::new(database, data_dir.clone());
                if let Err(error) = pads.and_then(|pads| pads.delete(&workspace, &id)) {
                    eprintln!("[coc-server] cannot delete the pad of a deleted chat: {error}");
                }
            }
            if let Err(error) = PageCommentStore::new(&data_dir).delete_chat(&workspace, &id) {
                eprintln!("[coc-server] cannot delete the comments of a deleted chat: {error}");
            }
        });
        let _ = rest.await;
    }
}

/// `read` of the settings now, and again after each change.
fn follow_settings(settings: LiveConfig, read: fn(&Js) -> Value) -> mpsc::UnboundedReceiver<Value> {
    let (send, lines) = mpsc::unbounded_channel();
    let mut changes = settings.changes();
    tokio::spawn(async move {
        loop {
            if let Some(now) = settings.snapshot() {
                if send.send(read(&now.config)).is_err() {
                    return;
                }
            }
            tokio::select! {
                () = send.closed() => return,
                changed = changes.changed() => if changed.is_err() { return },
            }
        }
    });
    lines
}

/// Whether the server's browser may run, sign-ins may be shared with it, and
/// chats may run their app.
fn browser_settings(config: &Js) -> Value {
    let control = config.prop("browserControl");
    let on = |key: &str| control.prop(key) == Js::Bool(true);
    let used = on("serverBrowserEnabled");
    json!({
        "enabled": used && on("enabled"),
        "sharing": on("shareSignInEnabled"),
        "apps": used && on("appPreviewEnabled"),
    })
}

/// The rules of `BrowserControlRelay.policy`.
fn page_policy(config: &Js) -> Value {
    let control = config.prop("browserControl");
    let is = |key: &str, value: bool| control.prop(key) == Js::Bool(value);
    let enabled = is("enabled", true);
    json!({
        "enabled": enabled,
        "takeover": enabled && is("humanTakeoverEnabled", true),
        "cursor": enabled && !is("cursorOverlayEnabled", false),
        "approval": enabled && !is("navigationApprovalEnabled", false),
    })
}

fn place(workspace: &str, chat: &str) -> Value {
    json!({ "workspaceId": workspace, "processId": chat })
}

async fn record(chats: &ChatDatabase, chat: String) -> Result<Option<Js>, String> {
    let database = chats.get().ok_or("the chat database is not open")?;
    let read =
        move || get_process_head_json(&database, &chat, true).map_err(|error| error.to_string());
    let text = tokio::task::spawn_blocking(read).await.map_err(|error| error.to_string())??;
    Ok(text.and_then(|text| Js::parse(&text)))
}

/// What the pages hear of the changed chats `ids`.
async fn changed_chats(chats: &ChatDatabase, ids: Vec<String>) -> Vec<Value> {
    let mut lines = vec![];
    for id in ids {
        let chat = match record(chats, id.clone()).await {
            Ok(Some(chat)) => chat,
            // It is deleted.
            Ok(None) => continue,
            Err(error) => {
                eprintln!("[coc-server] cannot tell the pages of a changed chat: {error}");
                continue;
            }
        };
        let status = chat.prop("status").js_string();
        let workspace = chat.prop("metadata").prop("workspaceId");
        let workspace = if workspace.is_nullish() { String::new() } else { workspace.js_string() };
        if ENDS_BROWSING.contains(&status.as_str()) {
            lines.push(json!({ "finish": place(&workspace, &id) }));
        }
        let process = json!({ "id": id, "workspaceId": workspace, "status": status });
        let message = json!({ "type": "process-updated", "process": process });
        lines.push(json!({ "all": message.to_string() }));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(control: &str) -> Js {
        Js::parse(&format!(r#"{{"browserControl":{control}}}"#)).unwrap()
    }

    #[test]
    fn the_settings_say_what_browsers_may_do() {
        let browser = |control: &str| browser_settings(&config(control));
        let all = r#"{"enabled":true,"serverBrowserEnabled":true,"shareSignInEnabled":true,"appPreviewEnabled":true}"#;
        assert_eq!(browser(all), json!({ "enabled": true, "sharing": true, "apps": true }));
        let desktop_only = r#"{"enabled":true,"appPreviewEnabled":true}"#;
        assert_eq!(
            browser(desktop_only),
            json!({ "enabled": false, "sharing": false, "apps": false })
        );

        let pages = |control: &str| page_policy(&config(control));
        assert_eq!(
            pages(r#"{"enabled":true}"#),
            json!({ "enabled": true, "takeover": false, "cursor": true, "approval": true })
        );
        // Off is off, whatever else is on.
        assert_eq!(
            pages(r#"{"enabled":false,"humanTakeoverEnabled":true,"cursorOverlayEnabled":true}"#),
            json!({ "enabled": false, "takeover": false, "cursor": false, "approval": false })
        );
    }
}
