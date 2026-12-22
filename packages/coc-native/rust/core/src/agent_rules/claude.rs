//! What coc's Claude service reads from the CLI and writes to its log.

use super::{head, list, text, trimmed};
use crate::claude::options::COC_LLM_TOOLS_MCP_SERVER_NAME;
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;
use crate::schedules::{iso_from_ms, js_trim};

const PROVIDER: &str = "claude";
/// The efforts CoC offers. The CLI also has `max`.
const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];

/// The models listed when the CLI cannot be asked.
pub fn fallback_models() -> Js {
    let model = |id: &str, name: &str, efforts: usize| {
        let mut entries = vec![("id", Js::str(id)), ("name", Js::str(name))];
        if efforts > 0 {
            let efforts = EFFORTS[..efforts].iter().map(|effort| Js::str(*effort)).collect();
            entries.push(("supportedReasoningEfforts", Js::Arr(efforts)));
        }
        Js::obj(entries)
    };
    Js::Arr(vec![
        model("claude-sonnet-4-6", "Claude Sonnet 4.6", 3),
        model("claude-opus-4-7", "Claude Opus 4.7", 4),
        model("claude-opus-4-6", "Claude Opus 4.6", 4),
        model("claude-haiku-4-5", "Claude Haiku 4.5", 0),
        model("claude-provider-default", "Claude Provider Default", 0),
    ])
}

/// The models in one line of CLI output: `undefined` when the line is not the
/// reply to the `init-1` request, `null` when that reply lists none.
pub fn cli_models(line: &Js) -> Js {
    let Some(message) = text(line).and_then(Js::parse) else { return Js::Undef };
    if text(&message.prop("type")) != Some("control_response") {
        return Js::Undef;
    }
    let response = message.prop("response");
    // Older CLIs put the id at the top level.
    let id = match message.prop("request_id") {
        Js::Undef | Js::Null => response.prop("request_id"),
        id => id,
    };
    if text(&id) != Some("init-1") {
        return Js::Undef;
    }
    let Some(Js::Arr(models)) = response.prop("response").get("models").cloned() else {
        let answered = response.prop("response").get("models").is_some();
        return if answered { Js::Null } else { Js::Undef };
    };
    let models: Vec<Js> = models.iter().filter_map(cli_model).collect();
    if models.is_empty() {
        Js::Null
    } else {
        Js::Arr(models)
    }
}

fn cli_model(model: &Js) -> Option<Js> {
    let (value, name) = (model.prop("value"), model.prop("displayName"));
    let (value, name) = (trimmed(&value), trimmed(&name));
    if value.is_empty() || name.is_empty() {
        return None;
    }
    let mut entries = vec![("id", Js::str(value)), ("name", Js::str(name))];
    // The description names the model family behind an alias.
    let description = model.prop("description");
    if !trimmed(&description).is_empty() {
        entries.push(("description", Js::str(trimmed(&description))));
    }
    let offered = list(&model.prop("supportedEffortLevels"));
    let efforts: Vec<Js> = EFFORTS
        .iter()
        .filter(|effort| offered.iter().any(|o| text(o) == Some(effort)))
        .map(|effort| Js::str(*effort))
        .collect();
    if !efforts.is_empty() {
        entries.push(("supportedReasoningEfforts", Js::Arr(efforts)));
    }
    Some(Js::obj(entries))
}

/// CoC's MCP servers as the CLI's `--mcp-config` names them; one without a URL
/// or command is left out.
pub fn mcp_servers(servers: &Js) -> Js {
    let mapped = servers.spread_entries().into_iter().filter_map(|(name, server)| {
        let kind = server.prop("type");
        let mut entries;
        if matches!(text(&kind), Some("http" | "sse")) {
            let url = server.prop("url");
            if !url.truthy() {
                return None;
            }
            entries = vec![("type", kind), ("url", url)];
            if server.prop("headers").truthy() {
                entries.push(("headers", server.prop("headers")));
            }
        } else {
            let command = server.prop("command");
            if !command.truthy() {
                return None;
            }
            let args = server.prop("args");
            entries = vec![
                ("type", Js::str("stdio")),
                ("command", command),
                ("args", if args.is_nullish() { Js::Arr(Vec::new()) } else { args }),
            ];
            if server.prop("env").truthy() {
                entries.push(("env", server.prop("env")));
            }
        }
        Some((name, Js::obj(entries)))
    });
    Js::Obj(mapped.collect())
}

/// The MCP servers a turn asks for, for the log: `names`, plus CoC's own when
/// the turn has tools.
pub fn mcp_server_names(args: &Js) -> Js {
    let names = list(&args.prop("names"));
    let mut names: Vec<&str> = names.iter().map(trimmed).filter(|name| !name.is_empty()).collect();
    if args.prop("hasTools").truthy() {
        names.push(COC_LLM_TOOLS_MCP_SERVER_NAME);
    }
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    names.dedup();
    Js::Arr(names.into_iter().map(Js::str).collect())
}

/// Log fields, set only when they hold something.
struct Fields(Js);

impl Fields {
    fn new(event: &str, context: &Js) -> Fields {
        let names = context.prop("mcpServerNames");
        Fields(Js::obj(vec![
            ("provider", Js::str(PROVIDER)),
            ("event", Js::str(event)),
            ("mcpConfigured", Js::Bool(!list(&names).is_empty())),
            ("mcpServerNames", names),
        ]))
    }

    fn string(&mut self, key: &str, value: &Js) {
        if !trimmed(value).is_empty() {
            self.0.set(key, Js::str(trimmed(value)));
        }
    }

    fn number(&mut self, key: &str, value: &Js) {
        if matches!(value, Js::Num(_)) {
            self.0.set(key, value.clone());
        }
    }

    fn boolean(&mut self, key: &str, value: &Js) {
        if matches!(value, Js::Bool(_)) {
            self.0.set(key, value.clone());
        }
    }

    fn context(&mut self, context: &Js) {
        for key in ["requestedModel", "effectiveModel", "workingDirectory", "permissionMode"] {
            self.string(key, &context.prop(key));
        }
    }
}

/// A failed `result` frame as logged: never its text.
pub fn result_failure(result: &Js, context: &Js) -> Js {
    let mut fields = Fields::new("claude_result_failure", context);
    fields.string("subtype", &result.prop("subtype"));
    fields.boolean("is_error", &result.prop("is_error"));
    fields.string("session_id", &result.prop("session_id"));
    fields.number("duration_ms", &result.prop("duration_ms"));
    fields.number("num_turns", &result.prop("num_turns"));
    fields.number("api_error_status", &result.prop("api_error_status"));
    fields.string("api_error_status", &result.prop("api_error_status"));
    fields.string("terminal_reason", &result.prop("terminal_reason"));
    fields.string("stop_reason", &result.prop("stop_reason"));
    fields.context(context);

    let limit = context.prop("latestRateLimitInfo");
    fields.string("rateLimitType", &limit.prop("rateLimitType"));
    fields.string("rateLimitStatus", &limit.prop("status"));
    fields.number("rateLimitUtilization", &limit.prop("utilization"));
    fields.number("rateLimitSurpassedThreshold", &limit.prop("surpassedThreshold"));
    fields.number("rateLimitResetsAt", &limit.prop("resetsAt"));
    fields.string("rateLimitResetDate", &reset_date(&limit.prop("resetsAt")));
    fields.string("rateLimitOverageStatus", &limit.prop("overageStatus"));
    fields.number("rateLimitOverageResetsAt", &limit.prop("overageResetsAt"));
    fields.string("rateLimitOverageResetDate", &reset_date(&limit.prop("overageResetsAt")));
    fields.boolean("rateLimitIsUsingOverage", &limit.prop("isUsingOverage"));
    fields.0
}

/// A reset time (seconds below 1e10, else milliseconds) as an ISO date.
fn reset_date(value: &Js) -> Js {
    match value {
        Js::Num(n) if *n > 0.0 => {
            let ms = if *n < 10_000_000_000.0 { n * 1000.0 } else { *n };
            iso_from_ms(ms).map_or(Js::Undef, Js::Str)
        }
        _ => Js::Undef,
    }
}

/// A thrown error as logged, with everything the request carried (prompt,
/// system text, MCP URLs, arguments, variables and headers) redacted.
/// `error` and `cause` hold the error's plain fields; `stack` its frames.
pub fn exception(args: &Js) -> Js {
    let context = args.prop("context");
    let secrets = secrets(&args.prop("request"));
    let mut fields = Fields::new("claude_sdk_exception", &context);
    fields.context(&context);
    for (key, value) in error_summary(&args.prop("error"), &secrets) {
        fields.0.set(key, value);
    }
    if let Js::Str(stack) = args.prop("stack") {
        let frames: Vec<String> = stack
            .split('\n')
            .skip(1)
            .map(js_trim)
            .filter(|line| line.starts_with("at "))
            .take(20)
            .filter_map(|line| redact(line, &secrets, 500))
            .collect();
        fields.string("stack", &Js::Str(frames.join("\n")));
    }
    let cause = error_summary(&args.prop("cause"), &secrets);
    if !cause.is_empty() {
        fields.0.set("cause", Js::obj(cause));
    }
    fields.0
}

fn error_summary(error: &Js, secrets: &[String]) -> Vec<(&'static str, Js)> {
    ["name", "message", "code", "status", "statusCode", "type"]
        .into_iter()
        .filter_map(|key| match error.prop(key) {
            value @ Js::Num(_) if !matches!(key, "name" | "message") => Some((key, value)),
            Js::Str(value) => Some((key, Js::Str(redact(&value, secrets, 1000)?))),
            _ => None,
        })
        .collect()
}

/// Every text in the request that must not reach the log, longest first.
fn secrets(request: &Js) -> Vec<String> {
    let mut values = vec![request.prop("prompt"), request.prop("systemMessage")];
    for (_, server) in request.prop("mcpServers").spread_entries() {
        values.push(server.prop("url"));
        values.extend(list(&server.prop("args")));
        for key in ["env", "headers"] {
            if let Js::Obj(entries) = server.prop(key) {
                values.extend(entries.into_iter().map(|(_, value)| value));
            }
        }
    }
    let mut secrets: Vec<String> =
        values.iter().map(trimmed).filter(|value| !value.is_empty()).map(str::to_owned).collect();
    secrets.sort_by_key(|value| std::cmp::Reverse(utf16_len(value)));
    secrets
}

fn redact(value: &str, secrets: &[String], max: usize) -> Option<String> {
    let mut value = js_trim(value).to_owned();
    if value.is_empty() {
        return None;
    }
    for secret in secrets {
        value = value.replace(secret.as_str(), "[redacted]");
    }
    if utf16_len(&value) > max {
        value = format!("{}...", head(&value, max));
    }
    Some(value)
}
