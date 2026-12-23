//! Read-only `session.*` methods public extensions call, answered from the
//! CoC conversation. Results follow the SDK's api.schema.json shapes; CoC
//! has no agents, plan file or Copilot skills catalog for extensions, so
//! those answer empty, as a CLI session without them does.

use super::events::{is_role, turns};
use super::{now_iso, obj, str};
use crate::transcripts::json::Json;

/// What a method is answered from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    /// The conversation snapshot.
    Conversation,
    /// The owner's running canvases and their open instances.
    Canvases,
    Extensions,
    McpServers,
    Nothing,
}

/// The session a method answers for.
pub struct Session<'a> {
    pub id: &'a str,
    pub working_directory: &'a str,
    pub workspace_path: Option<&'a str>,
}

/// Where the answer to `method` comes from; `None` for a method that is not
/// one of these.
pub fn source(method: &str) -> Option<Source> {
    Some(match method {
        "session.model.getCurrent"
        | "session.model.list"
        | "session.metadata.snapshot"
        | "session.metadata.isProcessing"
        | "session.usage.getMetrics"
        | "session.mode.get"
        | "session.name.get"
        | "session.workspaces.getWorkspace" => Source::Conversation,
        "session.canvas.list" | "session.canvas.listOpen" => Source::Canvases,
        "session.extensions.list" => Source::Extensions,
        "session.mcp.listConfigured" => Source::McpServers,
        "session.skills.list"
        | "session.agent.list"
        | "session.agent.getCurrent"
        | "session.plan.read" => Source::Nothing,
        _ => return None,
    })
}

/// The result of `method`; `data` is what its [`Source`] gave (`null` when
/// the host has none).
pub fn answer(method: &str, session: &Session, data: &Json) -> Json {
    let text = |key: &str| data.get(key).and_then(Json::as_str).filter(|text| !text.is_empty());
    let list = |key: &str| data.get(key).cloned().unwrap_or(Json::Arr(Vec::new()));
    let empty = || Json::Arr(Vec::new());
    let number = Json::Num;
    let model = text("model");
    match method {
        "session.model.getCurrent" => match model {
            Some(model) => obj([("modelId", str(model))]),
            None => obj([]),
        },
        "session.model.list" => {
            let models = model.map(|model| {
                let capabilities = obj([("supports", obj([])), ("limits", obj([]))]);
                obj([("id", str(model)), ("name", str(model)), ("capabilities", capabilities)])
            });
            obj([
                ("list", Json::Arr(models.into_iter().collect())),
                ("modelPriceCategories", empty()),
                ("quotaSnapshots", obj([])),
            ])
        }
        "session.metadata.snapshot" => {
            let mut fields = vec![
                ("sessionId".to_owned(), str(session.id)),
                ("startTime".to_owned(), time(data, "startTime")),
                ("modifiedTime".to_owned(), time(data, "modifiedTime")),
                ("isRemote".to_owned(), Json::Bool(false)),
                ("alreadyInUse".to_owned(), Json::Bool(false)),
                ("clientName".to_owned(), str("coc")),
                ("workspacePath".to_owned(), session.workspace_path.map_or(Json::Null, str)),
                ("workingDirectory".to_owned(), str(session.working_directory)),
                ("currentMode".to_owned(), mode(data)),
            ];
            if let Some(model) = model {
                fields.push(("selectedModel".to_owned(), str(model)));
            }
            fields.push(("sessionLimits".to_owned(), Json::Null));
            fields.push(("workspace".to_owned(), workspace(session, data)));
            Json::Obj(fields)
        }
        "session.metadata.isProcessing" => {
            let busy = matches!(text("status"), Some("running" | "queued" | "cancelling"));
            obj([("processing", Json::Bool(busy))])
        }
        "session.usage.getMetrics" => {
            let turns = turns(Some(data));
            let requests = turns.iter().filter(|turn| is_role(turn, "user")).count() as f64;
            let usage = |turn: &Json| turn.get("tokenUsage").filter(|u| u.is_object()).cloned();
            let last = turns.iter().rev().find_map(usage).unwrap_or(Json::Null);
            let changes = obj([
                ("linesAdded", number(0.0)),
                ("linesRemoved", number(0.0)),
                ("filesModifiedCount", number(0.0)),
                ("filesModified", empty()),
            ]);
            let metrics = match (model, data.get("usage").filter(|u| u.is_object())) {
                (Some(model), Some(usage)) => {
                    let calls = obj([("count", number(requests)), ("cost", number(0.0))]);
                    let tokens =
                        ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"]
                            .into_iter()
                            .filter_map(|key| Some((key.to_owned(), usage.get(key)?.clone())))
                            .collect();
                    obj([(model, obj([("requests", calls), ("usage", Json::Obj(tokens))]))])
                }
                _ => obj([]),
            };
            let mut fields = vec![
                ("totalPremiumRequestCost".to_owned(), number(0.0)),
                ("totalUserRequests".to_owned(), number(requests)),
                ("totalApiDurationMs".to_owned(), number(0.0)),
                ("sessionStartTime".to_owned(), time(data, "startTime")),
                ("codeChanges".to_owned(), changes),
                ("modelMetrics".to_owned(), metrics),
            ];
            if let Some(model) = model {
                fields.push(("currentModel".to_owned(), str(model)));
            }
            let tokens = |key: &str| last.get(key).cloned().unwrap_or(number(0.0));
            fields.push(("lastCallInputTokens".to_owned(), tokens("inputTokens")));
            fields.push(("lastCallOutputTokens".to_owned(), tokens("outputTokens")));
            Json::Obj(fields)
        }
        "session.canvas.list" => obj([("canvases", list("canvases"))]),
        "session.canvas.listOpen" => obj([("openCanvases", list("openCanvases"))]),
        "session.extensions.list" => {
            let extensions = if data.as_array().is_some() { data.clone() } else { empty() };
            obj([("extensions", extensions)])
        }
        "session.mcp.listConfigured" => {
            let servers = data.get("servers").and_then(Json::as_array).unwrap_or_default();
            obj([("servers", Json::Arr(servers.iter().map(configured_server).collect()))])
        }
        "session.skills.list" => obj([("skills", empty())]),
        "session.agent.list" => obj([("agents", empty())]),
        "session.agent.getCurrent" => obj([("agent", Json::Null)]),
        "session.mode.get" => mode(data),
        "session.name.get" => obj([("name", data.get("title").cloned().unwrap_or(Json::Null))]),
        "session.plan.read" => {
            obj([("exists", Json::Bool(false)), ("content", Json::Null), ("path", Json::Null)])
        }
        "session.workspaces.getWorkspace" => {
            let workspace = workspace(session, data);
            match session.workspace_path {
                Some(path) => obj([("workspace", workspace), ("path", str(path))]),
                None => obj([("workspace", workspace)]),
            }
        }
        _ => Json::Null,
    }
}

fn configured_server(server: &Json) -> Json {
    let field = |key: &str| server.get(key).cloned().unwrap_or(Json::Null);
    let status = field("status");
    let enabled = Json::Bool(status.as_str() != Some("disabled"));
    let mut live = vec![("status".to_owned(), status)];
    if let Some(error) = server.get("error").and_then(Json::as_str).filter(|e| !e.is_empty()) {
        live.push(("error".to_owned(), str(error)));
    }
    obj([
        ("name", field("name")),
        ("enabled", enabled),
        ("source", field("source")),
        ("live", Json::Obj(live)),
    ])
}

fn workspace(session: &Session, data: &Json) -> Json {
    let mut fields = vec![
        ("id".to_owned(), str(session.id)),
        ("cwd".to_owned(), str(session.working_directory)),
    ];
    if let Some(title) = data.get("title").and_then(Json::as_str).filter(|t| !t.is_empty()) {
        let user_named = data.get("userNamed") == Some(&Json::Bool(true));
        fields.push(("name".to_owned(), str(title)));
        fields.push(("user_named".to_owned(), Json::Bool(user_named)));
    }
    fields.push(("created_at".to_owned(), time(data, "startTime")));
    fields.push(("updated_at".to_owned(), time(data, "modifiedTime")));
    Json::Obj(fields)
}

/// CoC chat modes onto the CLI's three agent modes.
fn mode(data: &Json) -> Json {
    str(match data.get("mode").and_then(Json::as_str) {
        Some("plan") => "plan",
        Some("autopilot") => "autopilot",
        _ => "interactive",
    })
}

/// An ISO time of the snapshot (`modifiedTime` falls back to `startTime`),
/// or now.
fn time(data: &Json, key: &str) -> Json {
    let found = data.get(key).or_else(|| data.get("startTime")).and_then(Json::as_str);
    found.map_or_else(|| Json::Str(now_iso()), str)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SESSION: Session =
        Session { id: "chat", working_directory: "/repo", workspace_path: Some("/state") };

    fn ask(method: &str, data: &str) -> String {
        answer(method, &SESSION, &Json::parse(data).unwrap()).stringify()
    }

    #[test]
    fn answers_from_the_conversation() {
        let chat = r#"{"status":"running","model":"m","mode":"plan","title":"Fix","userNamed":true,
            "startTime":"2026-01-01T00:00:00.000Z","usage":{"inputTokens":4,"outputTokens":2},
            "turns":[{"role":"user","turnIndex":0},{"role":"assistant","turnIndex":1,"tokenUsage":{"inputTokens":3}}]}"#;
        assert_eq!(ask("session.model.getCurrent", chat), r#"{"modelId":"m"}"#);
        assert_eq!(ask("session.metadata.isProcessing", chat), r#"{"processing":true}"#);
        assert_eq!(ask("session.mode.get", chat), r#""plan""#);
        assert_eq!(ask("session.name.get", chat), r#"{"name":"Fix"}"#);
        assert_eq!(
            ask("session.workspaces.getWorkspace", chat),
            r#"{"workspace":{"id":"chat","cwd":"/repo","name":"Fix","user_named":true,"created_at":"2026-01-01T00:00:00.000Z","updated_at":"2026-01-01T00:00:00.000Z"},"path":"/state"}"#
        );
        let metrics = answer("session.usage.getMetrics", &SESSION, &Json::parse(chat).unwrap());
        assert_eq!(
            metrics.get("modelMetrics").unwrap().stringify(),
            r#"{"m":{"requests":{"count":1,"cost":0},"usage":{"inputTokens":4,"outputTokens":2}}}"#
        );
        assert_eq!(metrics.get("lastCallInputTokens"), Some(&Json::Num(3.0)));
        assert_eq!(metrics.get("lastCallOutputTokens"), Some(&Json::Num(0.0)));
    }

    #[test]
    fn answers_without_a_conversation_or_a_list() {
        assert_eq!(ask("session.model.getCurrent", "null"), "{}");
        assert_eq!(ask("session.mode.get", "null"), r#""interactive""#);
        assert_eq!(ask("session.name.get", "null"), r#"{"name":null}"#);
        assert_eq!(ask("session.canvas.list", "null"), r#"{"canvases":[]}"#);
        assert_eq!(ask("session.extensions.list", "null"), r#"{"extensions":[]}"#);
        assert_eq!(ask("session.mcp.listConfigured", "null"), r#"{"servers":[]}"#);
        assert_eq!(
            ask(
                "session.mcp.listConfigured",
                r#"{"servers":[{"name":"off","status":"disabled","source":"user","error":"x"}]}"#
            ),
            r#"{"servers":[{"name":"off","enabled":false,"source":"user","live":{"status":"disabled","error":"x"}}]}"#
        );
        assert_eq!(source("session.shell.exec"), None);
    }
}
