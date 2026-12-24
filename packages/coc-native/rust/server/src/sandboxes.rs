//! The sandboxes (`COC_STORE_OWNER_SANDBOXES=server`, which needs
//! `COC_STORE_OWNER_SQLITE=server`): their folders, the shared clones and the
//! spare checkouts. The logic is `coc_native_core::sandboxes::engine`. One
//! process must have it, because its locks are in memory.
//!
//! Node's `NativeSandboxManager` runs every operation with
//! `sandboxes/call`. Here the engine reaches the records in the chat database
//! and runs Git itself. Everything else it needs, such as the settings, what
//! the chats do and the setup commands, it asks Node for (`sandbox-host`,
//! answered by `sandboxFrontRegistration` in coc's `server/rpc/sandbox-service.ts`,
//! or by `own_sandboxes` when no Node server runs).
//!
//! No token crosses the channel: the sign-in for a clone or fetch is found
//! here ([`Credentials`]), as coc's `sandbox-git-credentials.ts` does in Node.
//! A connected account that has no token fails the clone.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_base::store_owner::StoreId;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::llm_tools::{
    host_answer, host_request, Host, HostFuture, ToolError, ToolResult,
};
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::engine::Engine;
use coc_native_core::store::documents::Documents;
use serde_json::{json, Value};
use tokio::sync::watch;

use crate::chat_database::ChatDatabase;
use crate::credentials::{AccountScope, CredentialError, Credentials};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::sandbox_checks::{self, DiskState};
pub use crate::sandbox_pull_requests::RepoPullRequests;
use crate::sandbox_pull_requests::{branch_merged, state};
use crate::services::sandbox_reads::Reads;
use crate::services::sandbox_service::Context;
use crate::services::Answer;

/// The `documents` collection and workspace of the sandbox records.
pub const COLLECTION: &str = "sandboxes";
pub const RECORDS_KEY: &str = "_server";
/// Node's side of what the engine asks.
const HOST_QUERY: &str = "sandbox-host";
/// The longest Node's side may take: a repo's setup command has 30 minutes or more.
pub const HOST_LIMIT: Duration = Duration::from_secs(2 * 60 * 60);

/// The engine, what it asks and the data folder it is for.
struct Opened {
    data_dir: String,
    engine: SandboxEngine,
    host: EngineHost,
}

/// The engine of this process.
pub type SandboxEngine = Engine<EngineHost>;

/// The one engine of this process, opened by Node's first call or, without
/// Node, by [`Sandboxes::recover`].
#[derive(Clone)]
pub struct Sandboxes {
    chats: ChatDatabase,
    credentials: Credentials,
    node: Arc<watch::Sender<Option<Upstream>>>,
    open: Arc<Mutex<Option<Opened>>>,
    disk: DiskState,
}

impl Sandboxes {
    pub fn new(chats: ChatDatabase) -> Self {
        Self::with_credentials(chats, Credentials::default())
    }

    pub fn with_credentials(chats: ChatDatabase, credentials: Credentials) -> Self {
        let node = Arc::new(watch::channel(None).0);
        Self { chats, credentials, node, open: Arc::default(), disk: DiskState::default() }
    }

    /// Where Node answers. A call that comes before this waits for it.
    pub fn connect(&self, node: Upstream) {
        self.node.send_replace(Some(node));
    }

    /// Look at the sandboxes now and then ([`crate::sandbox_checks`]), once Node answers.
    pub async fn check_regularly(self, stop: tokio_util::sync::CancellationToken) {
        match self.reads().await {
            Ok(reads) => sandbox_checks::start(reads, stop).await,
            Err(error) => eprintln!("[coc-server] no sandbox checks: {}", error.message),
        }
    }

    /// What the regular checks found of the disk.
    pub fn disk(&self) -> &DiskState {
        &self.disk
    }

    /// Serve the internal channel. `call` is `{ dataDir, op, args }`, with the
    /// arguments as JSON text; answers `{ ok? }` or `{ error: { message, status? } }` as text.
    /// `disk-warnings` (`{ freeBytes? }`) and `release-finished` do for Node
    /// what [`crate::sandbox_checks`] does here.
    pub fn register(&self, registry: &mut Registry) {
        let area = StoreId::Sandboxes.as_str();
        let sandboxes = self.clone();
        registry.register(area, "disk-warnings", move |body| {
            let sandboxes = sandboxes.clone();
            async move {
                let reads = sandboxes.reads().await?;
                let context = Context::ask(&reads.node, &Default::default()).await.map_err(told)?;
                let free = body.get("freeBytes").map_or(Js::Undef, Js::from_value);
                let warnings = reads.disk_warnings(&context, &free).await.map_err(told)?;
                let warnings = warnings.stringify().unwrap_or_default();
                Ok(serde_json::from_str(&warnings).unwrap_or_default())
            }
        });
        let sandboxes = self.clone();
        registry.register(area, "release-finished", move |_| {
            let sandboxes = sandboxes.clone();
            async move {
                let released = sandboxes.reads().await?.release_finished().await;
                released.map(|ids| json!(ids)).map_err(told)
            }
        });
        let sandboxes = self.clone();
        registry.register(StoreId::Sandboxes.as_str(), "call", move |body| {
            let sandboxes = sandboxes.clone();
            async move { sandboxes.call(&body).await.map(Value::String) }
        });
    }

    pub(crate) async fn reads(&self) -> Result<Reads, ChannelError> {
        let node = connected(&self.node.subscribe()).await;
        let node = node.map_err(|error| ChannelError::new(ErrorCode::Internal, error.message))?;
        Ok(Reads::new(self.chats.clone(), node, Some(self.clone())))
    }

    /// Opens the engine and recovers the sandboxes, as Node's first call does
    /// when there is a Node server.
    pub(crate) async fn recover(&self, data_dir: &str) -> Result<(), String> {
        let engine = self.engine(data_dir).map_err(|error| error.message)?;
        let recovered = engine.call("recover", Js::obj(vec![])).await;
        recovered.map(drop).map_err(|refusal| refusal.message)
    }

    /// Whether this server can sign in to the Git `host`, and how:
    /// `{host, ok, how}` (`checkNow` in `sandbox-git-credentials.ts`).
    pub(crate) async fn sign_in(&self, scope: &AccountScope, host: &str) -> Js {
        let context =
            AccountContext { remote_url: format!("https://{host}/"), ..AccountContext::default() };
        let (ok, how) = match self.credentials.find(scope, &context).await {
            Ok(Some(_)) => (true, "account"),
            Err(_) => (false, "account"),
            Ok(None) if is_ado(host) => {
                (self.credentials.ado_token(&scope.data_dir, None).await.is_ok(), "az")
            }
            Ok(None) => (true, "git"),
        };
        Js::obj(vec![("host", Js::str(host)), ("ok", Js::Bool(ok)), ("how", Js::str(how))])
    }

    async fn call(&self, body: &Value) -> Result<String, ChannelError> {
        let invalid = |message| ChannelError::new(ErrorCode::InvalidArgument, message);
        let text = |key: &str| body[key].as_str();
        let (Some(data_dir), Some(op), Some(args)) = (text("dataDir"), text("op"), text("args"))
        else {
            return Err(invalid("dataDir, op and args are required"));
        };
        let args = Js::parse(args).ok_or_else(|| invalid("args is not JSON"))?;
        let answer = match self.engine(data_dir)?.call(op, args).await {
            Ok(value) => Js::obj(vec![("ok", value)]),
            Err(refusal) => Js::obj(vec![("error", refusal.to_js())]),
        };
        Ok(answer.stringify().unwrap_or_default())
    }

    fn engine(&self, data_dir: &str) -> Result<SandboxEngine, ChannelError> {
        let mut open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(opened) = open.as_ref() {
            // Two folders would mean two writers behind one owner.
            return if opened.data_dir == data_dir {
                Ok(opened.engine.clone())
            } else {
                let message = "the sandboxes are open on another data folder";
                Err(ChannelError::new(ErrorCode::InvalidArgument, message))
            };
        }
        let internal = |message: String| ChannelError::new(ErrorCode::Internal, message);
        let database =
            self.chats.get().ok_or_else(|| internal("the chat database is not open".into()))?;
        let records = Documents::new(database, COLLECTION)
            .map_err(|error| internal(format!("cannot read the sandboxes: {error}")))?;
        let host = EngineHost {
            records: Arc::new(records),
            credentials: self.credentials.clone(),
            node: self.node.subscribe(),
        };
        let engine = Engine::new(data_dir.to_owned(), host.clone());
        *open = Some(Opened { data_dir: data_dir.to_owned(), engine: engine.clone(), host });
        Ok(engine)
    }

    /// The engine for this process's own handlers, and what it asks, once Node
    /// opened it (it recovers the sandboxes when it starts).
    pub fn opened(&self) -> Option<(SandboxEngine, EngineHost)> {
        let open = self.open.lock().unwrap_or_else(PoisonError::into_inner);
        open.as_ref().map(|opened| (opened.engine.clone(), opened.host.clone()))
    }
}

fn told(answer: Answer) -> ChannelError {
    let message = match answer {
        Answer::Error(error) => error.message,
        _ => "the chat database is not open".to_owned(),
    };
    ChannelError::new(ErrorCode::Internal, message)
}

/// Node, once it is there.
async fn connected(node: &watch::Receiver<Option<Upstream>>) -> Result<Upstream, ToolError> {
    let node = node.clone().wait_for(Option::is_some).await.ok().and_then(|n| n.clone());
    node.ok_or_else(|| ToolError::new("coc-server is stopping"))
}

/// What the engine needs: records, Git and sign-ins here, the rest from Node.
#[derive(Clone)]
pub struct EngineHost {
    records: Arc<Documents>,
    credentials: Credentials,
    node: watch::Receiver<Option<Upstream>>,
}

impl Host for EngineHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move {
            match op {
                "record" | "records" => self.stored(op, args).await,
                "putRecord" => self.put(args).await,
                "git" => git(&args).await,
                "credentialHeader" => self.credential_header(&args).await,
                "pullRequestState" => {
                    let url = args.first().map(Js::js_string).unwrap_or_default();
                    let state = state(&self.credentials, &self.scope().await?, &url).await;
                    state.map(Js::Str).map_err(ToolError::new)
                }
                "branchMerged" => {
                    let url = args.first().map(|repo| repo.prop("url").js_string());
                    let branch = args.get(1).map(Js::js_string).unwrap_or_default();
                    let (url, scope) = (url.unwrap_or_default(), self.scope().await?);
                    let merged = branch_merged(&self.credentials, &scope, &url, &branch).await;
                    merged.map(Js::Bool).map_err(ToolError::new)
                }
                _ => self.ask_node(op, args).await,
            }
        })
    }
}

impl EngineHost {
    /// Stores a record, then has Node signal the pages and the server the
    /// sandbox is for, as after a save of its own.
    async fn put(&self, args: Vec<Js>) -> ToolResult {
        let workspace = args.first().map(|record| record.prop("workspaceId").js_string());
        let stored = self.stored("putRecord", args).await?;
        let body = json!({ "workspaceId": workspace });
        rpc::send_event(&self.node().await?, "sandbox-saved", &body).await;
        Ok(stored)
    }

    /// The pull requests of the GitHub repo at `url`, signed in as the account
    /// connected for it.
    pub async fn pull_requests(&self, url: &str) -> Result<RepoPullRequests, String> {
        let scope = self.scope().await.map_err(|error| error.message)?;
        RepoPullRequests::open(&self.credentials, &scope, url).await
    }

    async fn node(&self) -> Result<Upstream, ToolError> {
        connected(&self.node).await
    }

    /// Where the sign-ins of this server are.
    async fn scope(&self) -> Result<AccountScope, ToolError> {
        let scope = self.ask_node("credentialScope", vec![]).await?;
        serde_json::from_str(&scope.stringify().unwrap_or_default())
            .map_err(|e| ToolError::new(format!("cannot tell where the sign-ins are: {e}")))
    }

    async fn stored(&self, op: &str, args: Vec<Js>) -> ToolResult {
        let (records, op) = (Arc::clone(&self.records), op.to_owned());
        blocking(move || {
            let failed = |error| format!("The sandbox records could not be used: {error}");
            let first = args.first().unwrap_or(&Js::Undef);
            match op.as_str() {
                "record" => {
                    let id = first.js_string();
                    let text = records.get(RECORDS_KEY, &id).map_err(failed)?;
                    text.map_or(Ok(Js::Undef), |text| parse_record(&id, &text))
                }
                "records" => {
                    let rows = records.list_cached(RECORDS_KEY).map_err(failed)?;
                    let rows = rows.iter().map(|(id, text)| parse_record(id, text));
                    rows.collect::<Result<_, _>>().map(Js::Arr)
                }
                _ => {
                    let text = first.stringify().ok_or("a sandbox record is missing")?;
                    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
                    let now = i64::try_from(now.as_millis()).unwrap_or(i64::MAX);
                    let id = first.prop("id").js_string();
                    records.put(RECORDS_KEY, &id, &text, now).map_err(failed)?;
                    Ok(Js::Undef)
                }
            }
        })
        .await
    }

    async fn ask_node(&self, op: &str, args: Vec<Js>) -> ToolResult {
        let node = self.node().await?;
        let body = json!({ "request": host_request(op, args) });
        let answer = rpc::query_within(&node, HOST_QUERY, &body, HOST_LIMIT).await;
        let answer = answer.map_err(|error| {
            ToolError::new(format!("The CoC server did not answer about sandboxes: {error}"))
        })?;
        host_answer(answer.as_str().unwrap_or_default())
    }

    async fn credential_header(&self, args: &[Js]) -> ToolResult {
        let host = args.first().map(Js::js_string).unwrap_or_default();
        let remote_url = match args.get(1) {
            Some(Js::Str(url)) => url.clone(),
            _ => format!("https://{host}/"),
        };
        let scope = self.scope().await?;
        let header = header_for(&self.credentials, &scope, &host, remote_url).await;
        let header = header.map_err(|error| ToolError::new(error.to_string()))?;
        Ok(header.map_or(Js::Undef, Js::Str))
    }
}

fn is_ado(host: &str) -> bool {
    host == "dev.azure.com" || host.ends_with(".visualstudio.com")
}

/// `headerFor` in `sandbox-git-credentials.ts`: the connected account's header,
/// else for Azure DevOps the active Azure CLI account's. `None`: this
/// machine's own Git sign-in.
async fn header_for(
    credentials: &Credentials,
    scope: &AccountScope,
    host: &str,
    remote_url: String,
) -> Result<Option<String>, CredentialError> {
    let context = AccountContext { remote_url, ..AccountContext::default() };
    if let Some(credential) = credentials.find(scope, &context).await? {
        return Ok(Some(credential.header()));
    }
    if !is_ado(host) {
        return Ok(None);
    }
    let token = credentials.ado_token(&scope.data_dir, None).await?;
    Ok(Some(format!("Authorization: Bearer {}", token.expose())))
}

fn parse_record(id: &str, text: &str) -> Result<Js, String> {
    Js::parse(text).ok_or_else(|| format!("The record of sandbox {id} is not JSON"))
}

/// `defaultGit` in `sandbox-manager.ts`.
async fn git(args: &[Js]) -> ToolResult {
    let words: Vec<String> = match args.first() {
        Some(Js::Arr(words)) => words.iter().map(Js::js_string).collect(),
        _ => Vec::new(),
    };
    let cwd = args.get(1).map(Js::js_string).unwrap_or_default();
    let options = args.get(2).cloned().unwrap_or(Js::Undef);
    let network = options.prop("network").truthy();
    let mut run = ExecOptions::exec();
    match options.get("timeout") {
        Some(Js::Num(ms)) => run.timeout_ms = *ms as u64,
        _ if network => run.timeout_ms = 0,
        _ => {}
    }
    if network {
        run.env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
    }
    if let Some(Js::Obj(env)) = options.get("env") {
        run.env.extend(env.iter().map(|(name, value)| (name.clone(), value.js_string())));
    }
    blocking(move || {
        let repo = RepoGit::open(cwd, None);
        repo.exec(&words, &run).map(Js::Str).map_err(|error| error.to_string())
    })
    .await
}

async fn blocking(work: impl FnOnce() -> Result<Js, String> + Send + 'static) -> ToolResult {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|error| Err(error.to_string())).map_err(ToolError::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::TokenStoreScope;
    use coc_native_core::providers::token::AccessToken;

    #[tokio::test]
    async fn only_azure_devops_uses_the_active_az_account_without_a_connected_one() {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let record = Arc::clone(&asked);
        let credentials = Credentials::with_ado_tokens(Arc::new(move |request| {
            record.lock().unwrap().push(request.account.is_some());
            Box::pin(async {
                let (access_token, account_id) = ("made-up".to_owned(), "a".to_owned());
                Ok(AccessToken { access_token, expires_at: i64::MAX, account_id })
            })
        }));
        let data = tempfile::tempdir().unwrap();
        let scope = AccountScope {
            data_dir: data.path().to_owned(),
            token_store: TokenStoreScope {
                namespace: "test".into(),
                file: data.path().join("tokens"),
                coordination_directory: data.path().join("locks"),
                os_store: false,
            },
            context: None,
        };
        let header = |host: &'static str| {
            let url = format!("https://{host}/o/app");
            header_for(&credentials, &scope, host, url)
        };
        assert_eq!(header("github.com").await, Ok(None));
        assert_eq!(header("notvisualstudio.com").await, Ok(None));
        assert!(asked.lock().unwrap().is_empty());
        let azure = Ok(Some("Authorization: Bearer made-up".to_owned()));
        assert_eq!(header("dev.azure.com").await, azure);
        assert_eq!(header("org.visualstudio.com").await, azure);
        assert!(asked.lock().unwrap().iter().all(|chosen| !chosen));
    }

    #[tokio::test]
    async fn git_answers_its_output_or_its_own_words() {
        let dir = tempfile::tempdir().unwrap();
        let run = |words: &[&str]| {
            let words = Js::Arr(words.iter().copied().map(Js::str).collect());
            let args = [words, Js::str(&*dir.path().to_string_lossy()), Js::Undef];
            async move { git(&args).await }
        };
        assert!(run(&["init", "-q"]).await.is_ok());
        assert_eq!(run(&["rev-parse", "--is-inside-work-tree"]).await.unwrap(), Js::str("true"));
        let error = run(&["rev-parse", "--verify", "nowhere"]).await.unwrap_err();
        assert!(error.message.contains("rev-parse --verify nowhere failed"), "{}", error.message);
    }
}
