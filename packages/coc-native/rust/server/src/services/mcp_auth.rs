//! ExtensionService's sign-ins to MCP servers (List, Get, Create, Update and
//! DeleteMcpAuthRequest), while this front keeps them (`crate::mcp_sign_ins`).
//! For `node` it is coc's `server/mcp-oauth/mcp-oauth-ops.ts`.
//!
//! A request of a chat is only shown to, finished for or removed for that chat
//! when the caller names one.
//!
//! The Microsoft Teams server is signed in to with the account connected to it
//! in CoC, never through Copilot. That flow runs in Node, which also has the
//! Teams messaging (`mcp-teams-sign-in`); whether it left a token that works is
//! looked up here, and no token crosses the channel. Node also tells the chat
//! that a sign-in is done and sends its message again
//! (`mcp-sign-in-completed`), since it has the queue.

use std::path::PathBuf;

use auth::{AuthError, ErrorCode};
use coc_api::v1::{
    CreateMcpAuthRequestRequest, CreateMcpAuthRequestResponse, DeleteMcpAuthRequestRequest,
    DeleteMcpAuthRequestResponse, GetMcpAuthRequestRequest, GetMcpAuthRequestResponse,
    ListMcpAuthRequestsRequest, ListMcpAuthRequestsResponse, McpAuthRequest, McpAuthStatus,
    UpdateMcpAuthRequestRequest, UpdateMcpAuthRequestResponse,
};
use coc_base::workspace::{ExecutionContext, Host};
use coc_native_core::mcp_oauth::{clear_mcp_server_auth, PendingMcpOAuth, PendingMcpOAuthStatus};
use coc_native_core::providers::token::resolve_path;
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::{json, Value};

use super::mcp_servers::McpServers;
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::agent_catalog::Launch;
use crate::chat_database::ChatDatabase;
use crate::mcp_sign_ins::login::{Login, Started};
use crate::mcp_sign_ins::{Filter, McpSignIns};
use crate::rpc::{self, Upstream};
use crate::teams_sign_in::TeamsSignIn;

/// The MCP server CoC signs in to itself.
const TEAMS: &str = "Microsoft Teams";
/// The entry of the messaging's own sign-in (Admin > Teams).
const TEAMS_MESSAGING: &str = "Teams messaging";

pub(super) fn register(
    registry: &mut Registry,
    all: &McpSignIns,
    servers: &McpServers,
    chats: &ChatDatabase,
    node: &Upstream,
) {
    let calls = Calls {
        all: all.clone(),
        servers: servers.clone(),
        chats: chats.clone(),
        node: node.clone(),
    };
    let of = calls.clone();
    registry.register_unary("coc.v1.ExtensionService/ListMcpAuthRequests", move |req| {
        let listed = of.list(&req);
        async { Ok(listed) }
    });
    let of = calls.clone();
    registry.register_unary(
        "coc.v1.ExtensionService/GetMcpAuthRequest",
        move |req: GetMcpAuthRequestRequest| {
            let found = of.owned(&req.id, &req.repo_id, &req.chat_id);
            async { Ok(GetMcpAuthRequestResponse { request: Some(message(found?)) }) }
        },
    );
    let of = calls.clone();
    registry.register_unary("coc.v1.ExtensionService/CreateMcpAuthRequest", move |req| {
        let started = tokio::spawn(of.clone().create(req));
        // It ends even if the client goes away, which stops what it started.
        async { started.await.unwrap_or_else(|error| Err(failed("the MCP sign-in", error))) }
    });
    let of = calls.clone();
    registry.register_unary("coc.v1.ExtensionService/UpdateMcpAuthRequest", move |req| {
        of.clone().update(req)
    });
    registry.register_unary("coc.v1.ExtensionService/DeleteMcpAuthRequest", move |req| {
        calls.clone().delete(req)
    });
}

fn refused(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

fn not_found() -> Answer {
    refused(Code::NotFound, "Pending OAuth request not found")
}

fn not_signed_in() -> Answer {
    refused(Code::FailedPrecondition, "Teams native sign-in has not completed")
}

fn given(text: &str) -> Option<String> {
    Some(text.to_owned()).filter(|text| !text.is_empty())
}

fn message(of: PendingMcpOAuth) -> McpAuthRequest {
    let status = match of.status {
        PendingMcpOAuthStatus::Pending => McpAuthStatus::Pending,
        PendingMcpOAuthStatus::Completed => McpAuthStatus::Completed,
        PendingMcpOAuthStatus::Failed => McpAuthStatus::Failed,
    };
    McpAuthRequest {
        id: of.id,
        server_name: of.server_name,
        server_url: of.server_url,
        authorization_url: of.authorization_url.unwrap_or_default(),
        chat_id: of.process_id.unwrap_or_default(),
        repo_id: of.workspace_id.unwrap_or_default(),
        status: status as i32,
        created_at: of.created_at as i64,
        updated_at: of.updated_at as i64,
        error: of.error.unwrap_or_default(),
    }
}

/// Node's `mcp-sign-in` answer (coc's `server/mcp-oauth/front-mcp-sign-ins.ts`).
#[derive(Deserialize)]
struct Setup {
    /// The home folder, with the global MCP config and Copilot's tokens.
    home: String,
    /// Whether the agent the server runs on can sign in to MCP servers.
    copilot: bool,
    /// How Copilot's CLI starts, when that was asked for.
    launch: Option<Launch>,
}

#[derive(Clone)]
struct Calls {
    all: McpSignIns,
    servers: McpServers,
    chats: ChatDatabase,
    node: Upstream,
}

impl Calls {
    fn list(&self, req: &ListMcpAuthRequestsRequest) -> ListMcpAuthRequestsResponse {
        let status = match req.status() {
            McpAuthStatus::Unspecified => None,
            McpAuthStatus::Pending => Some(PendingMcpOAuthStatus::Pending),
            McpAuthStatus::Completed => Some(PendingMcpOAuthStatus::Completed),
            McpAuthStatus::Failed => Some(PendingMcpOAuthStatus::Failed),
        };
        let (process_id, workspace_id) = (given(&req.chat_id), given(&req.repo_id));
        let found = self.all.list(&Filter { status, process_id, workspace_id });
        ListMcpAuthRequestsResponse { requests: found.into_iter().map(message).collect() }
    }

    /// The request `id`. A caller that names a repo or chat must name both of
    /// the request's.
    fn owned(&self, id: &str, repo: &str, chat: &str) -> Result<PendingMcpOAuth, Answer> {
        let entry = self.all.get(id).ok_or_else(not_found)?;
        let same =
            |own: &Option<String>, named: &str| !named.is_empty() && own.as_deref() == Some(named);
        let anyone = repo.is_empty() && chat.is_empty();
        match anyone || same(&entry.workspace_id, repo) && same(&entry.process_id, chat) {
            true => Ok(entry),
            false => Err(not_found()),
        }
    }

    async fn setup(&self, launch: bool) -> Result<Setup, Answer> {
        const ASKING: &str = "asking Node how MCP servers are signed in to";
        // Looking for the CLI can take Node a while.
        let answer = rpc::slow_query(&self.node, "mcp-sign-in", &json!({ "launch": launch })).await;
        let answer = answer.map_err(|error| node_query_failed(ASKING, error))?;
        serde_json::from_value(answer).map_err(|error| failed(ASKING, error))
    }

    // ── Teams ───────────────────────────────────────────────────────────────

    async fn teams(&self, body: Value) -> Result<Value, Answer> {
        let answer = rpc::slow_query(&self.node, "mcp-teams-sign-in", &body).await;
        answer.map_err(|error| node_query_failed("the Teams sign-in", error))
    }

    async fn teams_waits(&self, id: &str) -> Result<bool, Answer> {
        Ok(self.teams(json!({ "op": "isPending", "id": id })).await? == true)
    }

    async fn cancel_teams(&self, id: &str) -> Result<(), Answer> {
        self.teams(json!({ "op": "cancel", "id": id })).await.map(drop)
    }

    /// Whether there is an account for the Teams server at `url` whose token
    /// works.
    async fn teams_token(&self, url: &str) -> Result<(), AuthError> {
        let folder = self.chats.data_dir().ok_or(AuthError::new(ErrorCode::StorageFailed))?;
        let sign_in = TeamsSignIn::mcp(&PathBuf::from(resolve_path(&folder)), url)?;
        sign_in.token(&sign_in.account()?, false, None).await.map(drop)
    }

    /// A Teams request is only done once its account can be used.
    async fn check_done(&self, entry: &PendingMcpOAuth) -> Result<(), Answer> {
        let done = match entry.server_name.as_str() {
            TEAMS_MESSAGING => entry.status == PendingMcpOAuthStatus::Completed,
            TEAMS => true,
            _ => return Ok(()),
        };
        if !done || self.teams_waits(&entry.id).await? {
            return Err(not_signed_in());
        }
        if entry.server_name == TEAMS && self.teams_token(&entry.server_url).await.is_err() {
            return Err(not_signed_in());
        }
        Ok(())
    }

    async fn start_teams(
        &self,
        url: &str,
        repo: Option<String>,
        force: bool,
    ) -> Result<Started, Answer> {
        if !force {
            match self.teams_token(url).await {
                Ok(()) => return Ok(Started::SignedIn),
                Err(error) => match error.code {
                    ErrorCode::LoginRequired | ErrorCode::InteractionRequired => {}
                    code => return Err(refused(Code::Internal, format!("{code:?}"))),
                },
            }
        }
        let body = json!({ "op": "start", "serverUrl": url, "repoId": repo });
        let answer = self.teams(body).await?;
        let text = |key: &str| answer[key].as_str().map(str::to_owned);
        match text("requestId") {
            Some(id) => Ok(Started::Waiting(id, text("authorizationUrl"))),
            None => {
                let error = text("error").unwrap_or_else(|| "Teams authentication failed".into());
                Err(refused(Code::Internal, error))
            }
        }
    }

    // ── Methods ─────────────────────────────────────────────────────────────

    async fn create(
        self,
        req: CreateMcpAuthRequestRequest,
    ) -> Result<CreateMcpAuthRequestResponse, Answer> {
        let (name, repo_id) = (req.server_name.clone(), req.repo_id.clone());
        let (id, page) = match self.start(req).await? {
            Started::SignedIn => {
                return Ok(CreateMcpAuthRequestResponse {
                    already_authenticated: true,
                    ..Default::default()
                })
            }
            Started::Waiting(id, page) => (id, page),
        };
        let request = McpAuthRequest {
            id,
            server_name: name,
            authorization_url: page.unwrap_or_default(),
            repo_id,
            status: McpAuthStatus::Pending as i32,
            ..Default::default()
        };
        Ok(CreateMcpAuthRequestResponse { request: Some(request), already_authenticated: false })
    }

    async fn start(&self, req: CreateMcpAuthRequestRequest) -> Result<Started, Answer> {
        let name = req.server_name;
        if name.is_empty() {
            return Err(refused(Code::InvalidArgument, "server_name is required"));
        }
        let invalid =
            |why: String| refused(Code::InvalidArgument, format!("MCP server \"{name}\" {why}"));
        let setup = self.setup(false).await?;
        let found = self.servers.definition(&req.repo_id, setup.home.clone(), &name).await?;
        let (folder, config) = found;
        let Some(config) = config else {
            let message = format!("MCP server \"{name}\" not found in config");
            return Err(refused(Code::NotFound, message));
        };
        let text = |key: &str| match config.prop(key) {
            Js::Str(text) if !text.is_empty() => Some(text),
            _ => None,
        };
        let transport = text("type").unwrap_or_else(|| "stdio".into());
        if !matches!(transport.as_str(), "http" | "sse") {
            return Err(invalid(format!("is {transport}; only HTTP/SSE servers use OAuth")));
        }
        let url = text("url").ok_or_else(|| invalid("has no URL configured".into()))?;
        let repo_id = given(&req.repo_id);
        if name == TEAMS {
            return self.start_teams(&url, repo_id, req.force).await;
        }
        if !setup.copilot {
            return Err(refused(Code::Unavailable, "MCP OAuth provider is unavailable"));
        }
        if let ExecutionContext::Wsl { .. } = Host::current().resolve_context(folder.as_deref()) {
            // Its CLI would keep the token in Windows, where no chat of the repo looks.
            let message = "coc-server cannot sign in to the MCP servers of a repo in WSL yet (COC_STORE_OWNER_MCP_SIGN_INS=server)";
            return Err(refused(Code::Unavailable, message));
        }
        let tokens = PathBuf::from(&setup.home).join(".copilot").join("mcp-oauth-config");
        let force = req.force;
        let login = Login {
            server: name.clone(),
            url,
            transport,
            config: config.clone(),
            repo_id,
            folder,
            force,
            tokens,
        };
        if force {
            clear_mcp_server_auth(&login.url, &login.tokens);
        } else if login.signed_in() {
            return Ok(Started::SignedIn);
        }
        let launch = self.setup(true).await?.launch.unwrap_or_default();
        let started = match launch.error {
            Some(error) => Err(error),
            None => login.start(launch, self.all.clone()).await,
        };
        started.map_err(|error| refused(Code::Internal, error))
    }

    async fn update(
        self,
        req: UpdateMcpAuthRequestRequest,
    ) -> Result<UpdateMcpAuthRequestResponse, Answer> {
        if req.retry {
            return self.complete(req).await;
        }
        let status = match req.status() {
            McpAuthStatus::Completed => PendingMcpOAuthStatus::Completed,
            McpAuthStatus::Failed => PendingMcpOAuthStatus::Failed,
            _ => return Err(refused(Code::InvalidArgument, "status must be COMPLETED or FAILED")),
        };
        let entry = self.all.get(&req.id).ok_or_else(not_found)?;
        if status == PendingMcpOAuthStatus::Completed {
            self.check_done(&entry).await?;
        } else if matches!(entry.server_name.as_str(), TEAMS | TEAMS_MESSAGING) {
            self.cancel_teams(&req.id).await?;
        }
        let entry = self.all.resolve(&req.id, status, given(&req.error)).ok_or_else(not_found)?;
        Ok(UpdateMcpAuthRequestResponse { request: Some(message(entry)), retry_enqueued: false })
    }

    /// Mark a request done and send the chat's message again.
    async fn complete(
        self,
        req: UpdateMcpAuthRequestRequest,
    ) -> Result<UpdateMcpAuthRequestResponse, Answer> {
        let entry = self.owned(&req.id, &req.repo_id, &req.chat_id)?;
        self.check_done(&entry).await?;
        // It may be gone after that wait.
        self.all.get(&req.id).ok_or_else(not_found)?;
        let done = self.all.resolve(&req.id, PendingMcpOAuthStatus::Completed, None);
        let entry = done.ok_or_else(not_found)?;
        let retry_enqueued = match entry.process_id {
            // Node answers once the message was sent, which can take a while.
            Some(_) => {
                rpc::query_and_wait(&self.node, "mcp-sign-in-completed", &json!(entry))
                    .await
                    .map_err(|error| node_query_failed("sending the chat's message again", error))?
                    == true
            }
            None => false,
        };
        Ok(UpdateMcpAuthRequestResponse { request: Some(message(entry)), retry_enqueued })
    }

    async fn delete(
        self,
        req: DeleteMcpAuthRequestRequest,
    ) -> Result<DeleteMcpAuthRequestResponse, Answer> {
        let entry = self.owned(&req.id, &req.repo_id, &req.chat_id)?;
        if matches!(entry.server_name.as_str(), TEAMS | TEAMS_MESSAGING) {
            self.cancel_teams(&req.id).await?;
        }
        match self.all.remove(&req.id) {
            true => Ok(DeleteMcpAuthRequestResponse {}),
            false => Err(not_found()),
        }
    }
}
