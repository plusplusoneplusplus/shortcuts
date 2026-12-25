//! A session of a Copilot CLI with just one MCP server, and no chat: to sign in
//! to the server ([`super::login`]), or to see what it offers with the sign-in
//! Copilot has (`own_mcp_servers`).

use coc_native_core::agent_rules::copilot::session_params;
use coc_native_core::ralph::json::Js;
use tokio::time::timeout;

use super::login::LOAD_TIMEOUT;
use crate::copilot_cli::CopilotCli;

/// [`Self::end`] it: that stops the CLI.
pub struct McpSession {
    cli: CopilotCli,
    id: String,
    server: String,
}

impl McpSession {
    /// Open a session where only `server` is on, defined by `config`.
    /// `disabled` are the names of others that the CLI's own files may define.
    pub async fn open(
        cli: CopilotCli,
        (server, config): (&str, &Js),
        folder: Option<&str>,
        disabled: Option<&[String]>,
    ) -> Result<Self, String> {
        let session = Self { cli, id: uuid::Uuid::new_v4().to_string(), server: server.to_owned() };
        let mut definition = config.clone();
        if definition.prop("tools").is_nullish() {
            // The CLI only connects to a server whose tools it may use.
            definition.set("tools", Js::Arr(vec![Js::str("*")]));
        }
        let mut config = vec![
            ("mcpServers", Js::Obj(vec![(server.to_owned(), definition)])),
            ("workingDirectory", Js::opt_str(folder)),
        ];
        if let Some(names) = disabled {
            config.push(("disabledMcpServers", Js::Arr(names.iter().map(Js::str).collect())));
        }
        let params = session_params(&Js::obj(vec![
            ("sessionId", Js::str(&session.id)),
            ("config", Js::obj(config)),
            ("requestPermission", Js::Bool(true)),
            ("requestUserInput", Js::Bool(false)),
        ]));
        let params = params.stringify().unwrap_or_default();
        match session.cli.call("session.create", &params).await {
            Ok(_) => Ok(session),
            Err(error) => {
                session.end().await;
                Err(error)
            }
        }
    }

    pub async fn call(&self, method: &str, more: Vec<(&str, Js)>) -> Result<Js, String> {
        let mut params = vec![("sessionId", Js::str(&self.id))];
        params.extend(more);
        self.cli.call(method, &Js::obj(params).stringify().unwrap_or_default()).await
    }

    /// How the CLI's connection to the server is, once it has one.
    pub async fn status(&self) -> Result<Option<String>, String> {
        let answer = self.call("session.mcp.list", Vec::new()).await?;
        let Js::Arr(servers) = answer.prop("servers") else { return Ok(None) };
        let name = Js::str(&self.server);
        let own = servers.iter().find(|server| server.prop("name") == name);
        Ok(own.map(|own| own.prop("status").js_string()))
    }

    pub fn is_running(&self) -> bool {
        self.cli.is_running()
    }

    pub async fn end(self) {
        if self.is_running() {
            let _ = timeout(LOAD_TIMEOUT, self.call("session.detach", Vec::new())).await;
        }
        self.cli.stop().await;
    }
}
