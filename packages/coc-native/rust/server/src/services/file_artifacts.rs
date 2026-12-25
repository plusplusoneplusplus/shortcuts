//! `coc.v1.FileService` on artifacts roots (`ROOT_KIND_ARTIFACTS`): the
//! artifact and canvas records a project, repo or chat keeps, as files whose
//! path is a document id. Answered for `file_service`. The records are
//! `coc_native_core::canvas::CanvasStore`, whose changes run under a lock this
//! process shares with Node.
//!
//! After a save here Node hears `artifact-saved`, to tell the open pages and
//! the chat's timeline.
//!
//! A Kusto canvas runs here (`crate::kusto`) as its chat's own query tool
//! would. Node says before the run and again before it is stored whether that
//! chat may (`kusto-run`); a caller that goes away stores nothing.
//!
//! A bare record id from a chat that runs on another server is read there, over
//! the event channel.
//!
//! Left to Node, decided before any work: opening an extension's canvas while
//! Node runs the extensions.

use std::time::Duration;

use base64::alphabet::URL_SAFE;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, URL_SAFE_NO_PAD};
use base64::engine::DecodePaddingMode;
use base64::Engine;
use coc_api::v1::run_canvas_request::Op;
use coc_api::v1::{
    CreateFileRequest, DocumentInfo, DocumentKind, ExtensionOpen, File, GetFileRequest, GetFileResponse,
    ListFilesRequest, ListFilesResponse, Root, RootKind, RunCanvasRequest, RunCanvasResponse,
    UpdateFileRequest,
};
use coc_api::{Message, Name};
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::canvas::edits::{save, SaveOutcome};
use coc_native_core::canvas::{fsx::Failure, js, location::FOLDER_MISSING, CanvasStore};
use coc_native_core::canvas::ids::{is_artifact_canvas_type, is_valid_canvas_id};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_process_head_json;
use coc_native_core::transcripts::json::Json;
use serde::Deserialize;
use serde_json::json;

use super::comment_service::log_skipped;
use super::file_roots::Roots;
use super::file_service::{blocking, chat_database, invalid, required, GET_FILE, LIST_FILES};
use super::sandbox_messages::{text, time};
use super::sandbox_threads::chat_elsewhere;
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::canvas_extensions::CanvasExtensions;
use crate::chat_database::ChatDatabase;
use crate::chats::GLOBAL_WORKSPACE;
use crate::kusto::{CanvasRun, Kusto, NotSaved, Overrides, Settings};
use crate::peer_links::PeerLinks;
use crate::peer_rpc_client::PeerClient;
use crate::remote_servers::RemoteServers;
use crate::rpc;

/// `atob`: the padding and the spare bits may be anything.
const DOCUMENT_ID: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

/// The type of an extension's canvas.
const EXTENSION_CANVAS: &str = "copilot-extension";
/// Formats a phone can edit as text.
const EDITABLE_FORMATS: [&str; 4] = ["markdown", "code", "svg", "html"];
/// How long the query of a canvas the user runs may take.
const RUN_LIMIT: Duration = Duration::from_secs(30);
/// How long another server may take to answer.
const OTHER_SERVER_LIMIT: Duration = Duration::from_secs(10);

/// Node's answer about a run (coc's `server/kusto/front-registration.ts`).
#[derive(Deserialize)]
struct MayRun {
    #[serde(flatten)]
    settings: Settings,
    /// Why the canvas's chat can't have it run. Nothing is stored then.
    refused: Option<String>,
    /// Why the chat's query tool may not run. The canvas shows it.
    denied: Option<String>,
}

#[derive(Clone)]
pub struct Artifacts {
    pub roots: Roots,
    /// The chat database, when this process owns it.
    pub chats: Option<ChatDatabase>,
    pub kusto: Kusto,
    /// The canvas extensions, when this process runs them.
    pub extensions: Option<CanvasExtensions>,
    /// The other servers and the channel to them, for the records of chats there.
    pub others: Option<(RemoteServers, PeerLinks)>,
}

/// A chat on another server: that server, and the chat's id there.
struct Elsewhere {
    server: PeerClient,
    chat: String,
}

impl Elsewhere {
    async fn ask<A: Message + Name + Default>(
        &self,
        method: &str,
        request: &impl Name,
    ) -> Result<A, Answer> {
        self.server.call(method, request).await.map_err(|error| {
            let code = error.code.as_deref().map_or(Code::Unavailable, Code::named);
            ConnectError::new(code, error.message).into()
        })
    }

    fn root(&self) -> Option<Root> {
        let kind = RootKind::Artifacts.into();
        Some(Root { kind, name: self.chat.clone(), ..Root::default() })
    }
}

/// The workspace a root names, and the chat its records are of, if any.
struct Scope {
    workspace: String,
    chat: String,
}

/// The records on disk, and the chats that wrote them.
struct Records {
    store: CanvasStore,
    chats: Option<ChatDatabase>,
}

/// One record: its workspace, its id and what is stored.
struct Found {
    workspace: String,
    id: String,
    record: Json,
}

impl Artifacts {
    /// Runs `work` on the records, off the async threads.
    async fn with<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Records) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        let (data_dir, chats) = (self.roots.data_dir().await?, self.chats.clone());
        blocking(move || {
            // One for each call: a store does not lock out its own threads.
            let records = Records { store: CanvasStore::new(&data_dir), chats };
            let done = work(&records);
            log_skipped(&records.store);
            done
        })
        .await
    }

    /// The other server that has the bare record id `id` of an `artifact://`
    /// link in `chat`: the one the chat runs on, unless the chat's workspace
    /// here has the record.
    async fn elsewhere(&self, id: &str, chat: &str) -> Result<Option<Elsewhere>, Answer> {
        let Some((servers, links)) = self.others.as_ref().filter(|_| !chat.is_empty()) else {
            return Ok(None);
        };
        if document(id).is_some() || !is_valid_canvas_id(id) {
            return Ok(None);
        }
        let (id, of) = (id.to_owned(), chat.to_owned());
        let places = self.with(move |records| {
            if records.of_chat(&id, &of)?.is_some() {
                return Ok(Vec::new());
            }
            chat_elsewhere(&records.database()?, &of).map_err(|error| failed("reading the threads", error))
        });
        let places = places.await?;
        if places.is_empty() {
            return Ok(None);
        }
        let servers = servers.list();
        Ok(places.into_iter().find_map(|(server, chat)| {
            let server = servers.iter().find(|known| known.prop("id") == Js::Str(server.clone()))?;
            let server = PeerClient::new(links, server, OTHER_SERVER_LIMIT).ok()?;
            Some(Elsewhere { server, chat })
        }))
    }

    /// Tells Node of a record saved here.
    async fn saved(&self, saved: Found) -> File {
        let body = json!({ "repoId": saved.workspace, "artifactId": saved.id });
        rpc::send_event(&self.roots.node, "artifact-saved", &body).await;
        file_of(&saved.record)
    }

    pub async fn list(self, req: ListFilesRequest) -> Result<ListFilesResponse, Answer> {
        let root = req.root.unwrap_or_default();
        if req.versions {
            required(&req.path, "path")?;
            if let Some(there) = self.elsewhere(&req.path, &root.name).await? {
                let (path, root) = (req.path, there.root());
                let asked = ListFilesRequest { root, path, versions: true, ..Default::default() };
                return there.ask(LIST_FILES, &asked).await;
            }
            return self
                .with(move |records| {
                    let found = records.find(&req.path, &root.name)?;
                    let head = file_of(&found.record);
                    let mut versions = records.store.list_versions(&found.workspace, &found.id).map_err(unusable)?;
                    versions.sort_by(|a, b| {
                        let revision = |version: &Json| js::to_number(js::get(version, "revision"));
                        revision(b).total_cmp(&revision(a))
                    });
                    let files = versions.iter().map(|version| version_of(&head, version)).collect();
                    Ok(ListFilesResponse { files, ..Default::default() })
                })
                .await;
        }
        self.with(move |records| {
            let scope = records.scope(root)?;
            let chat = Some(scope.chat.as_str()).filter(|chat| !chat.is_empty());
            let mut files: Vec<File> = records
                .store
                .list_canvases(&scope.workspace, chat)
                .map_err(unusable)?
                .iter()
                .filter(|record| is_artifact_canvas_type(field(record, "type")) != req.canvases)
                .map(file_of)
                .collect();
            // Records keep the store's newest-first order on ties.
            files.sort_by_key(|file| {
                std::cmp::Reverse(file.updated_at.as_ref().map_or(0, |at| at.seconds))
            });
            Ok(ListFilesResponse { files, ..Default::default() })
        })
        .await
    }

    pub async fn get(self, req: GetFileRequest) -> Result<GetFileResponse, Answer> {
        required(&req.path, "path")?;
        let chat = req.root.unwrap_or_default().name;
        if let Some(there) = self.elsewhere(&req.path, &chat).await? {
            let (path, revision, root) = (req.path, req.revision, there.root());
            let asked = GetFileRequest { root, path, revision, ..Default::default() };
            return there.ask(GET_FILE, &asked).await;
        }
        self.with(move |records| {
            let found = records.find(&req.path, &chat)?;
            let head = file_of(&found.record);
            let (file, content) = if req.revision.is_empty() {
                (head, field(&found.record, "content").to_owned())
            } else {
                let digits = req.revision.bytes().all(|byte| byte.is_ascii_digit());
                let version = match digits.then(|| js::string_to_number(&req.revision)) {
                    Some(revision) => records
                        .store
                        .get_version(&found.workspace, &found.id, revision)
                        .map_err(unusable)?,
                    None => None,
                };
                let version = version
                    .ok_or_else(|| not_found(format!("version {} not found", req.revision)))?;
                (version_of(&head, &version), field(&version, "content").to_owned())
            };
            Ok(GetFileResponse { file: Some(file), content, ..Default::default() })
        })
        .await
    }

    pub async fn create(self, req: CreateFileRequest) -> Result<File, Answer> {
        let kusto = req.format == "kusto";
        let refused = kusto && !self.kusto_enabled().await?;
        let made = self.with(move |records| {
            let scope = records.scope(req.root.unwrap_or_default())?;
            if refused {
                return Err(turned_off());
            }
            if !matches!(req.format.as_str(), "" | "markdown" | "kusto") {
                let message = "only Markdown artifacts and Kusto canvases can be created";
                return Err(invalid(message));
            }
            let title = match js_trim(&req.name) {
                "" if kusto => "Kusto Query",
                "" => "Untitled artifact",
                title => title,
            };
            let mut input = vec![
                ("workspaceId".to_owned(), Json::Str(scope.workspace.clone())),
                (
                    "type".to_owned(),
                    Json::Str(if kusto { "kusto" } else { "markdown" }.to_owned()),
                ),
                ("title".to_owned(), Json::Str(title.to_owned())),
                ("content".to_owned(), Json::Str(req.content)),
                ("editor".to_owned(), Json::Str("user".to_owned())),
            ];
            if !scope.chat.is_empty() {
                input.push(("processId".to_owned(), Json::Str(scope.chat)));
            }
            let record = records
                .store
                .create_canvas(&Json::Obj(input), &iso_from_millis(now_millis()))
                .map_err(|error| refused_or("creating the artifact", error))?;
            let id = field(&record, "id").to_owned();
            Ok(Found { workspace: scope.workspace, id, record })
        });
        let made = made.await?;
        Ok(self.saved(made).await)
    }

    pub async fn update(self, req: UpdateFileRequest) -> Result<File, Answer> {
        let mask = req.update_mask.clone().unwrap_or_default().paths;
        if mask.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        if let Some(unknown) = mask.iter().find(|field| *field != "content" && *field != "name") {
            return Err(invalid(format!("can't update {unknown}")));
        }
        required(&req.path, "path")?;
        let saved = self.with(move |records| {
            let place = document(&req.path)
                .ok_or_else(|| not_found(format!("document {} not found", req.path)))?;
            let mut found = records.record(place, &req.path)?;
            let has = |field: &str| mask.iter().any(|name| name == field);
            let mut input = Vec::new();
            if has("content") {
                input.push(("content".to_owned(), Json::Str(req.content)));
            }
            if has("name") {
                let title = req.file.unwrap_or_default().name;
                input.push(("title".to_owned(), Json::Str(title)));
            }
            let base = (!req.base_revision.is_empty())
                .then(|| js::string_to_number(&req.base_revision))
                .filter(|base| base.is_finite());
            if let Some(base) = base {
                input.push(("expectedRevision".to_owned(), Json::Num(base)));
            }
            let now = iso_from_millis(now_millis());
            let outcome =
                save(&records.store, &found.workspace, &found.id, &Json::Obj(input), &now);
            match outcome.map_err(|error| refused_or("saving the document", error))? {
                SaveOutcome::Ok(record) => {
                    found.record = record;
                    Ok(found)
                }
                SaveOutcome::NotFound => {
                    Err(not_found(format!("document {} not found", req.path)))
                }
                SaveOutcome::RevisionConflict(revision, _) => {
                    let revision = js::to_js_string(&revision);
                    let message = format!("document changed: now at revision {revision}");
                    Err(ConnectError::new(Code::Aborted, message).into())
                }
                SaveOutcome::Invalid(error) => {
                    let read_only = error.to_ascii_lowercase().contains("read-only");
                    let code =
                        if read_only { Code::FailedPrecondition } else { Code::InvalidArgument };
                    Err(ConnectError::new(code, error).into())
                }
            }
        });
        let saved = saved.await?;
        Ok(self.saved(saved).await)
    }

    async fn kusto_enabled(&self) -> Result<bool, Answer> {
        let settings = Settings::ask(&self.roots.node).await;
        settings.map(|settings| settings.enabled).map_err(|error| failed("reading the Kusto settings", error))
    }

    async fn may_run(&self, record: &Json) -> Result<MayRun, Answer> {
        let chat = json!({
            "repoId": field(record, "workspaceId"), "chatId": field(record, "processId"),
        });
        rpc::query_as(&self.roots.node, "kusto-run", &chat).await.map_err(|error| node_query_failed("whether the canvas may run", error))
    }

    pub async fn run(self, req: RunCanvasRequest) -> Result<RunCanvasResponse, Answer> {
        if !super::file_service::of_artifacts(req.root.as_ref()) {
            return Err(invalid("canvases run in an artifacts root"));
        }
        let asked = match req.op {
            Some(Op::Kusto(asked)) => asked,
            Some(Op::OpenExtension(asked)) => {
                let extensions = self.extensions.clone().ok_or(Answer::Decline)?;
                let chat = req.root.unwrap_or_default().name;
                return self.open_extension(extensions, chat, req.path, asked).await;
            }
            None => return Err(invalid("op is required")),
        };
        required(&req.path, "path")?;
        let gone = || not_found(format!("document {} not found", req.path));
        let place = document(&req.path).ok_or_else(gone)?;
        let path = req.path.clone();
        let found = self.with(move |records| records.record(place, &path)).await?;
        let overrides = Overrides {
            query: asked.query,
            cluster_url: asked.cluster_url,
            database: asked.database,
        };
        let refused = |error: NotSaved| -> Answer {
            match error {
                NotSaved::WrongType => invalid("only Kusto canvases run"),
                NotSaved::Changed(revision) => {
                    let message = format!("document changed: now at revision {revision}");
                    ConnectError::new(Code::Aborted, message).into()
                }
                NotSaved::Failed(error) => {
                    let message = format!("Failed to persist run: {error}");
                    ConnectError::new(Code::Internal, message).into()
                }
            }
        };
        let run = CanvasRun::of(found.record.clone(), overrides).map_err(refused)?;
        let allowed = self.may_run(&found.record).await?;
        if !allowed.settings.enabled {
            return Err(turned_off());
        }
        if let Some(refusal) = allowed.refused {
            return Err(refused(NotSaved::Failed(refusal)));
        }
        let outcome = match (run.query(), allowed.denied) {
            (Err(missing), _) => Err(missing),
            (_, Some(denial)) => Err(denial),
            (Ok(query), None) => {
                let answer = self.kusto.query(&allowed.settings, query);
                let answer = tokio::time::timeout(RUN_LIMIT, answer).await;
                answer.unwrap_or_else(|_| Err("Tool script timed out".to_owned()))
            }
        };
        // The chat may be gone, or Kusto turned off, since the query started.
        let still = self.may_run(&found.record).await?;
        let disabled = || "Kusto is disabled on the server host.".to_owned();
        if let Some(refusal) = still.refused.or((!still.settings.enabled).then(disabled)) {
            return Err(refused(NotSaved::Failed(refusal)));
        }
        let folder = self.roots.data_dir().await?;
        // To its end from here on: the pages hear of what is stored.
        let stored = tokio::spawn(async move {
            let saved = blocking(move || Ok(run.save(&folder, "user", outcome))).await?;
            Ok::<_, Answer>(match saved {
                Ok((record, _)) => {
                    let content = field(&record, "content").to_owned();
                    let file = self.saved(Found { record, ..found }).await;
                    Ok(RunCanvasResponse { file: Some(file), content, ..Default::default() })
                }
                Err(error) => Err(error),
            })
        });
        let stored = stored.await.map_err(|error| failed("storing the run", error))??;
        stored.map_err(refused)
    }

    /// Opens the canvas `path` of an extension, or without one the first canvas
    /// of an extension in `chat`.
    async fn open_extension(
        self,
        extensions: CanvasExtensions,
        chat: String,
        path: String,
        asked: ExtensionOpen,
    ) -> Result<RunCanvasResponse, Answer> {
        let off = || not_found("Canvas extensions are turned off".into());
        let refuse = |message: String| ConnectError::new(Code::FailedPrecondition, message);
        let (owner, canvas) = if path.is_empty() {
            if chat.is_empty() || asked.extension_key.is_empty() {
                return Err(invalid(
                    "path, or root.name (a chat) and extension_key, required",
                ));
            }
            if !extensions.enabled() {
                return Err(off());
            }
            let root = Root { name: chat, ..Root::default() };
            let scope = self.with(move |records| records.scope(root)).await?;
            (Owner { workspace_id: scope.workspace, process_id: scope.chat }, None)
        } else {
            let place = document(&path);
            let place = place.ok_or_else(|| not_found(format!("document {path} not found")))?;
            if !is_valid_canvas_id(&place.1) {
                return Err(invalid("Invalid canvas ID"));
            }
            if !extensions.enabled() {
                return Err(off());
            }
            let of = place.clone();
            let found = self.with(move |records| {
                records.store.get_canvas(&of.0, &of.1).map_err(unusable)
            });
            let found = found.await?.filter(|canvas| field(canvas, "type") == EXTENSION_CANVAS);
            let found = found.ok_or_else(|| not_found("Canvas not found".into()))?;
            let chat = field(&found, "processId");
            if chat.is_empty() {
                return Err(refuse("Canvas has no owning conversation".into()).into());
            }
            (Owner { workspace_id: place.0, process_id: chat.to_owned() }, Some(place.1))
        };
        let workspace = owner.workspace_id.clone();
        let opened = extensions.open_page(owner, canvas, asked.extension_key, asked.reload).await;
        let opened = opened.map_err(|error| refuse(error.shown()))?;
        let id = text(&opened.prop("canvasId"));
        let record = self.with(move |records| {
            records.store.get_canvas(&workspace, &id).map_err(unusable)
        });
        let record = record.await?;
        let record =
            record.ok_or_else(|| refuse("Canvas record is missing after opening".into()))?;
        Ok(RunCanvasResponse {
            file: Some(file_of(&record)),
            url: text(&opened.prop("url")),
            embed: text(&opened.prop("embed")),
            instance_id: text(&opened.prop("instanceId")),
            extension_key: text(&opened.prop("extensionKey")),
            ..Default::default()
        })
    }
}

/// `DeleteFile` and `SearchFiles` on an artifacts root.
pub fn unsupported(method: &str) -> Answer {
    invalid(format!("{method} is not supported in an artifacts root"))
}

impl Records {
    fn database(&self) -> Result<Database, Answer> {
        chat_database(self.chats.as_ref())
    }

    /// The workspace of a chat on this server.
    fn chat_workspace(&self, chat: &str) -> Result<Option<String>, Answer> {
        let head = get_process_head_json(&self.database()?, chat, true)
            .map_err(|error| failed("reading the chat", error))?;
        let Some(head) = head else { return Ok(None) };
        let head = Js::parse(&head).ok_or_else(|| failed("reading the chat", "not JSON"))?;
        let workspace = text(&head.prop("metadata").prop("workspaceId"));
        Ok(Some(workspace).filter(|workspace| !workspace.is_empty()))
    }

    /// A chat alone means the chat's own workspace.
    fn scope(&self, root: Root) -> Result<Scope, Answer> {
        let (named, chat) = (root.id, root.name);
        let workspace = match (named.is_empty(), chat.is_empty()) {
            (true, false) => self
                .chat_workspace(&chat)?
                .ok_or_else(|| not_found(format!("chat {chat} not found")))?,
            (true, true) => GLOBAL_WORKSPACE.to_owned(),
            (false, _) => named,
        };
        Ok(Scope { workspace, chat })
    }

    /// The record of a document id, or of a bare record id (from an
    /// `artifact://<id>` link).
    fn find(&self, id: &str, chat: &str) -> Result<Found, Answer> {
        let place = match document(id) {
            Some(place) => Some(place),
            None => self.locate(id, chat)?,
        };
        let place = place.ok_or_else(|| not_found(format!("document {id} not found")))?;
        self.record(place, id)
    }

    fn record(&self, place: (String, String), id: &str) -> Result<Found, Answer> {
        let (workspace, artifact) = place;
        if !is_valid_canvas_id(&artifact) {
            return Err(invalid("Invalid canvas ID"));
        }
        let record = self
            .store
            .get_canvas(&workspace, &artifact)
            .map_err(unusable)?
            .ok_or_else(|| not_found(format!("document {id} not found")))?;
        Ok(Found { workspace, id: artifact, record })
    }

    /// The record `id` in the workspace of `chat`.
    fn of_chat(&self, id: &str, chat: &str) -> Result<Option<(String, String)>, Answer> {
        let Some(workspace) = self.chat_workspace(chat)? else { return Ok(None) };
        let found = self.store.get_canvas(&workspace, id).map_err(unusable)?;
        Ok(found.map(|_| (workspace, id.to_owned())))
    }

    /// Where a bare record id lives: the chat's workspace, else any workspace
    /// here, the chat's own record first and then the newest.
    fn locate(&self, id: &str, chat: &str) -> Result<Option<(String, String)>, Answer> {
        if !is_valid_canvas_id(id) {
            return Ok(None);
        }
        if !chat.is_empty() {
            if let Some(place) = self.of_chat(id, chat)? {
                return Ok(Some(place));
            }
        }
        let mut found = Vec::new();
        for workspace in self.store.find_workspace_ids(id).map_err(unusable)? {
            found.extend(self.store.get_canvas(&workspace, id).map_err(unusable)?);
        }
        found.sort_by(|a, b| field(b, "updatedAt").cmp(field(a, "updatedAt")));
        let own = found.iter().find(|record| !chat.is_empty() && field(record, "processId") == chat);
        Ok(own.or(found.first()).map(|record| (field(record, "workspaceId").to_owned(), id.to_owned())))
    }
}

/// The records can't be read: above all, the artifacts folder is not there.
pub(super) fn unusable(error: Failure) -> Answer {
    refused_or("reading the artifacts", error)
}

pub(super) fn refused_or(what: &str, error: Failure) -> Answer {
    match error.code.as_deref() {
        Some(FOLDER_MISSING) => ConnectError::new(Code::FailedPrecondition, error.message).into(),
        _ => failed(what, error.message),
    }
}

fn turned_off() -> Answer {
    ConnectError::new(Code::FailedPrecondition, "Kusto is turned off").into()
}

fn not_found(message: String) -> Answer {
    ConnectError::new(Code::NotFound, message).into()
}

pub(super) fn field<'a>(record: &'a Json, key: &str) -> &'a str {
    js::str_of(js::get(record, key)).unwrap_or_default()
}

/// The workspace and record id a document id names, unless it isn't one.
pub(super) fn document(id: &str) -> Option<(String, String)> {
    let bytes = DOCUMENT_ID.decode(id).ok()?;
    let parts: Vec<serde_json::Value> =
        serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
    let part = |at: usize| parts.get(at)?.as_str().filter(|part| !part.is_empty());
    (part(0)? == "a").then_some(())?;
    Some((part(1)?.to_owned(), part(2)?.to_owned()))
}

pub(super) fn document_id(workspace: &str, artifact: &str) -> String {
    URL_SAFE_NO_PAD.encode(json!(["a", workspace, artifact]).to_string())
}

pub(super) fn revision(record: &Json) -> String {
    js::get(record, "revision").map_or_else(|| "undefined".to_owned(), js::to_js_string)
}

fn at(record: &Json, key: &str) -> Option<prost_types::Timestamp> {
    time(&Js::str(field(record, key)))
}

fn file_of(record: &Json) -> File {
    let (kind, language) = (field(record, "type"), field(record, "language"));
    let format = if kind == "code" && language == "svg" { "svg" } else { kind };
    let document_kind =
        if is_artifact_canvas_type(kind) { DocumentKind::Artifact } else { DocumentKind::Canvas };
    let workspace = field(record, "workspaceId");
    let project = workspace.starts_with("group-");
    let owner = |of: bool| if of { workspace.to_owned() } else { String::new() };
    File {
        path: document_id(workspace, field(record, "id")),
        name: field(record, "title").to_owned(),
        revision: revision(record),
        updated_at: at(record, "updatedAt"),
        document: Some(DocumentInfo {
            kind: document_kind as i32,
            format: format.to_owned(),
            language: language.to_owned(),
            project_id: owner(project),
            repo_id: owner(!project && workspace != GLOBAL_WORKSPACE),
            chat_id: field(record, "processId").to_owned(),
            editable: EDITABLE_FORMATS.contains(&format),
            mime_type: field(record, "mimeType").to_owned(),
            last_editor: field(record, "lastEditor").to_owned(),
            created_at: at(record, "createdAt"),
        }),
        ..Default::default()
    }
}

/// `head`, the record's file, as it was at `version`.
fn version_of(head: &File, version: &Json) -> File {
    let last_editor = field(version, "editor").to_owned();
    File {
        name: field(version, "title").to_owned(),
        revision: revision(version),
        updated_at: at(version, "updatedAt"),
        document: head.document.clone().map(|document| DocumentInfo { last_editor, ..document }),
        ..head.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_id_names_a_record() {
        let id = document_id("ws", "note-1");
        assert_eq!(id, "WyJhIiwid3MiLCJub3RlLTEiXQ");
        let named = Some(("ws".to_owned(), "note-1".to_owned()));
        assert_eq!(document(&id), named);
        assert_eq!(document(&format!("{id}==")), named);
        for other in ["note-1", "", "WyJiIiwid3MiLCJ4Il0", "e30", "WyJhIiwiIiwieCJd"] {
            assert_eq!(document(other), None, "{other}");
        }
    }
}
