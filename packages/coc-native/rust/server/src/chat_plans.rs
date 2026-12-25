//! Plans to send a chat a message later, when no Node server runs
//! (`without_node`): the chat's metadata holds the plan, which pages show, and
//! a wake-up of [`ChatTimers`] sends the message, also after a restart.

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::WakeupRecord;
use coc_native_core::triggers::lifecycle::random_uuid;

use crate::chat_database::ChatDatabase;
use crate::chat_timers::ChatTimers;
use crate::live_config::LiveConfig;
use crate::running_work::{head, update};
use crate::stores::Stores;

/// The plans of one kind.
pub struct ChatPlans {
    pub chats: ChatDatabase,
    pub timers: Option<ChatTimers>,
    pub settings: LiveConfig,
    pub kind: Kind,
}

pub struct Kind {
    /// Where the metadata holds the plan.
    pub key: &'static str,
    /// What the ids of its wake-ups start with.
    pub prefix: &'static str,
    pub message: &'static str,
}

impl ChatPlans {
    pub fn new(stores: &Stores, kind: Kind) -> Option<Self> {
        Some(Self {
            chats: stores.chats.clone()?,
            timers: stores.chat_timers.clone(),
            settings: stores.settings.clone()?,
            kind,
        })
    }

    /// The timers, unless the settings turn them off.
    pub fn timers(&self) -> Option<&ChatTimers> {
        let on = self.setting("cron", "enabled") == Js::Bool(true);
        self.timers.as_ref().filter(|_| on)
    }

    pub fn setting(&self, section: &str, key: &str) -> Js {
        let open = self.settings.snapshot();
        open.map_or(Js::Undef, |open| open.config.prop(section).prop(key))
    }

    pub async fn head(&self, chat: &str) -> Result<Option<Js>, String> {
        let chat = chat.to_owned();
        let database = self.chats.get().ok_or("the chat database is not open")?;
        let head = tokio::task::spawn_blocking(move || head(&database, &chat)).await;
        head.map_err(|error| error.to_string())?.map_err(|error| error.to_string())
    }

    /// The plan that a chat's record holds, when it is one.
    pub fn of(&self, head: &Js) -> Option<Js> {
        let plan = head.prop("metadata").prop(self.kind.key);
        let named = text(&plan, "wakeupId").is_some() && text(&plan, "firesAt").is_some();
        named.then_some(plan)
    }

    /// Send `chat` the message in `delay` ms, as `plan` then says; false when
    /// the chat went on since `failed`, its record, was read. The plan and its
    /// message are stored at once, so that a change of the chat finds both.
    pub async fn make(
        &self,
        timers: &ChatTimers,
        chat: &str,
        failed: &Js,
        mut plan: Js,
        delay: f64,
    ) -> Result<bool, String> {
        let id = random_uuid().replace('-', "");
        let id = format!("{}{}", self.kind.prefix, &id[..16]);
        plan.set("wakeupId", Js::str(&*id));
        plan.set("firesAt", Js::str(iso_from_millis(now_millis() + delay as i64)));
        let wakeup = WakeupRecord {
            id,
            process_id: chat.to_owned(),
            prompt: self.kind.message.to_owned(),
            model: None,
            status: "pending".to_owned(),
            // Set when it is added.
            created_at: String::new(),
            fires_at: String::new(),
            fired_at: None,
            failure_reason: None,
            workspace_id: text(&failed.prop("metadata"), "workspaceId").map(str::to_owned),
        };
        let (chat, key, ended) = (chat.to_owned(), self.kind.key, failed.prop("endTime"));
        let store = move |database: &Database| {
            let Some(head) = head(database, &chat)? else { return Ok(false) };
            if text(&head, "status") != Some("failed") || head.prop("endTime") != ended {
                return Ok(false);
            }
            let mut metadata = head.prop("metadata");
            metadata.set(key, plan);
            update(database, &chat, vec![("metadata", metadata)])?;
            Ok(true)
        };
        timers.add_wakeup_when(wakeup, delay, store).await
    }

    /// Drop `plan` of `chat` with its message.
    pub async fn cancel(&self, chat: &str, plan: &Js) -> Result<(), String> {
        self.cancel_message(plan).await?;
        self.write(chat, None).await.map(drop)
    }

    pub async fn cancel_message(&self, plan: &Js) -> Result<(), String> {
        match (&self.timers, text(plan, "wakeupId")) {
            (Some(timers), Some(id)) => timers.cancel_wakeup(id.to_owned()).await,
            _ => Ok(()),
        }
    }

    /// Store the plan of `chat`, or that it has none; its record. `None` when
    /// nothing is stored: the chat is gone or ended well in the meantime.
    pub async fn write(&self, chat: &str, plan: Option<Js>) -> Result<Option<Js>, String> {
        let (chat, key) = (chat.to_owned(), self.kind.key);
        let write = move |database: &Database| {
            let Some(head) = head(database, &chat)? else { return Ok(None) };
            let mut metadata = head.prop("metadata");
            match plan {
                Some(_) if matches!(text(&head, "status"), Some("completed" | "cancelled")) => {
                    return Ok(None);
                }
                Some(plan) => metadata.set(key, plan),
                None if metadata.get(key).is_some() => metadata.remove(key),
                None => return Ok(Some(head)),
            }
            update(database, &chat, vec![("metadata", metadata)])?;
            Ok(Some(head))
        };
        self.chats.transaction(write).await
    }
}

pub(crate) fn text<'a>(value: &'a Js, key: &str) -> Option<&'a str> {
    match value.get(key) {
        Some(Js::Str(text)) => Some(text),
        _ => None,
    }
}

/// When the date `value` is.
pub(crate) fn time(value: &Js) -> Option<f64> {
    match value {
        Js::Str(text) if !text.is_empty() => Some(date_parse(text)).filter(|at| at.is_finite()),
        _ => None,
    }
}
