//! N-API binding for the replies to chat commands and the job notices of the
//! Teams and WhatsApp bridges (`core::messaging`). `src/messaging-commands.ts`
//! wraps it and applies each bridge's text styling to the segments.

use coc_native_core::messaging::control::{self, Claim};
use coc_native_core::messaging::notices::{self, AutoCompaction, Operation};
use coc_native_core::messaging::status::{self, Compaction, GitCounts, ProviderQuota, QuotaWindow};
use coc_native_core::messaging::topics::{self, RemoteRepo, RemoteServer, Topic, TopicTarget};
use napi::bindgen_prelude::Either;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::connector::{segments, NativeHelpSegment};

/// One chat of a topic list; times are epoch milliseconds.
#[napi(object)]
pub struct NativeChatTopic {
    pub id: String,
    pub status: Option<String>,
    pub title: Option<String>,
    pub custom_title: Option<String>,
    pub prompt_preview: Option<String>,
    pub activity: Option<f64>,
    pub created: Option<f64>,
    pub pinned: Option<bool>,
    pub workspace_id: Option<String>,
    pub repo: Option<String>,
    pub current: Option<bool>,
}

impl From<NativeChatTopic> for Topic {
    fn from(topic: NativeChatTopic) -> Self {
        Self {
            id: topic.id,
            status: topic.status,
            title: topic.title,
            custom_title: topic.custom_title,
            prompt_preview: topic.prompt_preview,
            activity: topic.activity,
            created: topic.created,
            pinned: topic.pinned.unwrap_or(false),
            workspace_id: topic.workspace_id.unwrap_or_default(),
            repo: topic.repo,
            current: topic.current.unwrap_or(false),
        }
    }
}

fn topics_of(topics: Vec<NativeChatTopic>) -> Vec<Topic> {
    topics.into_iter().map(Topic::from).collect()
}

/// Indexes of the topics the local list shows, in order.
#[napi]
pub fn pick_local_chat_topics(
    topics: Vec<NativeChatTopic>,
    workspace_ids: Vec<String>,
    now: f64,
) -> Vec<u32> {
    let picked = topics::pick_local_topics(&topics_of(topics), &workspace_ids, now);
    picked.into_iter().map(|index| index as u32).collect()
}

/// The local `list topics` reply.
#[napi]
pub fn local_chat_topic_list(
    topics: Vec<NativeChatTopic>,
    verbose: bool,
    prefix: String,
    now: f64,
) -> Vec<NativeHelpSegment> {
    segments(topics::local_topic_list(&topics_of(topics), verbose, &prefix, now))
}

/// A chat named by a `select topic` argument.
#[napi(object)]
pub struct NativeChatTopicRef {
    pub workspace_id: String,
    pub process_id: String,
}

/// What a `select topic` argument names: a 1-based position, or candidates.
#[napi]
pub fn chat_topic_target(
    arg: String,
    workspace_ids: Vec<String>,
) -> Either<f64, Vec<NativeChatTopicRef>> {
    match topics::topic_target(&arg, &workspace_ids) {
        TopicTarget::Position(index) => Either::A(index),
        TopicTarget::Chats(chats) => Either::B(
            chats
                .into_iter()
                .map(|(workspace_id, process_id)| NativeChatTopicRef { workspace_id, process_id })
                .collect(),
        ),
    }
}

#[napi(object)]
pub struct NativeChatWorkspace {
    pub id: String,
    pub name: Option<String>,
    pub root_path: Option<String>,
}

/// Index of the workspace a `select repo` argument names.
#[napi]
pub fn find_chat_workspace(workspaces: Vec<NativeChatWorkspace>, arg: String) -> Option<u32> {
    let workspaces: Vec<_> = workspaces.into_iter().map(|ws| (ws.id, ws.name)).collect();
    topics::find_workspace(&workspaces, &arg).map(|index| index as u32)
}

/// The `list repos` reply.
#[napi]
pub fn chat_repo_list(workspaces: Vec<NativeChatWorkspace>) -> Vec<NativeHelpSegment> {
    let repos: Vec<_> = workspaces
        .into_iter()
        .map(|ws| (ws.name.unwrap_or_else(|| ws.id.clone()), ws.root_path.unwrap_or(ws.id)))
        .collect();
    segments(topics::repo_list(&repos))
}

#[napi(object)]
pub struct NativeChatRemoteServer {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub online: bool,
}

fn servers_of(servers: Vec<NativeChatRemoteServer>) -> Vec<RemoteServer> {
    let server = |s: NativeChatRemoteServer| RemoteServer {
        id: s.id,
        name: s.name,
        kind: s.kind,
        online: s.online,
    };
    servers.into_iter().map(server).collect()
}

/// A remote repo, with the reference and server name it is listed under.
#[napi(object)]
pub struct NativeChatRemoteRepo {
    #[napi(js_name = "ref")]
    pub reference: Option<String>,
    pub server_id: String,
    pub server: Option<String>,
    pub workspace_id: String,
    pub name: String,
    pub online: Option<bool>,
}

impl From<NativeChatRemoteRepo> for RemoteRepo {
    fn from(repo: NativeChatRemoteRepo) -> Self {
        Self {
            reference: repo.reference.unwrap_or_default(),
            server_id: repo.server_id,
            server: repo.server.unwrap_or_default(),
            workspace_id: repo.workspace_id,
            name: repo.name,
            online: repo.online.unwrap_or(false),
        }
    }
}

impl From<RemoteRepo> for NativeChatRemoteRepo {
    fn from(repo: RemoteRepo) -> Self {
        Self {
            reference: Some(repo.reference),
            server_id: repo.server_id,
            server: Some(repo.server),
            workspace_id: repo.workspace_id,
            name: repo.name,
            online: None,
        }
    }
}

fn repos_of(repos: Vec<NativeChatRemoteRepo>) -> Vec<RemoteRepo> {
    repos.into_iter().map(RemoteRepo::from).collect()
}

#[napi(object)]
pub struct NativeChatRemoteList {
    pub reply: Vec<NativeHelpSegment>,
    /// The numbered repos, for later `list topics <n.m>` commands.
    pub repos: Vec<NativeChatRemoteRepo>,
}

/// The `list remotes` reply.
#[napi]
pub fn chat_remote_list(
    servers: Vec<NativeChatRemoteServer>,
    repos: Vec<NativeChatRemoteRepo>,
) -> NativeChatRemoteList {
    let (reply, repos) = topics::remote_list(&servers_of(servers), &repos_of(repos));
    NativeChatRemoteList {
        reply: segments(reply),
        repos: repos.into_iter().map(Into::into).collect(),
    }
}

/// Whether a remote reference is an `n.m` number.
#[napi]
pub fn is_numbered_chat_remote(reference: String) -> bool {
    topics::is_numbered_reference(&reference)
}

/// The repo an `n.m` number names, or the reply.
#[napi]
pub fn numbered_chat_remote(
    reference: String,
    listed: Option<Vec<NativeChatRemoteRepo>>,
) -> Either<String, NativeChatRemoteRepo> {
    remote(topics::numbered_remote(&reference, listed.map(repos_of).as_deref()))
}

/// The repo a `name@server` reference names, or the reply.
#[napi]
pub fn named_chat_remote(
    reference: String,
    servers: Vec<NativeChatRemoteServer>,
    repos: Vec<NativeChatRemoteRepo>,
) -> Either<String, NativeChatRemoteRepo> {
    remote(topics::named_remote(&reference, &servers_of(servers), &repos_of(repos)))
}

fn remote(found: std::result::Result<RemoteRepo, String>) -> Either<String, NativeChatRemoteRepo> {
    match found {
        Ok(repo) => Either::B(repo.into()),
        Err(reply) => Either::A(reply),
    }
}

/// The `list topics <reference>` reply for a remote repo.
#[napi]
pub fn remote_chat_topic_list(
    repo: NativeChatRemoteRepo,
    reference: String,
    topics: Vec<NativeChatTopic>,
    verbose: bool,
    now: f64,
) -> Vec<NativeHelpSegment> {
    segments(topics::remote_topic_list(&repo.into(), &reference, topics_of(topics), verbose, now))
}

#[napi(object)]
pub struct NativeChatQuotaWindow {
    #[napi(js_name = "type")]
    pub kind: String,
    pub unlimited: bool,
    pub remaining: Option<f64>,
    pub reset_date: Option<String>,
}

#[napi(object)]
pub struct NativeChatProviderQuota {
    pub id: String,
    pub failed: bool,
    pub windows: Vec<NativeChatQuotaWindow>,
}

/// The `quota` reply.
#[napi]
pub fn chat_quota_reply(providers: Vec<NativeChatProviderQuota>, now_ms: f64) -> String {
    let window = |w: NativeChatQuotaWindow| QuotaWindow {
        kind: w.kind,
        unlimited: w.unlimited,
        remaining: w.remaining,
        reset_date: w.reset_date,
    };
    let providers: Vec<_> = providers
        .into_iter()
        .map(|p| ProviderQuota {
            id: p.id,
            failed: p.failed,
            windows: p.windows.into_iter().map(window).collect(),
        })
        .collect();
    status::quota_reply(&providers, now_ms)
}

#[napi(object)]
pub struct NativeChatGitChanges {
    /// Porcelain v1 lines for `parseGitStatusPorcelain`.
    pub ordinary: String,
    pub conflicts: u32,
    pub tracking: bool,
}

/// Split `git status` output into ordinary changes and conflicts.
#[napi]
pub fn chat_git_changes(v2: String, v1: String) -> NativeChatGitChanges {
    let changes = status::git_changes(&v2, &v1);
    NativeChatGitChanges {
        ordinary: changes.ordinary,
        conflicts: changes.conflicts,
        tracking: changes.tracking,
    }
}

#[napi(object)]
pub struct NativeChatGitCounts {
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub conflicts: u32,
    pub ahead: Option<f64>,
}

/// One repo's status in a few words.
#[napi]
pub fn chat_git_summary(counts: NativeChatGitCounts) -> String {
    status::git_summary(&GitCounts {
        staged: counts.staged,
        unstaged: counts.unstaged,
        untracked: counts.untracked,
        conflicts: counts.conflicts,
        ahead: counts.ahead,
    })
}

/// Why a repo's status could not be read, without the error itself.
#[napi]
pub fn chat_git_failure(message: String) -> String {
    status::git_failure(&message).into()
}

/// The `git status` reply.
#[napi]
pub fn chat_git_reply(repos: u32, lines: Vec<String>) -> String {
    status::git_reply(repos, &lines)
}

/// The `compact` reply; `queued` is `queued`, `running`, or absent once done.
#[napi]
pub fn chat_compact_reply(
    title: String,
    queued: Option<String>,
    tokens_before: Option<f64>,
    tokens_after: Option<f64>,
) -> String {
    let outcome = match queued {
        Some(state) => Compaction::Queued(state == "running"),
        None => Compaction::Done(tokens_before.zip(tokens_after)),
    };
    status::compact_reply(&title, outcome)
}

/// The line of a job notice; `operation` is absent, `compact` or `auto`.
#[napi]
pub fn chat_job_notice_line(
    repo: String,
    title: String,
    operation: Option<String>,
    status: String,
) -> String {
    let operation = match operation.as_deref() {
        Some("auto") => Operation::AutoCompaction,
        Some(_) => Operation::Compaction,
        None => Operation::Job,
    };
    notices::notice_line(&repo, &title, operation, &status)
}

#[napi(object)]
pub struct NativeChatAutoCompaction {
    pub status: String,
    pub started: bool,
    pub messages_removed: Option<f64>,
    pub tokens_removed: Option<f64>,
    pub outcome: Option<String>,
    pub paused: bool,
}

/// The notice detail of an automatic compaction.
#[napi]
pub fn chat_auto_compaction_detail(run: NativeChatAutoCompaction) -> String {
    notices::auto_compaction_detail(&AutoCompaction {
        status: run.status,
        started: run.started,
        messages_removed: run.messages_removed,
        tokens_removed: run.tokens_removed,
        outcome: run.outcome,
        paused: run.paused,
    })
}

/// A bridge's fixed identity in `metadata.botControl`.
#[napi(object)]
pub struct NativeBotController {
    pub source: String,
    pub key: String,
    pub label: String,
}

impl From<control::Controller> for NativeBotController {
    fn from(controller: control::Controller) -> Self {
        Self {
            source: controller.source.into(),
            key: controller.key.into(),
            label: controller.label.into(),
        }
    }
}

/// The controller of a bridge.
#[napi]
pub fn bot_controller(source: String) -> Result<NativeBotController> {
    let controller = control::controller(&source);
    let unknown = || Error::new(Status::InvalidArg, "Unknown bot control source".to_owned());
    Ok(controller.ok_or_else(unknown)?.into())
}

/// Saved control metadata; values that are not strings are absent.
#[napi(object)]
pub struct NativeBotControlClaim {
    pub keys: Vec<String>,
    pub state: Option<String>,
    pub source: Option<String>,
    pub controller_key: Option<String>,
    pub controller_label: Option<String>,
    pub has_thread_url: bool,
    pub thread_url: Option<String>,
}

/// The controller a claim names, or why it is invalid.
#[napi]
pub fn validate_bot_control_claim(
    claim: NativeBotControlClaim,
) -> Either<String, NativeBotController> {
    let claim = Claim {
        keys: claim.keys,
        state: claim.state,
        source: claim.source,
        controller_key: claim.controller_key,
        controller_label: claim.controller_label,
        has_thread_url: claim.has_thread_url,
        thread_url: claim.thread_url,
    };
    match control::validate(&claim) {
        Ok(controller) => Either::B(controller.into()),
        Err(message) => Either::A(message.into()),
    }
}
