//! What somebody asks for in a chat app, queued by this process: coc's
//! `admit` in `server/messaging/front-messaging.ts` (with
//! `bot-control-admission.ts` and the `enqueue` it is given in
//! `server/routes/index.ts`), which Node still runs while this process does
//! not hold the chats' locks: change both.
//!
//! It runs here when `COC_STORE_OWNER_MESSAGING=server` (which needs the chat
//! database and the task queues here) and `COC_STORE_OWNER_CHAT_DELIVERY=server`
//! too: only then do Node's changes of a chat take the lock of the chat that
//! this process keeps ([`ChatLocks`]), so a request and the chat's other
//! senders still happen one at a time. Without it, Node admits as before.
//!
//! The rules:
//! - While chats belong to the bridge that started them
//!   (`features.botManagedConversations`), a request that goes on with a stored
//!   chat claims the chat for its bridge (`metadata.botControl`), under the
//!   chat's lock, unless another bridge has it: then it is refused. A claim
//!   whose request then is surely not queued is taken back. A new chat gets
//!   the claim on its task.
//! - A WhatsApp request is a chat task with the medium effort tier, prepared
//!   as every new task is (core `queue_ops::create`); a new chat in a project
//!   asks to be its orchestrator. A Teams request goes on with its channel's
//!   chat as it is. Either keeps the chat's mode unless it names one.
//! - The task goes where Node's queue router puts it (`enqueueAdmitted`,
//!   [`queue_place`]): a sandbox chat's checkout is made ready first (by Node,
//!   which may refuse) and the task runs there; any other task's queue is its
//!   workspace's folder, else Node's working directory.
//! - The messages that wait in the chat get their tasks first, and then the
//!   request gets its own, with the request's id, through Node's queue
//!   (`queue-add`, with the queue's `root`), which goes first while it makes
//!   every change of a queue.
//!
//! The answer is admitted, refused with why (it is surely not queued), or
//! [`NotAdded::Unknown`] when nobody can say: a failed call to Node leaves
//! open whether the task got there. A claim stays then, since the request may
//! be queued. Nothing is retried through Node.

use coc_native_core::messaging::control::{self, Claim, Controller};
use coc_native_core::processes::waiting_message;
use coc_native_core::queue_ops::create::{chat_mode, prepare_chat, save_attachments};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::process_ops::{change_process_json, get_process_head_json};
use serde::Deserialize;
use serde_json::json;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatLocks;
use crate::chat_messages::values::text;
use crate::live_config::LiveConfig;
use crate::queue_place;
use crate::rpc::{self, Upstream};
use crate::services::chat_create::{new_chat_settings, Added, NoSettings};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::TaskQueues;
use crate::whatsapp_answers::requests::{ChatRequest, NotAdded};

/// The feature switch that gives a chat to the bridge that started it.
pub const BOT_MANAGED: &str = "botManagedConversations";
/// Node's refusals, word for word.
pub const UNAVAILABLE: &str = "Bot-controlled conversation is unavailable in this workspace";
pub const CONTROLLED_ELSEWHERE: &str = "Conversation is already controlled by another integration";
pub const NOT_ROLLED_BACK: &str = "Bot control admission failed and could not be rolled back";
const ROLLBACK_CHANGED: &str = "Bot control admission rollback target changed";

/// Why a request did not get there.
#[derive(Debug, PartialEq)]
pub enum Failed {
    /// It surely did not.
    Refused(String),
    /// Nobody knows.
    Unknown(String),
}

impl Failed {
    pub(crate) fn why(self) -> String {
        match self {
            Self::Refused(why) | Self::Unknown(why) => why,
        }
    }
}

type Admitted = Result<(), Failed>;

/// Queues the requests of the chat apps.
#[derive(Clone)]
pub struct Admission {
    pub chats: ChatDatabase,
    pub queues: TaskQueues,
    /// Those Node's changes of a chat take too.
    pub locks: ChatLocks,
    pub settings: LiveConfig,
    pub node: Upstream,
}

#[derive(Deserialize)]
struct Context {
    queue: Option<u64>,
}

impl Admission {
    /// Queue `request` of the bridge `source`.
    pub async fn admit(&self, source: &str, request: &ChatRequest) -> Result<(), NotAdded> {
        let Some(controller) = control::controller(source) else {
            eprintln!("[messaging] Requests from {source} are not queued here");
            return Err(NotAdded::Unknown);
        };
        let controlled = self.settings.feature(BOT_MANAGED);
        let admitted = match self.stored(request, controlled).await {
            Ok(true) => {
                let _held = self.locks.hold(&request.chat_id).await;
                self.admit_controlled(controller, request).await
            }
            Ok(false) => {
                let control = (!request.follow_up && controlled).then_some(controller);
                self.enqueue(controller, request, control, false).await
            }
            Err(error) => Err(Failed::Refused(error)),
        };
        match admitted {
            Ok(()) => Ok(()),
            Err(Failed::Refused(error)) => {
                eprintln!("[messaging] Could not queue a request: {error}");
                Err(NotAdded::Refused(error))
            }
            Err(Failed::Unknown(error)) => {
                eprintln!("[messaging] Nobody knows whether a request was queued: {error}");
                Err(NotAdded::Unknown)
            }
        }
    }

    /// Whether the request goes on with a stored chat that a bridge may have.
    /// A chat whose first task still waits is not stored yet.
    async fn stored(&self, request: &ChatRequest, controlled: bool) -> Result<bool, String> {
        if !request.follow_up || !controlled {
            return Ok(false);
        }
        let chat = request.chat_id.clone();
        Ok(self.chats.transaction(move |database| head(database, &chat)).await?.is_some())
    }

    /// A request that goes on with a stored chat, which the bridge claims.
    /// The chat's lock is held.
    async fn admit_controlled(&self, controller: Controller, request: &ChatRequest) -> Admitted {
        let (chat, workspace) = (request.chat_id.clone(), request.workspace_id.clone());
        let claimed = self.chats.transaction(move |database| {
            let Some(head) = head(database, &chat)? else { return Ok(Err(UNAVAILABLE.into())) };
            let metadata = head.prop("metadata");
            if text(&metadata, "workspaceId") != workspace || !matches!(metadata, Js::Obj(_)) {
                return Ok(Err(UNAVAILABLE.into()));
            }
            if let Some(prior) = metadata.get("botControl") {
                return Ok(match owner(prior) {
                    Ok(owner) if owner.source == controller.source => Ok(false),
                    Ok(_) => Err(CONTROLLED_ELSEWHERE.into()),
                    Err(invalid) => Err(invalid.into()),
                });
            }
            let mut claim = metadata.clone();
            claim.set("botControl", metadata_of(controller));
            write_metadata(database, &chat, &claim, &metadata)?;
            Ok(Ok(true))
        });
        let claimed = match claimed.await {
            Ok(Ok(claimed)) => claimed,
            Ok(Err(refused)) => return Err(Failed::Refused(refused)),
            // The claim may be what failed: it is taken back if it is there.
            Err(error) => {
                self.changed(&request.chat_id).await;
                return self.take_back(controller, request, error).await;
            }
        };
        if claimed {
            self.changed(&request.chat_id).await;
        }
        match self.enqueue(controller, request, None, true).await {
            Err(Failed::Refused(error)) if claimed => {
                self.take_back(controller, request, error).await
            }
            admitted => admitted,
        }
    }

    /// Take back a claim whose request is surely not queued, for `error`.
    async fn take_back(
        &self,
        controller: Controller,
        request: &ChatRequest,
        error: String,
    ) -> Admitted {
        let (chat, workspace) = (request.chat_id.clone(), request.workspace_id.clone());
        let undone = self.chats.transaction(move |database| {
            let Some(current) = head(database, &chat)? else { return Ok(Err(ROLLBACK_CHANGED)) };
            let metadata = current.prop("metadata");
            if text(&current, "id") != chat || text(&metadata, "workspaceId") != workspace {
                return Ok(Err(ROLLBACK_CHANGED));
            }
            let Some(control) = metadata.get("botControl") else { return Ok(Ok(false)) };
            match owner(control) {
                Err(invalid) => return Ok(Err(invalid)),
                Ok(owner) if owner != controller || control.get("externalThreadUrl").is_some() => {
                    return Ok(Err(ROLLBACK_CHANGED));
                }
                Ok(_) => {}
            }
            let mut released = metadata.clone();
            released.remove("botControl");
            write_metadata(database, &chat, &released, &metadata)?;
            Ok(Ok(true))
        });
        match undone.await {
            Ok(Ok(changed)) => {
                if changed {
                    self.changed(&request.chat_id).await;
                }
                Err(Failed::Refused(error))
            }
            Ok(Err(rollback)) => {
                eprintln!("[messaging] {NOT_ROLLED_BACK}: {error}; {rollback}");
                Err(Failed::Refused(NOT_ROLLED_BACK.into()))
            }
            Err(rollback) => {
                eprintln!("[messaging] {NOT_ROLLED_BACK}: {error}; {rollback}");
                Err(Failed::Refused(NOT_ROLLED_BACK.into()))
            }
        }
    }

    /// Queue the request's task. `control`: the claim a new chat gets;
    /// `held`: the chat's lock is held already.
    async fn enqueue(
        &self,
        controller: Controller,
        request: &ChatRequest,
        control: Option<Controller>,
        held: bool,
    ) -> Admitted {
        let mut task = self.task(controller, request, control).await;
        if controller.source == "whatsapp" {
            self.prepare(&mut task).await.map_err(Failed::Refused)?;
        }
        let _held = match held {
            true => None,
            false => Some(self.locks.hold(&request.chat_id).await),
        };
        // Where the router puts it: a sandbox chat's checkout is made ready first.
        let root = queue_place::place(&self.chats, &self.node, &mut task)
            .await
            .map_err(Failed::Refused)?;
        let added = match self.waiting_first(request).await {
            Ok(()) => self.add(&task, &root).await,
            Err(failed) => Err(failed),
        };
        match added {
            Err(failed) if self.is_queued(&request.id).await => {
                // What follows the queue runs after the request is in it.
                eprintln!("[messaging] Request admitted but queue notification failed: {failed:?}");
                Ok(())
            }
            added => added,
        }
    }

    /// The task, as Node's `enqueue` of the bridge makes it.
    async fn task(
        &self,
        controller: Controller,
        request: &ChatRequest,
        control: Option<Controller>,
    ) -> Js {
        let whatsapp = controller.source == "whatsapp";
        // A Teams request always goes on with its chat.
        let follow_up = !whatsapp || request.chat_id != format!("{QUEUE_PREFIX}{}", request.id);
        let mode = self.mode(follow_up.then_some(&*request.chat_id), request.mode.as_deref()).await;
        let mut payload = Js::obj(vec![
            ("kind", Js::str("chat")),
            ("mode", Js::str(mode)),
            ("prompt", Js::str(&request.text)),
            ("workspaceId", Js::str(&request.workspace_id)),
        ]);
        if !whatsapp {
            payload = Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", Js::str(mode)),
                ("processId", Js::str(&request.chat_id)),
                ("prompt", Js::str(&request.text)),
                ("workspaceId", Js::str(&request.workspace_id)),
            ]);
        } else if follow_up {
            payload.set("processId", Js::str(&request.chat_id));
        } else if request.mode.is_none() && is_group_id(&request.workspace_id) {
            payload.set("context", Js::obj(vec![("orchestrator", Js::Bool(true))]));
        }
        payload.set("relayRequestId", Js::str(&request.id));
        for (key, value) in &request.images {
            payload.set(key, value.clone());
        }
        let config = match whatsapp {
            true => Js::obj(vec![("effortTier", Js::str("medium"))]),
            false => Js::obj(vec![]),
        };
        let (id, chat) = (Js::str(&request.id), Js::str(&request.chat_id));
        let (repo, normal) = (Js::str(&request.workspace_id), Js::str("normal"));
        if !whatsapp {
            // Node's Teams `enqueue` takes no claim.
            return Js::obj(vec![
                ("id", id),
                ("type", Js::str("chat")),
                ("repoId", repo),
                ("processId", chat),
                ("priority", normal),
                ("payload", payload),
                ("config", config),
            ]);
        }
        let mut task = Js::obj(vec![
            ("id", id),
            ("processId", chat),
            ("type", Js::str("chat")),
            ("repoId", repo),
            ("payload", payload),
            ("config", config),
            ("priority", normal),
        ]);
        if let Some(control) = control {
            task.set("botControl", metadata_of(control));
        }
        task
    }

    /// The mode of the request's turn: the one it names, else that of the
    /// chat it goes on with (`chat`), or of its first task while that waits;
    /// Ask for a new chat or one that has none.
    async fn mode(&self, chat: Option<&str>, asked: Option<&str>) -> &'static str {
        let asked = asked.map(Js::str).unwrap_or(Js::Undef);
        let Some(chat) = chat else { return chat_mode(&asked).unwrap_or("ask") };
        if let Some(mode) = chat_mode(&asked) {
            return mode;
        }
        if matches!(asked, Js::Undef) {
            if let Some(task) = chat.strip_prefix(QUEUE_PREFIX) {
                let found = self.queues.read(None, |queue| queue.tasks.task(task).cloned());
                let task = found.into_iter().flatten().next();
                let queued = task.filter(|task| text(task, "status") == "queued");
                if let Some(mode) =
                    queued.and_then(|task| chat_mode(&task.prop("payload").prop("mode")))
                {
                    return mode;
                }
            }
        }
        let chat = chat.to_owned();
        let read = self.chats.transaction(move |database| head(database, &chat)).await;
        // A chat that can't be read has no mode of its own.
        let stored = read.ok().flatten().map(|chat| chat.prop("metadata").prop("mode"));
        stored.as_ref().and_then(chat_mode).unwrap_or("ask")
    }

    /// Settle a new task's provider, model, effort and files.
    pub(crate) async fn prepare(&self, task: &mut Js) -> Result<(), String> {
        let settings = new_chat_settings(&self.node, task).await.map_err(|error| match error {
            NoSettings::Query(error) => format!("Could not ask for the chat's settings: {error}"),
            NoSettings::Answer(error) => format!("Could not read the chat's settings: {error}"),
        })?;
        prepare_chat(task, &settings)?;
        let mut payload = task.prop("payload");
        save_attachments(&mut payload, &std::env::temp_dir())?;
        task.set("payload", payload);
        Ok(())
    }

    /// The chat's waiting messages get their tasks before the request does.
    async fn waiting_first(&self, request: &ChatRequest) -> Admitted {
        let chat = request.chat_id.clone();
        let read = self.chats.transaction(move |database| head(database, &chat)).await;
        let Some(head) = read.map_err(Failed::Refused)? else { return Ok(()) };
        let waiting = match head.prop("pendingMessages") {
            Js::Arr(waiting) if !waiting.is_empty() => waiting,
            _ => return Ok(()),
        };
        let body = json!({ "repoId": request.workspace_id, "create": true });
        let context = rpc::query_as::<Context>(&self.node, "queue-context", &body).await;
        let context = context
            .map_err(|error| Failed::Refused(format!("Could not find the queue: {error}")))?;
        let queue = context.queue.ok_or_else(|| {
            Failed::Refused(format!("no queue for the workspace {}", request.workspace_id))
        })?;
        for message in &waiting {
            let task = waiting_message::task(&head, message, &request.workspace_id, None);
            if self.is_queued(text(&task, "id")).await {
                continue;
            }
            let args = Js::Arr(vec![task]).stringify();
            let body = json!({ "queue": queue, "op": "enqueue", "args": args });
            rpc::query_and_wait(&self.node, "queue-change", &body)
                .await
                .map_err(|error| Failed::Unknown(format!("queueing a waiting message: {error}")))?;
        }
        Ok(())
    }

    /// Put the task in the queue of `root`.
    pub(crate) async fn add(&self, task: &Js, root: &str) -> Admitted {
        let task = task.stringify().ok_or_else(|| Failed::Refused("the task is empty".into()))?;
        let body = json!({ "task": task, "root": root });
        let added = rpc::query_and_wait(&self.node, "queue-add", &body)
            .await
            .map_err(|error| Failed::Unknown(format!("queueing the request: {error}")))?;
        match serde_json::from_value(added) {
            Ok(Added::Id(_)) => Ok(()),
            Ok(Added::Refused(why)) => Err(Failed::Refused(why)),
            Err(error) => Err(Failed::Unknown(format!("queueing the request: {error}"))),
        }
    }

    /// Whether a queue has the task, once every change Node made is here.
    pub(crate) async fn is_queued(&self, task: &str) -> bool {
        let body = json!({ "repoId": "", "create": false });
        if rpc::query(&self.node, "queue-context", &body).await.is_err() {
            return false;
        }
        self.queues.read(None, |queue| queue.tasks.task(task).is_some()).contains(&true)
    }

    async fn changed(&self, chat: &str) {
        let changed = json!({ "chatId": chat, "change": "updated" });
        rpc::send_event(&self.node, "chat-changed", &changed).await;
    }
}

/// A bridge's claim, as it is saved (`createBotControlMetadata`).
fn metadata_of(controller: Controller) -> Js {
    Js::obj(vec![
        ("state", Js::str("active")),
        ("source", Js::str(controller.source)),
        ("controllerKey", Js::str(controller.key)),
        ("controllerLabel", Js::str(controller.label)),
    ])
}

/// The bridge a saved claim names, or why it is invalid; its thread's address
/// does not count (`validateBotControlMetadata({...claim, externalThreadUrl: undefined})`).
fn owner(saved: &Js) -> Result<Controller, &'static str> {
    let fields = match saved {
        Js::Obj(fields) => fields.as_slice(),
        _ => &[],
    };
    let field = |key: &str| match saved.prop(key) {
        Js::Str(value) => Some(value),
        _ => None,
    };
    let mut keys: Vec<String> = fields.iter().map(|(key, _)| key.clone()).collect();
    if !keys.iter().any(|key| key == "externalThreadUrl") {
        keys.push("externalThreadUrl".into());
    }
    let claim = Claim {
        keys,
        state: field("state"),
        source: field("source"),
        controller_key: field("controllerKey"),
        controller_label: field("controllerLabel"),
        has_thread_url: false,
        thread_url: None,
    };
    control::validate(&claim)
}

fn head(database: &Database, chat: &str) -> Result<Option<Js>, Error> {
    Ok(get_process_head_json(database, chat, true)?.as_deref().and_then(Js::parse))
}

/// Write the chat's `metadata`, made from `read`: what others changed since
/// stays.
fn write_metadata(database: &Database, chat: &str, metadata: &Js, read: &Js) -> Result<(), Error> {
    let updates = Js::obj(vec![("metadata", metadata.clone())]).to_json();
    change_process_json(database, chat, &updates, &["metadata".into()], &read.to_json())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn whatsapp() -> Controller {
        control::controller("whatsapp").unwrap()
    }

    #[test]
    fn a_claim_is_what_node_saves() {
        assert_eq!(
            metadata_of(whatsapp()).to_json(),
            r#"{"state":"active","source":"whatsapp","controllerKey":"whatsapp-bridge","controllerLabel":"WhatsApp bridge"}"#
        );
    }

    #[test]
    fn a_saved_claim_names_its_bridge_whatever_its_thread() {
        let mut saved = metadata_of(whatsapp());
        assert_eq!(owner(&saved), Ok(whatsapp()));
        saved.set("externalThreadUrl", Js::str("not a url"));
        assert_eq!(owner(&saved), Ok(whatsapp()));
        let teams = Js::parse(
            r#"{"state":"active","source":"teams","controllerKey":"teams-bridge","controllerLabel":"Teams bridge"}"#,
        );
        assert_eq!(owner(&teams.unwrap()).map(|owner| owner.source), Ok("teams"));
    }

    #[test]
    fn a_damaged_claim_says_why_as_node_does() {
        let invalid = "Invalid bot control metadata";
        for saved in [r#""whatsapp""#, "null", "[]", r#"{"state":"active","source":"whatsapp"}"#] {
            assert_eq!(owner(&Js::parse(saved).unwrap()), Err(invalid), "{saved}");
        }
        let mut extra = metadata_of(whatsapp());
        extra.set("sender", Js::str("+1"));
        assert_eq!(owner(&extra), Err(invalid));
        let mut wrong = metadata_of(whatsapp());
        wrong.set("controllerLabel", Js::str("Teams bridge"));
        assert_eq!(owner(&wrong), Err("Invalid bot control controller identity"));
    }
}
