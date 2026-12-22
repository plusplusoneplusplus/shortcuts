//! N-API binding for the Teams answer relay's records and answer delivery
//! (`core::messaging::teams_receipts`, `teams_delivery`) and the Messages
//! view's settings (`core::messaging::teams_chats`). `src/teams-relay.ts`
//! wraps it. Every call is synchronous; receipts cross as JSON text.

use coc_native_core::messaging::teams_chats::{self, ChatSettings, GroupAlerts, StoreAccount};
use coc_native_core::messaging::teams_delivery::{self, RequestState, Step};
use coc_native_core::messaging::teams_receipts::{
    Admission, Admitted, EndedTask, Receipt, Release, TeamsReceipts, ThreadChat,
};
use coc_native_core::preferences::Val;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn failure(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

/// One receipt: its file, and its fields as JSON text.
#[napi(object)]
pub struct NativeTeamsReceipt {
    pub file: String,
    pub value: String,
}

impl From<&Receipt> for NativeTeamsReceipt {
    fn from(receipt: &Receipt) -> Self {
        Self { file: receipt.file.clone(), value: receipt.value.stringify().unwrap_or_default() }
    }
}

/// A receipt that is due, and the position to go on from.
#[napi(object)]
pub struct NativeTeamsDueReceipt {
    pub cursor: f64,
    pub receipt: NativeTeamsReceipt,
}

/// A message or thread in a channel.
#[napi(object)]
pub struct NativeTeamsMessageRef {
    pub team_id: String,
    pub channel_id: String,
    pub id: String,
}

impl NativeTeamsMessageRef {
    fn ids(&self) -> [&str; 3] {
        [&self.team_id, &self.channel_id, &self.id]
    }
}

/// What a thread's replies continue.
#[napi(object)]
pub struct NativeTeamsThreadChat {
    /// The chat was selected in the thread, not started by its first message.
    pub selected: bool,
    pub workspace_id: String,
    pub process_id: Option<String>,
    pub task_id: Option<String>,
    /// The thread's own binding was given up.
    pub released: bool,
    /// Every request to the chat was given up.
    pub chat_released: bool,
}

/// A request to take on.
#[napi(object)]
pub struct NativeTeamsAdmission {
    pub workspace_id: String,
    pub team_id: String,
    pub channel_id: String,
    pub message_id: String,
    pub root_id: String,
    pub task_id: String,
    pub process_id: String,
    pub request_id: Option<String>,
    pub admission_only: bool,
    pub pending: bool,
}

/// Exactly one field is set: the new receipt's `file`, or the task the
/// message was taken on as before.
#[napi(object)]
pub struct NativeTeamsAdmitted {
    pub file: Option<String>,
    pub duplicate_of: Option<String>,
}

/// A queue task that ended.
#[napi(object)]
pub struct NativeTeamsEndedTask {
    pub id: String,
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    pub request_id: Option<String>,
    pub status: String,
}

/// What giving up a binding takes: `done`, `shared` or `last`.
#[napi(object)]
pub struct NativeTeamsRelease {
    pub kind: String,
    /// The task that started the chat.
    pub origin: Option<String>,
}

/// What to do next with an answer: `source`, `send`, `done` or `stopped`.
#[napi(object)]
pub struct NativeTeamsAnswerStep {
    pub kind: String,
    /// What to send, or why the answer stopped.
    pub text: Option<String>,
}

impl From<Step> for NativeTeamsAnswerStep {
    fn from(step: Step) -> Self {
        let (kind, text) = match step {
            Step::NameSource => ("source", None),
            Step::Send(text) => ("send", Some(text)),
            Step::Done => ("done", None),
            Step::Stopped(reason) => ("stopped", Some(reason.to_owned())),
        };
        Self { kind: kind.into(), text }
    }
}

/// The Teams answer relay's records.
#[napi]
pub struct NativeTeamsReceipts {
    receipts: TeamsReceipts,
}

#[napi]
impl NativeTeamsReceipts {
    #[napi(constructor)]
    pub fn new(data_dir: String) -> Self {
        Self { receipts: TeamsReceipts::new(&data_dir) }
    }

    #[napi]
    pub fn load(&mut self, workspace_ids: Vec<String>, now: f64) -> Result<()> {
        self.receipts.load(&workspace_ids, now).map_err(failure)
    }

    #[napi]
    pub fn get(&self, file: String) -> Option<NativeTeamsReceipt> {
        self.receipts.get(&file).map(Into::into)
    }

    #[napi]
    pub fn set_status(&mut self, file: String, status: String) -> Result<()> {
        self.receipts.update(&file, &status, Vec::new()).map_err(failure)
    }

    /// Saves the task a follow-up runs as.
    #[napi]
    pub fn set_task(&mut self, file: String, task_id: String) -> Result<()> {
        let patch = vec![("taskId".to_owned(), Val::Str(task_id))];
        self.receipts.update(&file, "admitting", patch).map_err(failure)
    }

    #[napi]
    pub fn thread_roots(&self, team_id: String, channel_id: String) -> Vec<String> {
        self.receipts.thread_roots(&team_id, &channel_id)
    }

    #[napi]
    pub fn found_root(&mut self, root: NativeTeamsMessageRef) -> Result<()> {
        let [team_id, channel_id, id] = root.ids();
        self.receipts.found_root(team_id, channel_id, id).map_err(failure)
    }

    #[napi]
    pub fn thread(&self, root: NativeTeamsMessageRef) -> Option<NativeTeamsThreadChat> {
        let [team_id, channel_id, id] = root.ids();
        self.receipts.thread(team_id, channel_id, id).map(|chat| NativeTeamsThreadChat {
            selected: chat.selected,
            workspace_id: chat.workspace_id,
            process_id: chat.process_id,
            task_id: chat.task_id,
            released: chat.released,
            chat_released: chat.chat_released,
        })
    }

    #[napi]
    pub fn select(
        &mut self,
        root: NativeTeamsMessageRef,
        workspace_id: String,
        process_id: Option<String>,
        task_id: Option<String>,
        command_id: Option<String>,
        now: f64,
    ) -> Result<()> {
        let chat = ThreadChat {
            selected: true,
            workspace_id,
            process_id,
            task_id,
            released: false,
            chat_released: false,
        };
        self.receipts.select(root.ids(), &chat, command_id.as_deref(), now).map_err(failure)
    }

    #[napi]
    pub fn has_command(&self, root: NativeTeamsMessageRef, message_id: String) -> bool {
        self.receipts.has_command(root.ids(), &message_id)
    }

    #[napi]
    pub fn record_command(
        &mut self,
        root: NativeTeamsMessageRef,
        message_id: String,
    ) -> Result<()> {
        self.receipts.record_command(root.ids(), &message_id).map_err(failure)
    }

    #[napi]
    pub fn has_message(&self, message: NativeTeamsMessageRef, admitted_only: bool) -> bool {
        self.receipts.has_message(message.ids(), admitted_only)
    }

    #[napi]
    pub fn task_of(&self, message: NativeTeamsMessageRef) -> Option<String> {
        self.receipts.task_of(message.ids()).map(str::to_owned)
    }

    #[napi]
    pub fn is_own_reply(
        &self,
        root: NativeTeamsMessageRef,
        message_id: String,
        text: String,
    ) -> bool {
        self.receipts.is_own_reply(root.ids(), &message_id, &text)
    }

    #[napi]
    pub fn has_seen(&self, root: NativeTeamsMessageRef, message_id: String, at: f64) -> bool {
        self.receipts.has_seen(root.ids(), &message_id, at)
    }

    #[napi]
    pub fn record_seen(
        &mut self,
        root: NativeTeamsMessageRef,
        message_id: String,
        at: f64,
    ) -> Result<()> {
        self.receipts.record_seen(root.ids(), &message_id, at).map_err(failure)
    }

    #[napi]
    pub fn record_sent(&mut self, root: NativeTeamsMessageRef, message_id: String) -> Result<()> {
        self.receipts.record_sent(root.ids(), &message_id).map_err(failure)
    }

    #[napi]
    pub fn admit(
        &mut self,
        request: NativeTeamsAdmission,
        now: f64,
    ) -> Result<NativeTeamsAdmitted> {
        let request = Admission {
            workspace_id: request.workspace_id,
            team_id: request.team_id,
            channel_id: request.channel_id,
            message_id: request.message_id,
            root_id: request.root_id,
            task_id: request.task_id,
            process_id: request.process_id,
            request_id: request.request_id,
            admission_only: request.admission_only,
            pending: request.pending,
        };
        Ok(match self.receipts.admit(&request, now).map_err(failure)? {
            Admitted::New(file) => NativeTeamsAdmitted { file: Some(file), duplicate_of: None },
            Admitted::Duplicate(task) => {
                NativeTeamsAdmitted { file: None, duplicate_of: Some(task) }
            }
        })
    }

    #[napi]
    pub fn discard(&mut self, file: String) -> Result<()> {
        self.receipts.discard(&file).map_err(failure)
    }

    #[napi]
    pub fn acknowledge_task(&mut self, task_id: String) -> Result<()> {
        self.receipts.acknowledge_task(&task_id).map_err(failure)
    }

    #[napi]
    pub fn acknowledge_message(&mut self, message: NativeTeamsMessageRef) -> Result<Vec<String>> {
        self.receipts.acknowledge_message(message.ids()).map_err(failure)
    }

    #[napi]
    pub fn unsettled(&self) -> Vec<NativeTeamsReceipt> {
        self.receipts.unsettled().into_iter().map(Into::into).collect()
    }

    #[napi]
    pub fn starting(
        &self,
        team_id: String,
        channel_id: String,
        id: String,
    ) -> Option<NativeTeamsReceipt> {
        self.receipts.starting(&team_id, &channel_id, &id).map(Into::into)
    }

    #[napi]
    pub fn asking(&self, process_id: String, request_id: String) -> Option<NativeTeamsReceipt> {
        self.receipts.asking(&process_id, &request_id).map(Into::into)
    }

    #[napi]
    pub fn task_ended(&mut self, task: NativeTeamsEndedTask) -> Result<()> {
        let task = EndedTask {
            id: task.id,
            workspace_id: task.workspace_id,
            process_id: task.process_id,
            request_id: task.request_id,
            status: task.status,
        };
        self.receipts.task_ended(&task).map_err(failure)
    }

    #[napi]
    pub fn next_due(
        &self,
        cursor: f64,
        task_id: Option<String>,
        now: f64,
    ) -> Option<NativeTeamsDueReceipt> {
        let (cursor, receipt) = self.receipts.next_due(cursor as u64, task_id.as_deref(), now)?;
        Some(NativeTeamsDueReceipt { cursor: cursor as f64, receipt: receipt.into() })
    }

    #[napi]
    pub fn tasks_of(&self, process_id: String) -> Vec<String> {
        self.receipts.tasks_of(&process_id)
    }

    #[napi]
    pub fn next_retry(&self) -> Option<f64> {
        self.receipts.next_retry()
    }

    #[napi]
    pub fn start_answer(
        &mut self,
        file: String,
        text: String,
        source: Option<String>,
    ) -> Result<NativeTeamsAnswerStep> {
        self.receipts.start_answer(&file, &text, source.as_deref()).map(Into::into).map_err(failure)
    }

    #[napi]
    pub fn next_part(
        &mut self,
        file: String,
        source: Option<String>,
    ) -> Result<NativeTeamsAnswerStep> {
        self.receipts.next_part(&file, source.as_deref()).map(Into::into).map_err(failure)
    }

    #[napi]
    pub fn part_sent(&mut self, file: String, message_id: String, now: f64) -> Result<bool> {
        self.receipts.part_sent(&file, &message_id, now).map_err(failure)
    }

    /// Teams refused the send; returns whether it is tried again.
    #[napi]
    pub fn part_refused(
        &mut self,
        file: String,
        retry_after_ms: Option<f64>,
        now: f64,
    ) -> Result<bool> {
        self.receipts.refused(&file, retry_after_ms, now).map_err(failure)
    }

    #[napi]
    pub fn end_answer(&mut self, file: String) {
        self.receipts.end_answer(&file);
    }

    #[napi]
    pub fn file_of(&self, workspace_id: String, message: NativeTeamsMessageRef) -> Option<String> {
        self.receipts.file_of(&workspace_id, message.ids()).map(str::to_owned)
    }

    #[napi]
    pub fn releasing(&self, workspace_id: String, process_id: String) -> bool {
        self.receipts.releasing(&workspace_id, &process_id)
    }

    #[napi]
    pub fn unreleased(&self) -> Vec<NativeTeamsReceipt> {
        self.receipts.unreleased().into_iter().map(Into::into).collect()
    }

    #[napi]
    pub fn release(&self, file: String) -> Option<NativeTeamsRelease> {
        let (kind, origin) = match self.receipts.release(&file)? {
            Release::Done => ("done", None),
            Release::Shared => ("shared", None),
            Release::Last { origin } => ("last", origin),
        };
        Some(NativeTeamsRelease { kind: kind.into(), origin })
    }

    #[napi]
    pub fn set_release(&mut self, file: String, state: String) -> Result<()> {
        self.receipts.set_release(&file, &state).map_err(failure)
    }
}

/// What is known about a request and its chat.
#[napi(object)]
pub struct NativeTeamsRequestState {
    pub follow_up: bool,
    pub task_status: Option<String>,
    pub receipt_status: Option<String>,
    pub chat_status: Option<String>,
    pub turn_found: bool,
    pub answered: bool,
    pub closed: bool,
}

/// What to tell the thread: `wait`, `answer`, `failed` or `cancelled`.
#[napi]
pub fn teams_request_outcome(state: NativeTeamsRequestState) -> String {
    let state = RequestState {
        follow_up: state.follow_up,
        task_status: state.task_status.as_deref(),
        receipt_status: state.receipt_status.as_deref(),
        chat_status: state.chat_status.as_deref(),
        turn_found: state.turn_found,
        answered: state.answered,
        closed: state.closed,
    };
    teams_delivery::outcome(&state).name().into()
}

// ── Messages view ───────────────────────────────────────────────────────────

#[napi(object)]
pub struct NativeTeamsStoreAccount {
    pub provider: String,
    pub user_id: String,
}

#[napi(object)]
pub struct NativeTeamsChatSettings {
    /// `all`, `mentionsAndReplies` or `off`.
    pub groups: String,
    pub do_not_disturb: bool,
    pub muted: Vec<String>,
    pub store_account: Option<NativeTeamsStoreAccount>,
}

#[napi]
pub fn read_teams_chat_settings(file: String) -> NativeTeamsChatSettings {
    let settings = teams_chats::read_settings(&file);
    NativeTeamsChatSettings {
        groups: settings.groups.name().into(),
        do_not_disturb: settings.do_not_disturb,
        muted: settings.muted,
        store_account: settings.store_account.map(|account| NativeTeamsStoreAccount {
            provider: account.provider,
            user_id: account.user_id,
        }),
    }
}

#[napi]
pub fn save_teams_chat_settings(file: String, settings: NativeTeamsChatSettings) -> Result<()> {
    let settings = ChatSettings {
        groups: GroupAlerts::named(&settings.groups),
        do_not_disturb: settings.do_not_disturb,
        muted: settings.muted,
        store_account: settings
            .store_account
            .map(|account| StoreAccount { provider: account.provider, user_id: account.user_id }),
    };
    teams_chats::save_settings(&file, &settings).map_err(failure)
}

#[napi]
pub fn teams_store_conversation_id(chat_id: String) -> String {
    teams_chats::store_conversation_id(&chat_id)
}

#[napi]
pub fn teams_chat_id_from_store(conversation_id: String) -> Option<String> {
    teams_chats::chat_id_from_store(&conversation_id)
}

#[napi]
pub fn is_same_teams_user(a: String, b: String) -> bool {
    teams_chats::same_user(&a, &b)
}
