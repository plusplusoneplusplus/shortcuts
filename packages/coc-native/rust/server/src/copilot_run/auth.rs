//! MCP servers that need a sign-in during a run (`mcp-auth-router.ts` and
//! `RequestRunner`'s OAuth probe).
//!
//! The CLI asks for a token with `mcp.oauth_required`. Servers CoC signs in
//! to itself (`managedMcpAuthServers`) are answered by Node's handler, which
//! has the stored token; the token passes through and is never logged or
//! kept. For any other server the CLI's own sign-in is started and Node gets
//! the page to show (an `oauth` line). Remote servers are also probed when the
//! session starts, because the CLI may skip one that needs a sign-in without
//! asking.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use coc_native_core::copilot::request::{oauth_probe_servers, McpServerFacts};
use coc_native_core::ralph::json::Js;
use serde_json::json;
use tokio::sync::watch;

use super::{lock, now_ms, number, render, text, Run};

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Opening,
    Ready,
    Closed,
}

/// Decides who signs in to a server while CoC manages some of them itself.
pub(super) struct AuthRouter {
    /// Name → URL of the servers CoC signs in to.
    managed: Vec<(String, String)>,
    /// Epoch ms after which nothing is answered any more.
    deadline: f64,
    phase: watch::Sender<Phase>,
    /// Servers whose sign-in is being started.
    logins: Mutex<HashSet<String>>,
}

impl AuthRouter {
    pub(super) fn of(request: &Js) -> Option<Self> {
        let managed = request.prop("managedMcpAuthServers");
        (request.prop("wantsMcpAuth").truthy() && managed.truthy()).then(|| Self {
            managed: managed
                .spread_entries()
                .into_iter()
                .map(|(name, url)| (name, text(&url).unwrap_or_default()))
                .collect(),
            deadline: number(&request.prop("deadline")),
            phase: watch::Sender::new(Phase::Opening),
            logins: Mutex::default(),
        })
    }

    pub(super) fn close(&self) {
        self.phase.send_replace(Phase::Closed);
    }

    fn active(&self) -> bool {
        *self.phase.borrow() != Phase::Closed && now_ms() < self.deadline
    }

    fn owns(&self, name: &str, url: &str) -> bool {
        self.managed.iter().any(|(n, u)| n == name || u == url)
    }

    fn manages(&self, name: &str, url: &str) -> bool {
        self.managed.iter().any(|(n, u)| n == name && u == url)
    }
}

fn cancelled() -> Js {
    Js::obj(vec![("kind", Js::str("cancelled"))])
}

impl Run {
    /// The session is set up: follow its sign-in requests and probe its
    /// remote servers.
    pub(super) fn watch_sign_ins(self: &Arc<Self>) {
        if let Some(auth) = &self.auth {
            auth.phase.send_if_modified(|phase| {
                let opening = *phase == Phase::Opening;
                if opening {
                    *phase = Phase::Ready;
                }
                opening
            });
        }
        if !self.flag("wantsOauthNotice") {
            return;
        }
        lock(&self.state).notify_oauth = self.auth.is_none();
        let servers: Vec<(String, Option<String>, Option<String>)> = self
            .request
            .prop("mcpServers")
            .spread_entries()
            .into_iter()
            .map(|(name, server)| (name, text(&server.prop("type")), text(&server.prop("url"))))
            .collect();
        let facts: Vec<McpServerFacts> = servers
            .iter()
            .map(|(name, kind, url)| McpServerFacts {
                name: name.clone(),
                kind: kind.clone(),
                routed: self
                    .auth
                    .as_ref()
                    .is_some_and(|auth| auth.owns(name, url.as_deref().unwrap_or(""))),
            })
            .collect();
        for name in oauth_probe_servers(&facts) {
            let url = servers.iter().find(|s| s.0 == name).and_then(|s| s.2.clone());
            let url = url.unwrap_or_else(|| name.clone());
            if self.auth.is_some() {
                self.route_login(name, url, None);
                continue;
            }
            let run = Arc::clone(self);
            self.tokio.spawn(async move {
                // A failed probe means nothing: the turn goes on without it.
                if let Ok(Some(page)) = run.login(&name).await {
                    let id = format!("proactive-{name}-{}", now_ms());
                    run.notify_oauth(&name, &url, &id, Some(&page));
                }
            });
        }
    }

    /// Start the CLI's own sign-in to `server`; answers the page to open.
    async fn login(&self, server: &str) -> Result<Option<String>, String> {
        let params = vec![("serverName", Js::str(server))];
        let answer = self.call("session.mcp.oauth.login", params).await?;
        Ok(text(&answer.prop("authorizationUrl")))
    }

    fn notify_oauth(&self, server: &str, url: &str, request_id: &str, page: Option<&str>) {
        let event = Js::obj(vec![
            ("serverName", Js::str(server)),
            ("serverUrl", Js::str(url)),
            ("authorizationUrl", Js::opt_str(page)),
            ("requestId", Js::str(request_id)),
            ("sessionId", Js::str(self.session_id())),
        ]);
        self.emit(json!({ "kind": "oauth", "event": render(&event) }));
    }

    /// `mcp.oauth_required`.
    pub(super) fn on_oauth_required(self: &Arc<Self>, request: Js) {
        if self.flag("wantsMcpAuth") && request.prop("requestId").truthy() {
            let (run, request) = (Arc::clone(self), request.clone());
            self.tokio.spawn(async move { run.answer_auth(&request).await });
        }
        if !lock(&self.state).notify_oauth {
            return;
        }
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            let field = |key: &str| text(&request.prop(key)).unwrap_or_default();
            let (server, url) = (field("serverName"), field("serverUrl"));
            // Without a page the notice still tells the user which server.
            let page = run.login(&server).await.ok().flatten();
            run.notify_oauth(&server, &url, &field("requestId"), page.as_deref());
        });
    }

    async fn answer_auth(self: &Arc<Self>, request: &Js) {
        let result = self.auth_result(request).await;
        if self.handle_auth(&request.prop("requestId"), result).await.is_err() {
            let _ = self.handle_auth(&request.prop("requestId"), cancelled()).await;
        }
    }

    async fn handle_auth(&self, id: &Js, result: Js) -> Result<Js, String> {
        let params = vec![("requestId", id.clone()), ("result", result)];
        self.call("session.mcp.oauth.handlePendingRequest", params).await
    }

    /// What the CLI gets for a server that wants a token.
    async fn auth_result(self: &Arc<Self>, request: &Js) -> Js {
        if let Some(auth) = &self.auth {
            let field = |key: &str| text(&request.prop(key)).unwrap_or_default();
            let (name, url) = (field("serverName"), field("serverUrl"));
            if !auth.active() {
                return cancelled();
            }
            if !auth.manages(&name, &url) {
                if !auth.owns(&name, &url) {
                    self.route_login(name, url, Some(field("requestId")));
                }
                return cancelled();
            }
        }
        let question = Js::obj(vec![
            ("request", request.clone()),
            ("invocation", Js::obj(vec![("sessionId", Js::str(self.session_id()))])),
        ]);
        let Ok(result) = self.ask("mcpAuth", &question).await else { return cancelled() };
        if self.auth.as_ref().is_some_and(|auth| !auth.active()) {
            return cancelled();
        }
        if result.prop("kind") == Js::str("cancelled") {
            cancelled()
        } else if text(&result.prop("accessToken")).is_some() {
            result.spread(vec![("kind", Js::str("token"))])
        } else if result.prop("kind") == Js::str("runtimeRefresh")
            && request.prop("runtimeRefreshSupported") == Js::Bool(true)
        {
            Js::obj(vec![("kind", Js::str("runtimeRefresh"))])
        } else {
            cancelled()
        }
    }

    /// Start the CLI's sign-in to a server CoC does not manage, once at a
    /// time. `request_id` is the CLI's request that asked for it.
    fn route_login(self: &Arc<Self>, name: String, url: String, request_id: Option<String>) {
        let Some(auth) = &self.auth else { return };
        if !auth.active()
            || !self.flag("wantsOauthNotice")
            || auth.owns(&name, &url)
            || !lock(&auth.logins).insert(name.clone())
        {
            return;
        }
        let run = Arc::clone(self);
        self.tokio.spawn(async move {
            run.routed_login(&name, &url, request_id.as_deref()).await;
            if let Some(auth) = &run.auth {
                lock(&auth.logins).remove(&name);
            }
        });
    }

    async fn routed_login(&self, name: &str, url: &str, request_id: Option<&str>) {
        let Some(auth) = &self.auth else { return };
        // The session may still be opening: it waits for this very request.
        let mut phase = auth.phase.subscribe();
        let _ = phase.wait_for(|phase| *phase != Phase::Opening).await;
        if !auth.active() {
            return;
        }
        let login = async {
            if let Some(id) = request_id {
                // Acknowledged before the sign-in starts; a second one is safe.
                self.handle_auth(&Js::str(id), cancelled()).await?;
            }
            if !auth.active() {
                return Err(String::new());
            }
            self.login(name).await
        };
        let page = login.await;
        if !auth.active() {
            return;
        }
        match (request_id, page) {
            (Some(id), page) => {
                self.notify_oauth(name, url, id, page.ok().flatten().as_deref());
            }
            (None, Ok(Some(page))) => {
                self.notify_oauth(name, url, &format!("proactive-{name}"), Some(&page));
            }
            (None, _) => {}
        }
    }
}
