//! Signs in to one MCP server from the settings, with no chat: a Copilot CLI
//! of its own opens a session with just that server and answers the page to
//! open. The CLI listens for the browser's answer and saves the token in
//! `~/.copilot/mcp-oauth-config`, so it runs until the sign-in ends or was
//! given up. The same as coc's `server/mcp-oauth/mcp-oauth-initiator.ts`.

use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_native_core::agent_rules::copilot::session_params;
use coc_native_core::mcp_oauth::{
    now_ms, read_mcp_server_auth, AuthStatus, PendingMcpOAuthStatus as Status,
    RegisterMcpOAuthInput,
};
use coc_native_core::ralph::json::Js;
use serde_json::Value;
use tokio::time::{sleep, timeout, Instant};

use super::McpSignIns;
use crate::agent_catalog::Launch;
use crate::copilot_cli::CopilotCli;

/// How long the user has to finish; as long as an entry is kept.
const GIVE_UP_AFTER: Duration = Duration::from_secs(10 * 60);
const LOOK_EVERY: Duration = Duration::from_millis(1_500);
/// How long the server gets to connect or to say that it wants a sign-in.
const LOAD_TIMEOUT: Duration = Duration::from_secs(10);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(30);
const NEEDS: &str = "mcp.oauth_required";

/// What to sign in to.
#[derive(Clone)]
pub struct Login {
    pub server: String,
    pub url: String,
    /// `http` or `sse`.
    pub transport: String,
    /// The server's definition.
    pub config: Js,
    pub repo_id: Option<String>,
    /// The repo's folder.
    pub folder: Option<String>,
    /// Ask for a new sign-in, also when there is one.
    pub force: bool,
    /// The folder of the tokens the CLI saves.
    pub tokens: PathBuf,
}

#[derive(Debug, PartialEq)]
pub enum Started {
    SignedIn,
    /// The entry's id, and the page to open if the CLI gave one.
    Waiting(String, Option<String>),
}

impl Login {
    pub fn signed_in(&self) -> bool {
        let kind = Some(self.transport.as_str());
        let found = read_mcp_server_auth(Some(&self.url), kind, &self.tokens, now_ms());
        found.info.status == AuthStatus::Authenticated
    }

    /// Start the sign-in. Run it to its end: the CLI is stopped there.
    pub async fn start(self, launch: Launch, all: McpSignIns) -> Result<Started, String> {
        let asked: Arc<Mutex<Option<String>>> = Arc::default();
        let (hear, server) = (Arc::clone(&asked), self.server.clone());
        let cli = CopilotCli::start_hearing(&launch, move |event| {
            if let Some(id) = wants_sign_in(event, &server) {
                *hear.lock().unwrap_or_else(PoisonError::into_inner) = Some(id);
            }
        });
        let session =
            Session { cli: cli.await?, id: uuid::Uuid::new_v4().to_string(), login: self };
        let page = match session.open().await {
            Ok(page) => page,
            Err(error) => {
                session.end().await;
                return Err(error);
            }
        };
        match session.is_done(page.as_deref(), &asked).await {
            Ok(false) => {}
            done => {
                session.end().await;
                return done.map(|_| Started::SignedIn);
            }
        }
        let request = asked.lock().unwrap_or_else(PoisonError::into_inner).take();
        let login = &session.login;
        let entry = all.add(RegisterMcpOAuthInput {
            request_id: request
                .filter(|id| !id.is_empty())
                .or_else(|| Some(format!("oauth-{}-{}", login.server, now_ms()))),
            server_name: login.server.clone(),
            server_url: login.url.clone(),
            authorization_url: page.clone(),
            workspace_id: login.repo_id.clone(),
            ..Default::default()
        });
        let id = entry.id.clone();
        tokio::spawn(async move { session.wait(&all, &entry.id).await });
        Ok(Started::Waiting(id, page))
    }
}

/// The request id of an event that says `server` wants a sign-in; empty when
/// it has none.
fn wants_sign_in(event: &str, server: &str) -> Option<String> {
    let event = Some(event).filter(|event| event.contains(NEEDS))?;
    let event: Value = serde_json::from_str(event).ok()?;
    let (kind, data) = (&event["event"]["type"], &event["event"]["data"]);
    let ours = kind == NEEDS && data["serverName"] == server;
    ours.then(|| data["requestId"].as_str().unwrap_or_default().to_owned())
}

struct Session {
    cli: CopilotCli,
    id: String,
    login: Login,
}

impl Session {
    async fn call(&self, method: &str, more: Vec<(&str, Js)>) -> Result<Js, String> {
        let mut params = vec![("sessionId", Js::str(&self.id))];
        params.extend(more);
        self.cli.call(method, &Js::obj(params).stringify().unwrap_or_default()).await
    }

    /// Open the session and ask for the sign-in; answers the page to open.
    async fn open(&self) -> Result<Option<String>, String> {
        let login = &self.login;
        let mut server = login.config.clone();
        if server.prop("tools").is_nullish() {
            // The CLI only connects to a server whose tools it may use.
            server.set("tools", Js::Arr(vec![Js::str("*")]));
        }
        let folder = Js::opt_str(login.folder.as_deref());
        let config = Js::obj(vec![
            ("mcpServers", Js::Obj(vec![(login.server.clone(), server)])),
            ("workingDirectory", folder),
        ]);
        let session = session_params(&Js::obj(vec![
            ("sessionId", Js::str(&self.id)),
            ("config", config),
            ("requestPermission", Js::Bool(true)),
            ("requestUserInput", Js::Bool(false)),
        ]));
        self.cli.call("session.create", &session.stringify().unwrap_or_default()).await?;
        self.loaded().await?;
        let mut params = vec![("serverName", Js::str(&login.server))];
        if login.force {
            params.push(("forceReauth", Js::Bool(true)));
        }
        let answer = within(
            LOGIN_TIMEOUT,
            "timed out waiting for the SDK OAuth login response",
            self.call("session.mcp.oauth.login", params),
        );
        let answer =
            answer.await.map_err(|error| format!("OAuth login request failed: {error}"))?;
        Ok(match answer.prop("authorizationUrl") {
            Js::Str(page) if !page.is_empty() => Some(page),
            _ => None,
        })
    }

    /// Wait until the server is connected or wants a sign-in.
    async fn loaded(&self) -> Result<(), String> {
        let (name, until) = (&self.login.server, Instant::now() + LOAD_TIMEOUT);
        loop {
            match self.status().await?.as_deref() {
                Some("connected" | "needs-auth") => return Ok(()),
                None | Some("pending") => {}
                Some(state) => {
                    return Err(format!(
                        "MCP server \"{name}\" cannot start OAuth in state \"{state}\""
                    ))
                }
            }
            if Instant::now() >= until {
                return Err(format!(
                    "MCP server \"{name}\" did not finish loading before OAuth login"
                ));
            }
            sleep(Duration::from_millis(250)).await;
        }
    }

    async fn status(&self) -> Result<Option<String>, String> {
        let answer = self.call("session.mcp.list", Vec::new()).await?;
        let Js::Arr(servers) = answer.prop("servers") else { return Ok(None) };
        let name = Js::str(&self.login.server);
        let own = servers.iter().find(|server| server.prop("name") == name);
        Ok(own.map(|own| own.prop("status").js_string()))
    }

    async fn connected(&self) -> Result<bool, String> {
        let name = &self.login.server;
        let slow = format!("MCP OAuth status check timed out for \"{name}\"");
        let status = within(LOAD_TIMEOUT, &slow, self.status()).await?;
        Ok(status.as_deref() == Some("connected"))
    }

    /// Whether the login signed in without a page, as a broker can. An answer
    /// without a page alone doesn't prove it. `asked` is what the server's
    /// wish for a sign-in is kept in.
    async fn is_done(
        &self,
        page: Option<&str>,
        asked: &Mutex<Option<String>>,
    ) -> Result<bool, String> {
        if page.is_some() {
            return Ok(false);
        }
        if self.connected().await? {
            return Ok(true);
        }
        if asked.lock().unwrap_or_else(PoisonError::into_inner).is_some() {
            return Ok(false);
        }
        match self.login.signed_in() {
            true => Ok(true),
            false => Err(format!("MCP OAuth login returned no authorization URL for \"{}\", the runtime is not connected, and no valid token is cached. Check the SDK OAuth configuration and server authorization metadata.", self.login.server)),
        }
    }

    /// Keep the CLI until the sign-in ends, is removed or takes too long.
    async fn wait(self, all: &McpSignIns, id: &str) {
        let until = Instant::now() + GIVE_UP_AFTER;
        let waits = || all.get(id).is_some_and(|entry| entry.status == Status::Pending);
        while waits() && Instant::now() < until {
            sleep(LOOK_EVERY).await;
            let connected = self.connected().await;
            if !waits() {
                break;
            }
            match connected {
                Ok(connected) if connected || self.login.signed_in() => {
                    all.resolve(id, Status::Completed, None);
                }
                Ok(_) => {}
                // Nobody listens for the browser's answer any more.
                Err(error) if !self.cli.is_running() => {
                    eprintln!("[coc-server] a sign-in to an MCP server ended early: {error}");
                    let error = "The Copilot CLI stopped before the sign-in was finished";
                    all.resolve(id, Status::Failed, Some(error.into()));
                }
                Err(error) => {
                    eprintln!("[coc-server] looking whether an MCP sign-in is done: {error}")
                }
            }
        }
        self.end().await;
    }

    async fn end(self) {
        if self.cli.is_running() {
            let _ = within(LOAD_TIMEOUT, "", self.call("session.detach", Vec::new())).await;
        }
        self.cli.stop().await;
    }
}

async fn within<T>(
    limit: Duration,
    slow: &str,
    work: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    timeout(limit, work).await.unwrap_or_else(|_| Err(slow.to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_request_of_the_server_counts() {
        let event = |kind: &str, data: &str| {
            format!(r#"{{"sessionId":"s","event":{{"type":"{kind}","data":{data}}}}}"#)
        };
        let asked = event(NEEDS, r#"{"serverName":"a","requestId":"r"}"#);
        assert_eq!(wants_sign_in(&asked, "a").as_deref(), Some("r"));
        assert_eq!(wants_sign_in(&asked, "b"), None);
        let without_id = event(NEEDS, r#"{"serverName":"a"}"#);
        assert_eq!(wants_sign_in(&without_id, "a").as_deref(), Some(""));
        let said =
            event("assistant.message", r#"{"serverName":"a","content":"mcp.oauth_required"}"#);
        assert_eq!(wants_sign_in(&said, "a"), None);
    }
}
