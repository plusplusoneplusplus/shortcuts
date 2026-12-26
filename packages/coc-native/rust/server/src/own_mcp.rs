//! CoC's own MCP server at `/mcp` when no Node server runs (`without_node`):
//! the chat tools ([`chat_tools`]) for MCP clients on this computer, over the
//! Streamable HTTP transport without sessions, as coc's `server/mcp/mcp-routes.ts`
//! and the MCP SDK answer it. `tools.json` holds the tools as clients see them;
//! coc's `test/server/mcp/own-mcp-golden.test.ts` writes it and `protocol.json`,
//! which the tests here answer again.

use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};

use axum::extract::State;
use axum::Extension;
use bytes::Bytes;
use coc_native_core::ralph::json::Js;
use futures_util::future::join_all;
use http_body_util::BodyExt;
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::{json, Value};

use crate::live_config::LiveConfig;
use crate::proxy::{empty, Asker, ProxyBody, Whole};
use crate::services::{from_this_machine, Registry};
use crate::web_pages;
use crate::without_node::json_answer;

mod chat_tools;
#[cfg(test)]
mod tests;

pub use chat_tools::ChatTools;

const TOOLS: &str = include_str!("own_mcp/tools.json");
/// Newest first; a client that asks for another one gets the newest.
const VERSIONS: [&str; 5] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const MAX_BATCH: usize = 100;

const REFUSED: i64 = -32000;
const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INTERNAL_ERROR: i64 = -32603;

/// Answer `/mcp` here. `forced` is `coc serve --mcp`, which has it on whatever
/// the settings say.
pub fn serve(registry: &mut Registry, tools: ChatTools, live: Option<LiveConfig>, forced: bool) {
    let served = Served { tools: Arc::new(tools), live, forced };
    for method in [
        Method::GET,
        Method::HEAD,
        Method::POST,
        Method::PUT,
        Method::PATCH,
        Method::DELETE,
        Method::OPTIONS,
    ] {
        registry.serve_programs(method, web_pages::MCP, answered, served.clone());
    }
}

#[derive(Clone)]
struct Served {
    tools: Arc<ChatTools>,
    live: Option<LiveConfig>,
    forced: bool,
}

async fn answered(
    State(Served { tools, live, forced }): State<Served>,
    Extension(asker): Extension<Asker>,
    method: Method,
    headers: HeaderMap,
    Whole(body): Whole,
) -> Response<ProxyBody> {
    let on = forced || live.as_ref().is_some_and(is_on);
    answer(&tools, on, &method, asker.caller.peer, &headers, &body).await
}

/// On unless `features.mcpServer` is false, read for every request.
fn is_on(live: &LiveConfig) -> bool {
    live.snapshot()
        .is_some_and(|live| live.config.prop("features").prop("mcpServer") != Js::Bool(false))
}

async fn answer(
    tools: &ChatTools,
    on: bool,
    method: &Method,
    peer: SocketAddr,
    headers: &HeaderMap,
    body: &Bytes,
) -> Response<ProxyBody> {
    if !on {
        return refuse(
            StatusCode::NOT_FOUND,
            REFUSED,
            "The CoC MCP server is turned off. Enable it in CoC (features.mcpServer) or start with `coc serve --mcp`.",
        );
    }
    if !from_this_machine(peer, headers) {
        let why = "The CoC MCP server accepts loopback clients only.";
        return refuse(StatusCode::FORBIDDEN, REFUSED, why);
    }
    if method != Method::POST {
        let mut refusal = refuse(StatusCode::METHOD_NOT_ALLOWED, REFUSED, "Method not allowed.");
        refusal.headers_mut().insert(header::ALLOW, HeaderValue::from_static("POST"));
        return refusal;
    }
    match messages(headers, body) {
        Ok((messages, batch)) => {
            let answers = join_all(messages.iter().map(|message| reply(tools, message))).await;
            let answers: Vec<String> = answers.into_iter().flatten().collect();
            match (answers.as_slice(), batch) {
                ([], _) => {
                    let mut accepted = Response::new(empty());
                    *accepted.status_mut() = StatusCode::ACCEPTED;
                    accepted
                }
                // One answer is no list, also to a batch.
                ([one], _) => json_text(StatusCode::OK, one.clone()),
                (all, _) => json_text(StatusCode::OK, format!("[{}]", all.join(","))),
            }
        }
        Err((status, code, why)) => refuse(status, code, &why),
    }
}

fn json_text(status: StatusCode, text: String) -> Response<ProxyBody> {
    json_answer(status, text).map(|body| body.map_err(|never| match never {}).boxed())
}

/// A request that is no MCP call.
fn refuse(status: StatusCode, code: i64, why: &str) -> Response<ProxyBody> {
    let error = json!({ "code": code, "message": why });
    json_text(status, json!({ "jsonrpc": "2.0", "error": error, "id": null }).to_string())
}

type Refusal = (StatusCode, i64, String);

/// The messages of a request, and whether they came as a list.
fn messages(headers: &HeaderMap, body: &Bytes) -> Result<(Vec<Value>, bool), Refusal> {
    let sent = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    let refused = |status, code, why: &str| Err((status, code, why.to_owned()));
    let accept = sent("accept").unwrap_or_default();
    if !accept.contains("application/json") || !accept.contains("text/event-stream") {
        let why = "Not Acceptable: Client must accept both application/json and text/event-stream";
        return refused(StatusCode::NOT_ACCEPTABLE, REFUSED, why);
    }
    let kind = sent("content-type").unwrap_or_default().split(';').next().unwrap_or_default();
    if !kind.trim().eq_ignore_ascii_case("application/json") {
        let why = "Unsupported Media Type: Content-Type must be application/json";
        return refused(StatusCode::UNSUPPORTED_MEDIA_TYPE, REFUSED, why);
    }
    let Ok(body) = serde_json::from_slice::<Value>(body) else {
        return refused(StatusCode::BAD_REQUEST, PARSE_ERROR, "Parse error: Invalid JSON");
    };
    let (messages, batch) = match body {
        Value::Array(messages) => (messages, true),
        message => (vec![message], false),
    };
    if messages.len() > MAX_BATCH {
        let why = format!("Invalid Request: Batch must not exceed {MAX_BATCH} messages");
        return Err((StatusCode::BAD_REQUEST, INVALID_REQUEST, why));
    }
    if !messages.iter().all(is_message) {
        let why = "Parse error: Invalid JSON-RPC message";
        return refused(StatusCode::BAD_REQUEST, PARSE_ERROR, why);
    }
    let starts = messages.iter().any(|message| message["method"] == "initialize");
    if starts && messages.len() > 1 {
        let why = "Invalid Request: Only one initialization request is allowed";
        return refused(StatusCode::BAD_REQUEST, INVALID_REQUEST, why);
    }
    if let Some(version) = sent("mcp-protocol-version") {
        if !starts && !VERSIONS.contains(&version) {
            let known = VERSIONS.join(", ");
            let why = format!(
                "Bad Request: Unsupported protocol version: {version} (supported versions: {known})"
            );
            return Err((StatusCode::BAD_REQUEST, REFUSED, why));
        }
    }
    Ok((messages, batch))
}

/// A JSON-RPC request, notification or answer.
fn is_message(message: &Value) -> bool {
    let id = &message["id"];
    let named = id.is_string() || id.is_i64() || id.is_u64();
    let unnamed = message.get("id").is_none();
    let answers = message["result"].is_object() || message["error"].is_object();
    message["jsonrpc"] == "2.0"
        && ((message["method"].is_string() && (named || unnamed)) || (named && answers))
}

/// The answer to one message; none to a notification or an answer.
async fn reply(tools: &ChatTools, message: &Value) -> Option<String> {
    let (id, method) = (message.get("id")?, message["method"].as_str()?);
    let params = &message["params"];
    let result = match method {
        "initialize" => started(params),
        "ping" => Ok("{}".to_owned()),
        "tools/list" => Ok(TOOLS.trim_end().to_owned()),
        "tools/call" => call(tools, params).await,
        _ => Err((METHOD_NOT_FOUND, "Method not found")),
    };
    Some(match result {
        Ok(result) => format!(r#"{{"result":{result},"jsonrpc":"2.0","id":{id}}}"#),
        Err((code, why)) => {
            let error = json!({ "code": code, "message": why });
            json!({ "jsonrpc": "2.0", "id": id, "error": error }).to_string()
        }
    })
}

type Answered = Result<String, (i64, &'static str)>;

fn started(params: &Value) -> Answered {
    let whole = params["capabilities"].is_object() && params["clientInfo"].is_object();
    let Some(asked) = params["protocolVersion"].as_str().filter(|_| whole) else {
        let why = "initialize needs protocolVersion, capabilities and clientInfo";
        return Err((INTERNAL_ERROR, why));
    };
    let version = VERSIONS.into_iter().find(|version| *version == asked).unwrap_or(VERSIONS[0]);
    let result = json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": true } },
        "serverInfo": { "name": "coc", "version": "1.0.0" },
    });
    Ok(result.to_string())
}

/// Run a tool. What goes wrong in it is for the model to read, so it is a
/// result and no error.
async fn call(tools: &ChatTools, params: &Value) -> Answered {
    let Some(name) = params["name"].as_str() else {
        return Err((INTERNAL_ERROR, "tools/call needs the name of a tool"));
    };
    let args = match params.get("arguments") {
        None => Js::obj(vec![]),
        Some(args) if args.is_object() => Js::from_value(args),
        Some(_) => return Err((INTERNAL_ERROR, "the arguments of a tool are an object")),
    };
    let result = match check(name, &args) {
        Ok(()) => tools.run(name, &args).await.map(|result| pretty(&result)),
        Err(why) => Err(format!("MCP error -32602: {why}")),
    };
    let text = |text: String| json!([{ "type": "text", "text": text }]);
    let result = match result {
        Ok(result) => json!({ "content": text(result) }),
        Err(why) => json!({ "content": text(why), "isError": true }),
    };
    Ok(result.to_string())
}

fn pretty(result: &Js) -> String {
    result.to_pretty_json().unwrap_or_default()
}

/// Whether `args` are what the tool takes; the words are zod's.
fn check(name: &str, args: &Js) -> Result<(), String> {
    static PARSED: OnceLock<Js> = OnceLock::new();
    let tools = PARSED.get_or_init(|| Js::parse(TOOLS).unwrap_or(Js::Undef)).prop("tools");
    let tool = items(&tools).iter().find(|tool| tool.prop("name") == Js::str(name));
    let Some(tool) = tool else { return Err(format!("Tool {name} not found")) };
    let mut issues = Vec::new();
    look_at(&tool.prop("inputSchema"), args, "", &mut issues);
    if issues.is_empty() {
        return Ok(());
    }
    let issues = issues.join("\n");
    Err(format!("Input validation error: Invalid arguments for tool {name}: {issues}"))
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

/// Check `value` against the part of JSON Schema that `tools.json` uses.
fn look_at(schema: &Js, value: &Js, path: &str, issues: &mut Vec<String>) {
    let kind = schema.prop("type").js_string();
    let options = schema.prop("enum");
    let options: Vec<String> = items(&options).iter().map(Js::to_json).collect();
    let mut issue = |why: String| issues.push(format!("{why} at {path}"));
    if !options.is_empty() {
        if !options.contains(&value.stringify().unwrap_or_default()) {
            issue(match options.as_slice() {
                [only] => format!("Invalid input: expected {only}"),
                _ => format!("Invalid option: expected one of {}", options.join("|")),
            });
        }
        return;
    }
    let number = kind == "number" || kind == "integer";
    let fits = match value {
        Js::Str(_) => kind == "string",
        Js::Num(_) => number,
        Js::Bool(_) => kind == "boolean",
        Js::Arr(_) => kind == "array",
        Js::Undef | Js::Null => false,
        _ => kind == "object",
    };
    if !fits {
        let given = match value {
            Js::Undef => "undefined",
            Js::Null => "null",
            Js::Bool(_) => "boolean",
            Js::Num(_) => "number",
            Js::Str(_) => "string",
            Js::Arr(_) => "array",
            _ => "object",
        };
        let kind = if number { "number" } else { &kind };
        return issue(format!("Invalid input: expected {kind}, received {given}"));
    }
    let limit = |key: &str| match schema.prop(key) {
        Js::Num(limit) => Some(limit),
        _ => None,
    };
    match value {
        Js::Str(text) => {
            if let Some(least) = limit("minLength").filter(|least| (text.len() as f64) < *least) {
                let least = Js::Num(least).js_string();
                issue(format!("Too small: expected string to have >={least} characters"));
            }
        }
        Js::Num(number) => {
            if kind == "integer" && number.fract() != 0.0 {
                return issue("Invalid input: expected int, received number".to_owned());
            }
            let bounds = [
                ("minimum", "Too small", ">=", number < &limit("minimum").unwrap_or(f64::MIN)),
                (
                    "exclusiveMinimum",
                    "Too small",
                    ">",
                    number <= &limit("exclusiveMinimum").unwrap_or(f64::MIN),
                ),
                ("maximum", "Too big", "<=", number > &limit("maximum").unwrap_or(f64::MAX)),
            ];
            for (key, what, sign, broken) in bounds {
                if broken {
                    let bound = schema.prop(key).js_string();
                    issue(format!("{what}: expected number to be {sign}{bound}"));
                }
            }
        }
        Js::Arr(values) => {
            if let Some(least) = limit("minItems").filter(|least| (values.len() as f64) < *least) {
                let least = Js::Num(least).js_string();
                issue(format!("Too small: expected array to have >={least} items"));
            }
            for (at, value) in values.iter().enumerate() {
                look_at(&schema.prop("items"), value, &format!("{path}[{at}]"), issues);
            }
        }
        Js::Bool(_) => {}
        fields => {
            let required = schema.prop("required");
            for (name, schema) in schema.prop("properties").js_entries() {
                let value = fields.prop(name);
                if value != Js::Undef || items(&required).contains(&Js::str(name)) {
                    let dot = if path.is_empty() { "" } else { "." };
                    look_at(schema, &value, &format!("{path}{dot}{name}"), issues);
                }
            }
        }
    }
}
