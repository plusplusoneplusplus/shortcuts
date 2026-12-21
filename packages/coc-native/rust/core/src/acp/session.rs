//! The JSON a CoC turn sends an ACP agent, sans IO (except reading image
//! attachments): the `initialize` handshake and what it answers, the MCP
//! server list, the prompt blocks, and permission requests and answers.
//!
//! Ported from coc-agent-sdk's `AcpSDKService` helpers; output is
//! `JSON.stringify` of the objects it built, key order included.

use std::path::Path;

use base64::Engine;

use crate::transcripts::json::{write_js_string, Json};

/// ACP protocol version this client speaks.
pub const PROTOCOL_VERSION: f64 = 1.0;

/// `initialize`'s params: CoC hosts no file system or terminals for the
/// agent, which uses its own tools.
pub const INITIALIZE_PARAMS: &str = r#"{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"coc","version":"1"}}"#;

/// What the agent said it can do.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Capabilities {
    pub load_session: bool,
    pub images: bool,
    pub mcp_http: bool,
    pub mcp_sse: bool,
    pub system_prompt: bool,
}

/// Read `initialize`'s result. Anything but protocol version 1 is refused
/// with `unsupported ACP protocol version <String(v)>`.
pub fn read_initialize(result: &str) -> Result<Capabilities, String> {
    let result = Json::parse(result).unwrap_or(Json::Null);
    match result.get("protocolVersion") {
        Some(Json::Num(version)) if *version == PROTOCOL_VERSION => {}
        other => return Err(format!("unsupported ACP protocol version {}", js_string(other))),
    }
    let Some(caps) = result.get("agentCapabilities").filter(|c| !matches!(c, Json::Null)) else {
        return Ok(Capabilities::default());
    };
    let flag = |parent: Option<&Json>, key: &str| truthy(parent.and_then(|p| p.get(key)));
    Ok(Capabilities {
        load_session: flag(Some(caps), "loadSession"),
        images: flag(caps.get("promptCapabilities"), "image"),
        mcp_http: flag(caps.get("mcpCapabilities"), "http"),
        mcp_sse: flag(caps.get("mcpCapabilities"), "sse"),
        system_prompt: truthy(caps.get("sessionCapabilities").and_then(|s| s.get("systemPrompt"))),
    })
}

fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `String(value)` for a JSON value (`undefined` when absent).
fn js_string(value: Option<&Json>) -> String {
    match value {
        None => "undefined".into(),
        Some(Json::Null) => "null".into(),
        Some(Json::Bool(b)) => b.to_string(),
        Some(Json::Str(s)) => s.clone(),
        Some(Json::Num(_)) => value.map(Json::stringify).unwrap_or_default(),
        Some(Json::Arr(items)) => items
            .iter()
            .map(|item| match item {
                Json::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Json::Obj(_)) => "[object Object]".into(),
    }
}

/// CoC's own tools as an MCP server: over HTTP when the agent takes HTTP
/// servers, else the stdio bridge child.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ToolBridge {
    pub http_url: String,
    pub http_headers: Vec<(String, String)>,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// The bridge's MCP server name.
pub const BRIDGE_NAME: &str = crate::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;

/// An MCP server CoC's config names but the agent can't use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkippedServer {
    pub name: String,
    pub transport: String,
}

/// The `mcpServers` list (JSON text) for `session/new` and `session/load`
/// from CoC's `[name, config]` pairs (configs as JSON text), plus the tool
/// bridge. Disabled servers are left out; HTTP and SSE servers the agent
/// can't take are skipped and reported.
pub fn mcp_servers(
    configs: &[(String, String)],
    bridge: Option<&ToolBridge>,
    caps: &Capabilities,
) -> (String, Vec<SkippedServer>) {
    let mut out = String::from("[");
    let mut skipped = Vec::new();
    let mut first = true;
    let mut push = |out: &mut String, entry: String| {
        if !std::mem::take(&mut first) {
            out.push(',');
        }
        out.push_str(&entry);
    };
    for (name, config) in configs {
        let config = Json::parse(config).unwrap_or(Json::Null);
        if matches!(config.get("enabled"), Some(Json::Bool(false))) {
            continue;
        }
        let kind = config.get("type").and_then(Json::as_str);
        if let Some(transport @ ("http" | "sse")) = kind {
            let supported = if transport == "http" { caps.mcp_http } else { caps.mcp_sse };
            if !supported {
                skipped.push(SkippedServer { name: name.clone(), transport: transport.into() });
                continue;
            }
            let mut entry = String::from("{\"type\":");
            write_js_string(&mut entry, transport);
            entry.push_str(",\"name\":");
            write_js_string(&mut entry, name);
            if let Some(url) = config.get("url") {
                entry.push_str(",\"url\":");
                url.write(&mut entry);
            }
            entry.push_str(",\"headers\":");
            pairs(&mut entry, config.get("headers"));
            entry.push('}');
            push(&mut out, entry);
            continue;
        }
        let Some(command) = config.get("command") else { continue };
        let mut entry = String::from("{\"name\":");
        write_js_string(&mut entry, name);
        entry.push_str(",\"command\":");
        command.write(&mut entry);
        entry.push_str(",\"args\":");
        match config.get("args").filter(|a| !matches!(a, Json::Null)) {
            Some(args) => args.write(&mut entry),
            None => entry.push_str("[]"),
        }
        entry.push_str(",\"env\":");
        pairs(&mut entry, config.get("env"));
        entry.push('}');
        push(&mut out, entry);
    }
    if let Some(bridge) = bridge {
        let mut entry = String::new();
        if caps.mcp_http {
            entry.push_str("{\"type\":\"http\",\"name\":");
            write_js_string(&mut entry, BRIDGE_NAME);
            entry.push_str(",\"url\":");
            write_js_string(&mut entry, &bridge.http_url);
            entry.push_str(",\"headers\":");
            string_pairs(&mut entry, &bridge.http_headers);
        } else {
            entry.push_str("{\"name\":");
            write_js_string(&mut entry, BRIDGE_NAME);
            entry.push_str(",\"command\":");
            write_js_string(&mut entry, &bridge.command);
            entry.push_str(",\"args\":[");
            for (index, arg) in bridge.args.iter().enumerate() {
                if index > 0 {
                    entry.push(',');
                }
                write_js_string(&mut entry, arg);
            }
            entry.push_str("],\"env\":");
            string_pairs(&mut entry, &bridge.env);
        }
        entry.push('}');
        push(&mut out, entry);
    }
    out.push(']');
    (out, skipped)
}

/// `Object.entries(values ?? {}).map(([name, value]) => ({ name, value }))`.
fn pairs(out: &mut String, values: Option<&Json>) {
    out.push('[');
    let entries = match values {
        Some(Json::Obj(entries)) => entries.as_slice(),
        _ => &[],
    };
    for (index, (key, value)) in entries.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        write_js_string(out, key);
        out.push_str(",\"value\":");
        value.write(out);
        out.push('}');
    }
    out.push(']');
}

fn string_pairs(out: &mut String, values: &[(String, String)]) {
    out.push('[');
    for (index, (key, value)) in values.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        out.push_str("{\"name\":");
        write_js_string(out, key);
        out.push_str(",\"value\":");
        write_js_string(out, value);
        out.push('}');
    }
    out.push(']');
}

/// A file the user attached.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attachment {
    pub path: String,
    /// `file` or `directory`.
    pub kind: String,
}

fn image_mime(path: &str) -> Option<&'static str> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// `session/prompt`'s `prompt` (JSON text): the text, then image
/// attachments inline when the agent takes images; every other attachment
/// (and an image that can't be read) is listed by path under the text.
pub fn prompt_blocks(text: &str, attachments: &[Attachment], images: bool) -> String {
    let mut inline = Vec::new();
    let mut listed = Vec::new();
    for attachment in attachments {
        if attachment.kind == "file" && images {
            if let Some(mime) = image_mime(&attachment.path) {
                if let Ok(bytes) = std::fs::read(&attachment.path) {
                    inline.push((mime, base64::engine::general_purpose::STANDARD.encode(bytes)));
                    continue;
                }
            }
        }
        listed.push(attachment.path.as_str());
    }
    let mut full = text.to_owned();
    if !listed.is_empty() {
        full.push_str("\n\nAttached files/directories:\n");
        full.push_str(&listed.iter().map(|p| format!("- {p}")).collect::<Vec<_>>().join("\n"));
    }
    let mut out = String::from("[{\"type\":\"text\",\"text\":");
    write_js_string(&mut out, &full);
    out.push('}');
    for (mime, data) in inline {
        out.push_str(",{\"type\":\"image\",\"mimeType\":");
        write_js_string(&mut out, mime);
        out.push_str(",\"data\":");
        write_js_string(&mut out, &data);
        out.push('}');
    }
    out.push(']');
    out
}

/// The first prompt of a new session when the agent can't take a system
/// prompt: the system text wrapped in `<system>` before the user's.
pub fn with_system(system: &str, prompt: &str) -> String {
    format!("<system>\n{system}\n</system>\n\n{prompt}")
}

/// A `session/request_permission` as CoC's Copilot-shaped permission
/// request (JSON text), and the tool call it is for.
pub fn permission_request(params: &Json) -> (String, Option<String>) {
    let empty = Json::Obj(Vec::new());
    let tool_call = params.get("toolCall").filter(|t| t.is_object()).unwrap_or(&empty);
    let tool_call_id = tool_call
        .get("toolCallId")
        .and_then(Json::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let title = tool_call.get("title").and_then(Json::as_str).unwrap_or("");
    let input = tool_call.get("rawInput").filter(|i| i.is_object()).unwrap_or(&empty);
    let first_location = tool_call
        .get("locations")
        .and_then(Json::as_array)
        .and_then(|l| l.first())
        .filter(|l| l.is_object())
        .and_then(|l| l.get("path"));
    let file_path = match first_location {
        Some(Json::Str(path)) => path.as_str(),
        _ => input.get("path").and_then(Json::as_str).unwrap_or(""),
    };
    let mut out = String::from("{\"kind\":");
    let field = |out: &mut String, key: &str, value: &str| {
        out.push_str(",\"");
        out.push_str(key);
        out.push_str("\":");
        write_js_string(out, value);
    };
    match tool_call.get("kind").and_then(Json::as_str) {
        Some("execute") => {
            let command = input.get("command").and_then(Json::as_str).unwrap_or(title);
            out.push_str("\"shell\"");
            field(&mut out, "fullCommandText", command);
            field(&mut out, "intention", title);
            out.push_str(",\"commands\":[],\"possiblePaths\":[],\"possibleUrls\":[],\"hasWriteFileRedirection\":false,\"canOfferSessionApproval\":false");
        }
        Some("edit" | "delete" | "move") => {
            out.push_str("\"write\"");
            field(&mut out, "fileName", file_path);
            field(&mut out, "intention", title);
            out.push_str(",\"diff\":\"\"");
        }
        Some("read" | "search") => {
            out.push_str("\"read\"");
            field(&mut out, "path", file_path);
            field(&mut out, "intention", title);
        }
        Some("fetch") => {
            out.push_str("\"url\"");
            field(&mut out, "url", input.get("url").and_then(Json::as_str).unwrap_or(""));
            field(&mut out, "intention", title);
        }
        _ => {
            out.push_str("\"custom-tool\"");
            field(&mut out, "toolName", if title.is_empty() { "tool" } else { title });
            field(&mut out, "toolDescription", title);
            out.push_str(",\"args\":");
            input.write(&mut out);
        }
    }
    if let Some(id) = &tool_call_id {
        field(&mut out, "toolCallId", id);
    }
    out.push('}');
    (out, tool_call_id)
}

/// The caller's verdict on a permission request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PermissionVerdict {
    pub approved: bool,
    /// Approved for the session or location, not just once.
    pub lasting: bool,
}

/// The cancelled outcome.
pub const PERMISSION_CANCELLED: &str = r#"{"outcome":{"outcome":"cancelled"}}"#;

/// The agent's option that matches `verdict` (allow or reject, lasting
/// first when lasting), as `session/request_permission`'s result; cancelled
/// when no option matches.
pub fn permission_outcome(params: &Json, verdict: PermissionVerdict) -> String {
    let preferred: [&str; 2] = match (verdict.approved, verdict.lasting) {
        (true, true) => ["allow_always", "allow_once"],
        (true, false) => ["allow_once", "allow_always"],
        (false, _) => ["reject_once", "reject_always"],
    };
    let offered: Vec<&Json> = params
        .get("options")
        .and_then(Json::as_array)
        .map(|options| options.iter().filter(|o| o.is_object()).collect())
        .unwrap_or_default();
    let chosen = preferred.iter().find_map(|kind| {
        offered.iter().find(|o| o.get("kind").and_then(Json::as_str) == Some(kind))
    });
    let Some(option) = chosen else {
        return PERMISSION_CANCELLED.to_owned();
    };
    let mut out = String::from("{\"outcome\":{\"outcome\":\"selected\"");
    if let Some(id) = option.get("optionId") {
        out.push_str(",\"optionId\":");
        id.write(&mut out);
    }
    out.push_str("}}");
    out
}

#[cfg(test)]
mod tests;
