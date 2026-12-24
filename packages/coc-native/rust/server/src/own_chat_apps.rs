//! The chat apps when no Node server runs (`without_node`): WhatsApp, the Teams
//! channel, the Teams chats and the accounts of the Messages view. Each has its
//! own module, which waits to hear where the data is and is told when to
//! connect. For `node` that is `messaging/front-*.ts`, `routes/index.ts` and
//! `index.ts` of coc's `server`.
//!
//! [`OwnChatApps::answer`] has what they and [`crate::messaging`] ask of Node,
//! and [`OwnChatApps::hear`] what they tell it. An app whose switch leaves it to
//! Node is not opened here, and what is asked of it is refused. So are the
//! user's own `@coc` commands and Robot reactions in Teams (`teams-own-command`,
//! `teams-reaction`), and compacting a chat from an app: nothing here does them.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_base::logging::hostname;
use coc_native_core::mcp_oauth::{PendingMcpOAuthStatus, RegisterMcpOAuthInput};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file;
use coc_native_core::repo_groups::values::is_group_id;
use serde_json::{json, Value};

use crate::chat_messages::values::text;
use crate::credentials::uses_os_store;
use crate::running_work::head;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::stores::Stores;
use crate::teams_connection::{Refused, TeamsConnection};
use crate::turn_end::to_value;

/// What the list of sign-ins has for the one of the Teams channel.
const SIGN_IN_NAME: &str = "Teams messaging";
const SIGN_IN_URL: &str = "teams-messaging";
const INTERRUPTED: &str = "Microsoft sign-in was interrupted";

/// Where tests put a fake Slack, and a fake Telegram.
const TEST_SLACK_API: &str = "COC_TEST_SLACK_API";
const TEST_TELEGRAM: &str = "COC_TEST_TELEGRAM";

#[derive(Clone)]
pub struct OwnChatApps {
    stores: Stores,
    data_dir: String,
    /// The sign-in of the Teams channel that waits for the user.
    signing_in: Arc<Mutex<Option<SigningIn>>>,
}

struct SigningIn {
    /// Its id in the list.
    id: String,
    /// The connection's, once it has begun.
    of: Value,
}

type Answer = Option<Result<Value, String>>;

/// How the names of the questions about the chat apps begin.
pub const OWN: [&str; 3] = ["messaging-", "teams-", "mcp-teams-messaging-"];

/// The `chat-act` that hands in the answers of a `messaging-answers`.
pub fn answer_act(body: &Value) -> Option<Value> {
    let given = to_value(&input(body)?);
    Some(json!({
        "chatId": given["processId"], "act": "answer",
        "args": { "batch": given["batchId"], "answers": given["answers"] },
    }))
}

fn log(what: &str, done: Result<impl Sized, String>) {
    if let Err(error) = done {
        eprintln!("[coc-server] {what}: {error}");
    }
}

/// `{input}` of a question of [`crate::messaging`]: JSON text.
fn input(body: &Value) -> Option<Js> {
    body["input"].as_str().and_then(Js::parse)
}

impl OwnChatApps {
    pub fn new(stores: &Stores, data_dir: &str) -> Self {
        let data_dir = data_dir.to_owned();
        Self { stores: stores.clone(), data_dir, signing_in: Arc::default() }
    }

    /// Tell each app where the data is. The saved accounts connect; nothing
    /// else does before [`Self::connect`].
    pub async fn open(&self) {
        let Self { stores, data_dir, .. } = self;
        if let Some(whatsapp) = &stores.whatsapp {
            let opened = whatsapp.configure(data_dir.as_ref());
            log("WhatsApp's settings were not read", opened.map_err(|error| error.to_string()));
        }
        if let Some(teams) = &stores.teams_connection {
            let place = json!({ "dataDir": data_dir, "hostname": hostname() });
            let opened = teams.configure(place).await;
            log(
                "the settings of the Teams channel were not read",
                opened.map_err(Refused::message),
            );
        }
        log("the Teams chats were not opened", self.open_teams_chats());
        if let Some(accounts) = &stores.account_chats {
            let test = |name: &str| std::env::var(name).ok();
            let opened = accounts.configure(&json!({
                "dataDir": data_dir, "osStore": uses_os_store(),
                "slackApiUrl": test(TEST_SLACK_API), "telegramMockAddress": test(TEST_TELEGRAM),
            }));
            log("the Slack and Telegram accounts were not opened", opened.map_err(|e| e.message));
        }
    }

    /// Settle what the last run left, and connect the apps that are on. The
    /// queues have been brought back and start nothing yet.
    pub async fn connect(&self) {
        if let Some(messaging) = &self.stores.messaging {
            log("the chat apps do not go on", messaging.restore().await);
        }
        if let Some(whatsapp) = self.stores.whatsapp.clone().filter(|app| app.is_enabled()) {
            tokio::spawn(async move {
                let connected = whatsapp.connect(false).await;
                log("WhatsApp is not connected", connected.map_err(|error| error.to_string()));
            });
        }
        if self.stores.teams_connection.as_ref().is_some_and(|app| app.shown()["enabled"] == true) {
            let apps = self.clone();
            tokio::spawn(async move {
                log("the Teams channel is not connected", apps.connect_teams().await);
            });
        }
        tokio::spawn(self.clone().follow_settings());
    }

    fn feature(&self, name: &str) -> bool {
        self.stores.settings.as_ref().is_some_and(|settings| settings.feature(name))
    }

    /// Opens the Teams chats, or tells them that their region or the switch of
    /// the Messages view changed.
    fn open_teams_chats(&self) -> Result<(), String> {
        let Some(chats) = &self.stores.teams_chats else { return Ok(()) };
        let connection = self.stores.teams_connection.as_ref();
        let connection = connection.ok_or("their region is with the Teams channel, in Node")?;
        let settings = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        let config = settings.ok_or("the settings are not open here")?.config;
        let opened = chats.configure_from(&json!({
            "dataDir": self.data_dir,
            "region": connection.ic3_region(),
            "enabled": config.prop("features").prop("teamsMessages") != Js::Bool(false),
        }));
        opened.map(drop).map_err(|error| error.message)
    }

    async fn follow_settings(self) {
        let (Some(settings), Some(teams)) = (&self.stores.settings, &self.stores.teams_connection)
        else {
            return;
        };
        let (mut settings, mut region) = (settings.changes(), teams.changes());
        loop {
            log("the Teams chats did not follow the settings", self.open_teams_chats());
            let changed = tokio::select! {
                changed = settings.changed() => changed,
                changed = region.changed() => changed,
            };
            if changed.is_err() {
                return;
            }
        }
    }

    async fn connect_teams(&self) -> Result<(), String> {
        let teams = self.stores.teams_connection.as_ref().ok_or("Node has it")?;
        let observe = self.feature("teamsBridgeObservability");
        teams.connect(json!({ "observe": observe })).await.map(drop).map_err(Refused::message)
    }

    /// The answer to the query `name`; `None` for one that is not about the
    /// apps here. `messaging-answers` is the caller's, who has the chats' acts.
    pub async fn answer(&self, name: &str, body: &Value) -> Answer {
        let teams = self.stores.teams_connection.as_ref();
        Some(match name {
            "messaging-controls-chats" => Ok(self.feature("botManagedConversations").into()),
            "messaging-project-chat" => {
                self.project_chat(text(&input(body)?, "workspaceId").to_owned()).await
            }
            "teams-connection-parts" => {
                teams?;
                let messaging = self.stores.messaging.as_ref();
                let signs_in = self.stores.mcp_sign_ins.is_some();
                Ok(json!({
                    "features": {
                        "oauthAvailable": signs_in,
                        "teamsOAuthAvailable": signs_in,
                        "teamsBridgeObservabilityEnabled": self.feature("teamsBridgeObservability"),
                    },
                    "ownCommands": messaging.map(|messaging| messaging.own_commands_status()),
                    "reactions": messaging.map(|messaging| messaging.reactions_status()),
                }))
            }
            "teams-connection-connect" => {
                teams?;
                Ok(match self.connect_teams().await {
                    Ok(()) => json!({}),
                    Err(error) => json!({ "error": error }),
                })
            }
            "teams-connection-sign-in" => Ok(match self.sign_in(teams?).await {
                Ok(sign_in) => json!({ "signIn": sign_in }),
                Err((kind, error)) => json!({ "error": error, "kind": kind }),
            }),
            "mcp-teams-messaging-sign-in" => {
                let id = body["id"].as_str()?;
                Ok(match body["op"].as_str()? {
                    "isPending" => self.waiting().as_ref().is_some_and(|of| of.id == id).into(),
                    "cancel" => {
                        self.cancel_sign_in(teams?, id).await;
                        true.into()
                    }
                    _ => return None,
                })
            }
            _ => return None,
        })
    }

    /// Hear the event `name`; `None` for one that is not about the apps here.
    /// The pages get the state and the messages from the apps themselves.
    pub async fn hear(&self, name: &str, body: &Value) -> Option<()> {
        match name {
            "whatsapp-state"
            | "teams-connection-status"
            | "teams-chats-event"
            | "account-chats-event" => {}
            "teams-region-found" => {
                let teams = self.stores.teams_connection.as_ref()?;
                let saved = teams.adopt_region(body.clone()).await;
                log("the region of the Teams chats was not saved", saved.map_err(Refused::message));
                // The search goes on with it.
                log("the Teams chats were not opened", self.open_teams_chats());
            }
            _ => return None,
        }
        Some(())
    }

    /// The chat that a project's messages go to when they name none (coc's
    /// `messaging/project-orchestrator.ts`).
    async fn project_chat(&self, project: String) -> Result<Value, String> {
        if !is_group_id(&project) {
            return Ok(Value::Null);
        }
        let chats = self.stores.chats.as_ref().ok_or("the chats are in Node")?;
        let queues = self.stores.queue.as_ref().ok_or("the queues are in Node")?;
        let (data_dir, of) = (self.data_dir.clone(), project.clone());
        let read = move |database: &_| {
            let group = file::read(&data_dir, &of, false).unwrap_or_default();
            let id = text(&group, "orchestratorProcessId").to_owned();
            let chat = if id.is_empty() { None } else { head(database, &id)? };
            Ok((id, chat))
        };
        let (id, chat) = chats.transaction(read).await?;
        let there = match chat {
            Some(chat) => {
                text(&chat.prop("metadata"), "workspaceId") == project
                    && !["failed", "cancelled"].contains(&text(&chat, "status"))
            }
            // A chat whose first task still waits is not stored yet.
            None => id.strip_prefix(QUEUE_PREFIX).is_some_and(|task| {
                let open = queues.read(None, |queue| {
                    queue.tasks.task(task).is_some_and(|task| {
                        text(task, "repoId") == project
                            && ["queued", "running"].contains(&text(task, "status"))
                    })
                });
                open.contains(&true)
            }),
        };
        Ok(if there { id.into() } else { Value::Null })
    }

    // Signing in to the Teams channel (coc's `messaging/teams-oauth-flow.ts`).

    fn waiting(&self) -> MutexGuard<'_, Option<SigningIn>> {
        self.signing_in.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts a sign-in and puts it in the list; an error comes with its kind.
    async fn sign_in(&self, teams: &TeamsConnection) -> Result<Value, (&'static str, String)> {
        let list = self.stores.mcp_sign_ins.as_ref();
        let list = list.ok_or(("unavailable", "Teams sign-in is unavailable".to_owned()))?;
        let id = uuid::Uuid::new_v4().to_string();
        {
            let mut waiting = self.waiting();
            if waiting.is_some() {
                let error = "Microsoft Teams authorization is already in progress";
                return Err(("failed", error.into()));
            }
            *waiting = Some(SigningIn { id: id.clone(), of: Value::Null });
        }
        let begun = match teams.begin_sign_in(Value::Null).await {
            Ok(begun) => begun,
            Err(refused) => {
                self.end_sign_in(&id);
                let kind =
                    if matches!(refused, Refused::Invalid(_)) { "invalid" } else { "failed" };
                return Err((kind, refused.message()));
            }
        };
        if let Some(waiting) = &mut *self.waiting() {
            waiting.of = begun["id"].clone();
        }
        let address = &begun["authorizationUrl"];
        list.add(RegisterMcpOAuthInput {
            request_id: Some(id.clone()),
            server_name: SIGN_IN_NAME.into(),
            server_url: SIGN_IN_URL.into(),
            authorization_url: address.as_str().map(str::to_owned),
            ..Default::default()
        });
        let answer = json!({ "requestId": id, "authorizationUrl": address });
        let (apps, teams, list) = (self.clone(), teams.clone(), list.clone());
        tokio::spawn(async move {
            let code = match teams.sign_in_done(json!({ "id": begun["id"] })).await {
                Ok(done) => done["code"].as_str().map(str::to_owned),
                Err(refused) => Some(refused.message()),
            };
            if !apps.end_sign_in(&id) {
                return;
            }
            // Whoever finished the request already said more about it.
            let pending =
                |id| list.get(id).is_some_and(|of| of.status == PendingMcpOAuthStatus::Pending);
            match code {
                None if pending(&id) => {
                    drop(list.resolve(&id, PendingMcpOAuthStatus::Completed, None))
                }
                None => {}
                Some(code) => {
                    let why = if code == "Cancelled" { INTERRUPTED.to_owned() } else { code };
                    list.resolve(&id, PendingMcpOAuthStatus::Failed, Some(why));
                }
            }
        });
        Ok(answer)
    }

    /// False when it was cancelled before.
    fn end_sign_in(&self, id: &str) -> bool {
        self.waiting().take_if(|waiting| waiting.id == id).is_some()
    }

    async fn cancel_sign_in(&self, teams: &TeamsConnection, id: &str) {
        let Some(waiting) = self.waiting().take_if(|waiting| waiting.id == id) else { return };
        let cancelled = teams.cancel_sign_in(json!({ "id": waiting.of })).await;
        log("a Teams sign-in was not cancelled", cancelled.map_err(Refused::message));
        if let Some(list) = &self.stores.mcp_sign_ins {
            list.resolve(id, PendingMcpOAuthStatus::Failed, Some(INTERRUPTED.into()));
        }
    }
}
