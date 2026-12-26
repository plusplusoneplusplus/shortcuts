//! The chat apps: WhatsApp, the Teams channel, the Teams chats and the accounts
//! of the Messages view. Each has its own module; here they hear where the data
//! is, connect, and follow the settings. The Teams channel's sign-in is here
//! too, because the list of sign-ins to MCP servers shows it.

use coc_base::logging::hostname;
use coc_native_core::mcp_oauth::{PendingMcpOAuthStatus, RegisterMcpOAuthInput};
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};

use crate::account_chats::networks::Addresses;
use crate::account_chats::Config;
use crate::credentials::uses_os_store;
use crate::messaging::Messaging;
use crate::stores::Stores;
use crate::teams_connection::{Refused, SignInPage, Waiting};

/// What the list of sign-ins has for the one of the Teams channel.
const SIGN_IN_NAME: &str = "Teams messaging";
const SIGN_IN_URL: &str = "teams-messaging";
const INTERRUPTED: &str = "Microsoft sign-in was interrupted";

/// Where tests put a fake Slack, and a fake Telegram.
const TEST_SLACK_API: &str = "COC_TEST_SLACK_API";
const TEST_TELEGRAM: &str = "COC_TEST_TELEGRAM";

#[derive(Clone)]
pub struct ChatApps(Stores);

/// Why a sign-in to the Teams channel did not begin.
#[derive(Debug, PartialEq)]
pub enum NotSignedIn {
    Unavailable,
    Refused(Refused),
}

fn log(what: &str, done: Result<impl Sized, String>) {
    if let Err(error) = done {
        eprintln!("[coc-server] {what}: {error}");
    }
}

impl ChatApps {
    pub fn new(stores: &Stores) -> Self {
        Self(stores.clone())
    }

    fn data_dir(&self) -> Result<String, String> {
        let data_dir = self.0.chats.as_ref().and_then(|chats| chats.data_dir());
        let data_dir = data_dir.ok_or("the chat database is not open")?;
        Ok(data_dir.to_string_lossy().into_owned())
    }

    /// Tell each app where the data is. The saved accounts connect; nothing
    /// else does before [`Self::connect`].
    pub fn open(&self) {
        let stores = &self.0;
        let data_dir = match self.data_dir() {
            Ok(data_dir) => data_dir,
            Err(error) => return log("the chat apps are not opened", Err::<(), _>(error)),
        };
        if let Some(whatsapp) = &stores.whatsapp {
            let opened = whatsapp.configure(data_dir.as_ref());
            log("WhatsApp's settings were not read", opened.map_err(|error| error.to_string()));
        }
        if let Some(teams) = &stores.teams_connection {
            teams.configure(&data_dir, &hostname());
        }
        if let Some(chats) = &stores.teams_chats {
            let apps = self.clone();
            chats.save_region_with(move |region| apps.found_region(region));
        }
        log("the Teams chats were not opened", self.open_teams_chats());
        if let Some(accounts) = &stores.account_chats {
            let test = |name: &str| std::env::var(name).ok().filter(|text| !text.is_empty());
            let opened = accounts.configure(Config {
                data_dir: data_dir.into(),
                os_store: uses_os_store(),
                addresses: Addresses {
                    slack_api_url: test(TEST_SLACK_API),
                    telegram_mock: test(TEST_TELEGRAM),
                },
            });
            log("the Slack and Telegram accounts were not opened", opened);
        }
    }

    /// Connect the apps that are on.
    pub fn connect(&self) {
        if let Some(whatsapp) = self.0.whatsapp.clone().filter(|app| app.is_enabled()) {
            tokio::spawn(async move {
                let connected = whatsapp.connect(false).await;
                log("WhatsApp is not connected", connected.map_err(|error| error.to_string()));
            });
        }
        if self.0.teams_connection.as_ref().is_some_and(|app| app.shown()["enabled"] == true) {
            let apps = self.clone();
            tokio::spawn(async move {
                log("the Teams channel is not connected", apps.connect_teams().await);
            });
        }
        tokio::spawn(self.clone().follow_settings());
    }

    pub fn messaging(&self) -> Option<&Messaging> {
        self.0.messaging.as_ref()
    }

    fn feature(&self, name: &str) -> bool {
        self.0.settings.as_ref().is_some_and(|settings| settings.feature(name))
    }

    /// Whether the attempts to connect the Teams channel are kept.
    pub fn observes(&self) -> bool {
        self.feature("teamsBridgeObservability")
    }

    /// Opens the Teams chats, or tells them that their region or the switch of
    /// the Messages view changed.
    fn open_teams_chats(&self) -> Result<(), String> {
        let Some((chats, connection)) =
            self.0.teams_chats.as_ref().zip(self.0.teams_connection.as_ref())
        else {
            return Ok(());
        };
        let settings = self.0.settings.as_ref().and_then(|live| live.snapshot());
        let config = settings.ok_or("the settings are not open")?.config;
        let enabled = config.prop("features").prop("teamsMessages") != Js::Bool(false);
        chats.configure(self.data_dir()?.as_ref(), connection.region(), enabled)
    }

    /// The Teams chats found the user's region.
    fn found_region(&self, region: &'static str) {
        let Some(teams) = &self.0.teams_connection else { return };
        let saved = teams.adopt_region(region);
        log("the region of the Teams chats was not saved", saved.map_err(Refused::message));
        // The search goes on with it.
        log("the Teams chats were not opened", self.open_teams_chats());
    }

    async fn follow_settings(self) {
        let (Some(settings), Some(teams)) = (&self.0.settings, &self.0.teams_connection) else {
            return;
        };
        let (mut changes, mut region) = (settings.changes(), teams.changes());
        loop {
            if settings.snapshot().is_some() {
                log("the Teams chats did not follow the settings", self.open_teams_chats());
            }
            let changed = tokio::select! {
                changed = changes.changed() => changed,
                changed = region.changed() => changed,
            };
            if changed.is_err() {
                return;
            }
        }
    }

    pub async fn connect_teams(&self) -> Result<(), String> {
        let teams = self.0.teams_connection.as_ref().ok_or("the Teams channel is not here")?;
        teams.connect(self.observes()).await.map_err(Refused::message)
    }

    // Signing in to the Teams channel.

    /// Whether the user can sign in to it.
    pub fn signs_in(&self) -> bool {
        self.0.mcp_sign_ins.is_some()
    }

    /// Starts a sign-in and puts it in the list: `{ requestId, authorizationUrl }`.
    pub async fn sign_in(&self) -> Result<Value, NotSignedIn> {
        let list = self.0.mcp_sign_ins.clone().zip(self.0.teams_connection.clone());
        let (list, teams) = list.ok_or(NotSignedIn::Unavailable)?;
        let id = uuid::Uuid::new_v4().to_string();
        if !teams.wait_for(Waiting { id: id.clone(), of: None }) {
            let error = "Microsoft Teams authorization is already in progress";
            return Err(NotSignedIn::Refused(Refused::Failed(error.into())));
        }
        let SignInPage { id: of, address } = match teams.begin_sign_in().await {
            Ok(begun) => begun,
            Err(refused) => {
                teams.waited(&id);
                return Err(NotSignedIn::Refused(refused));
            }
        };
        teams.waits_for(&of);
        list.add(RegisterMcpOAuthInput {
            request_id: Some(id.clone()),
            server_name: SIGN_IN_NAME.into(),
            server_url: SIGN_IN_URL.into(),
            authorization_url: Some(address.clone()),
            ..Default::default()
        });
        let answer = json!({ "requestId": id, "authorizationUrl": address });
        tokio::spawn(async move {
            let code = teams.sign_in_done(&of).await;
            if teams.waited(&id).is_none() {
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

    /// Whether the sign-in `id` of the list still waits for the user.
    pub fn waits(&self, id: &str) -> bool {
        self.0.teams_connection.as_ref().is_some_and(|teams| teams.is_waiting(id))
    }

    pub fn cancel_sign_in(&self, id: &str) {
        let Some(teams) = &self.0.teams_connection else { return };
        let Some(waiting) = teams.waited(id) else { return };
        if let Some(of) = waiting.of {
            teams.cancel_sign_in(&of);
        }
        if let Some(list) = &self.0.mcp_sign_ins {
            list.resolve(id, PendingMcpOAuthStatus::Failed, Some(INTERRUPTED.into()));
        }
    }
}
