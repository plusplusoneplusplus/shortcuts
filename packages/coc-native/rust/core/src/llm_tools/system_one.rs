//! `system_one`: a quick judgment over content the chat already has.
//!
//! The model points at earlier tool results, workspace files or short text;
//! they become one labelled `state` text for the decision service. Every
//! failure is a `{ error, message, source? }` answer, so the model can fix a
//! source and retry.
//!
//! Host operations:
//! - `ledger.list({ excludeId, scope })`: this chat's tool calls, oldest
//!   first (`id`, `name`, `status`, `result`, `error`);
//! - `decisions.evaluate(state, questions)`: the service's response, or
//!   `{ refused: { code, message, details } }`.

use std::sync::LazyLock;

use regex::Regex;

use super::{first_set, is, items, some, when, Host, ToolError, ToolResult};
use crate::forge_skills::node_path;
use crate::ralph::json::Js;

const MAX_SOURCES: usize = 8;
const MAX_LAST: f64 = 5.0;
const MAX_TEXT_BYTES: usize = 4 * 1024;
const MAX_SOURCE_BYTES: usize = 64 * 1024;
const MAX_STATE_BYTES: usize = 200 * 1024;
/// Larger files are refused rather than read into memory.
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;

const INVALID: &str = "DECISION_INVALID_REQUEST";
const NOT_FOUND: &str = "SOURCE_NOT_FOUND";
const UNSUPPORTED: &str = "SOURCE_UNSUPPORTED";

struct Failure {
    code: &'static str,
    message: String,
}

fn fail<T>(code: &'static str, message: impl Into<String>) -> Result<T, Failure> {
    Err(Failure { code, message: message.into() })
}

impl Failure {
    fn answer(self, source: Js) -> Js {
        Js::obj(vec![
            ("error", Js::str(self.code)),
            ("message", Js::Str(self.message)),
            ("source", source),
        ])
    }
}

impl From<ToolError> for Failure {
    fn from(error: ToolError) -> Self {
        Failure { code: NOT_FOUND, message: error.message }
    }
}

/// One piece of the state: the label above it and what the answer says of it.
struct Section {
    label: String,
    content: String,
    reference: String,
    tool_call: Js,
}

impl Section {
    fn new(label: String, content: String, reference: String) -> Self {
        Section { label, content, reference, tool_call: Js::Undef }
    }

    /// Its description for the answer; trims the content to the budget.
    fn meta(&mut self) -> Js {
        let bytes = self.content.len();
        let trimmed = trim_to_budget(&self.content, MAX_SOURCE_BYTES);
        let meta = Js::obj(vec![
            ("ref", Js::str(&self.reference)),
            ("bytes", Js::Num(bytes as f64)),
            ("toolCallId", self.tool_call.clone()),
            ("trimmed", when(trimmed.is_some(), Js::Bool(true))),
        ]);
        if let Some(trimmed) = trimmed {
            self.content = trimmed;
        }
        meta
    }
}

/// The head and tail of `text` around a marker, when it is over `max` bytes.
fn trim_to_budget(text: &str, max: usize) -> Option<String> {
    let bytes = text.as_bytes();
    if bytes.len() <= max {
        return None;
    }
    let half = max / 2;
    let dropped = bytes.len() - half * 2;
    let head = String::from_utf8_lossy(&bytes[..half]);
    let tail = String::from_utf8_lossy(&bytes[bytes.len() - half..]);
    Some(format!("{head}\n… [trimmed {dropped} bytes] …\n{tail}"))
}

/// Lower case, without an MCP server's prefix (`mcp__coc_llm_tools__`).
fn normalize_name(name: &str) -> String {
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^mcp__[^\n]+?__").expect("valid"));
    PREFIX.replace(&name.to_lowercase(), "").into_owned()
}

fn content_of(call: &Js) -> Result<String, Failure> {
    static DATA_URL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^data:[^;,]+;base64,").expect("valid"));
    let result = first_set(vec![call.prop("result"), Js::str("")]).js_string();
    if result.contains('\0') || DATA_URL.is_match(&result) {
        let (name, id) = (call.prop("name").js_string(), call.prop("id").js_string());
        let message = format!("The {name} result (toolCallId {id}) is image or binary content.");
        return fail(UNSUPPORTED, message);
    }
    Ok(result)
}

async fn calls(scope: &str, ctx: &Js, host: &impl Host) -> Result<Vec<Js>, Failure> {
    let query = Js::obj(vec![("excludeId", ctx.prop("toolCallId")), ("scope", Js::str(scope))]);
    Ok(items(&host.call("ledger.list", vec![query]).await?).to_vec())
}

async fn tool_result(source: &Js, ctx: &Js, host: &impl Host) -> Result<Section, Failure> {
    let nth = match source.prop("nth") {
        Js::Undef => -1.0,
        Js::Num(nth) if nth.fract() == 0.0 && nth != 0.0 => nth,
        _ => return fail(INVALID, "`nth` must be a non-zero integer (-1 = latest, 1 = first)."),
    };
    let current = match source.prop("turn") {
        Js::Undef => false,
        turn if is(&turn, "any") => false,
        turn if is(&turn, "current") => true,
        _ => return fail(INVALID, "`turn` must be \"current\" or \"any\"."),
    };
    let tool = source.prop("tool").js_string();
    let wanted = normalize_name(&tool);
    let mut matches = calls(if current { "current" } else { "any" }, ctx, host).await?;
    matches.retain(|call| normalize_name(&call.prop("name").js_string()) == wanted);
    let running = |call: &&Js| is(&call.prop("status"), "running");
    let settled: Vec<&Js> = matches.iter().filter(|call| !running(call)).collect();
    let index = if nth < 0.0 { settled.len() as f64 + nth } else { nth - 1.0 };
    let call = if index < 0.0 { None } else { settled.get(index as usize) };
    let nth = Js::Num(nth).js_string();
    let Some(call) = call else {
        if settled.len() < matches.len() {
            return fail("SOURCE_PENDING", format!("The {tool} call is still running. Call system_one after it finishes, not in the same parallel batch."));
        }
        let scope = if current { "in the current turn" } else { "in this chat" };
        let found = settled.len();
        return fail(
            NOT_FOUND,
            format!("No completed {tool} call matches nth {nth} {scope} (found {found})."),
        );
    };
    if is(&call.prop("status"), "failed") {
        let error = first_set(vec![call.prop("error"), Js::str("unknown error")]).js_string();
        return fail("SOURCE_FAILED", format!("The matched {tool} call failed: {error}"));
    }
    let content = content_of(call)?;
    let (name, id) = (call.prop("name").js_string(), call.prop("id"));
    let label =
        format!("tool {name} #{nth} (toolCallId {}, {} bytes)", id.js_string(), content.len());
    Ok(Section { tool_call: id, ..Section::new(label, content, format!("{tool}#{nth}")) })
}

async fn last_results(count: &Js, ctx: &Js, host: &impl Host) -> Result<Vec<Section>, Failure> {
    let count = match count {
        Js::Num(n) if n.fract() == 0.0 && (1.0..=MAX_LAST).contains(n) => *n as usize,
        _ => return fail(INVALID, format!("`last` must be an integer from 1 to {MAX_LAST}.")),
    };
    let mut completed = calls("any", ctx, host).await?;
    completed.retain(|call| is(&call.prop("status"), "completed"));
    if completed.is_empty() {
        return fail(NOT_FOUND, "No completed tool calls in this chat.");
    }
    let picked = &completed[completed.len().saturating_sub(count)..];
    let of = picked.len();
    let section = |(at, call): (usize, &Js)| {
        let (at, content) = (at + 1, content_of(call)?);
        let (name, id) = (call.prop("name").js_string(), call.prop("id"));
        let (call_id, bytes) = (id.js_string(), content.len());
        let label = format!("tool {name} (last {at}/{of}, toolCallId {call_id}, {bytes} bytes)");
        Ok(Section { tool_call: id, ..Section::new(label, content, format!("last:{count}[{at}]")) })
    };
    picked.iter().enumerate().map(section).collect()
}

/// `"a-b"` or `"a"`, 1-based and inclusive.
fn line_range(lines: &str) -> Result<(usize, usize), Failure> {
    static RANGE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*([0-9]+)\s*(?:-\s*([0-9]+)\s*)?$").expect("valid"));
    let number = |text: &str| text.parse().unwrap_or(usize::MAX);
    if let Some(range) = RANGE.captures(lines) {
        let start = number(&range[1]);
        let end = range.get(2).map_or(start, |end| number(end.as_str()));
        if start >= 1 && end >= start {
            return Ok((start, end));
        }
    }
    let how = "Use \"a-b\" (1-based, inclusive) or a single line number.";
    fail(INVALID, format!("Invalid lines \"{lines}\". {how}"))
}

fn file(name: &str, lines: Js, root: &str) -> Result<Section, Failure> {
    let lines = match lines {
        Js::Undef => None,
        Js::Str(lines) => Some(lines),
        _ => return fail(INVALID, "`lines` must be a string like \"10-120\"."),
    };
    let range = lines.as_deref().map(line_range).transpose()?;
    let outside =
        || fail("SOURCE_OUTSIDE_WORKSPACE", format!("{name} is outside the workspace root."));
    let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let root = node_path::resolve(&cwd, &[root]);
    let target = node_path::resolve(&root, &[name]);
    let relative = node_path::relative(&cwd, &root, &target);
    if relative.starts_with("..") || node_path::is_absolute(&relative) {
        return outside();
    }
    let Ok(target) = std::fs::canonicalize(&target) else {
        return fail(NOT_FOUND, format!("File not found: {name}"));
    };
    let real_root = std::fs::canonicalize(&root).unwrap_or_else(|_| root.into());
    if !target.starts_with(&real_root) {
        return outside();
    }
    let unread = |err: std::io::Error| Failure { code: NOT_FOUND, message: err.to_string() };
    let info = std::fs::metadata(&target).map_err(unread)?;
    if !info.is_file() {
        return fail(UNSUPPORTED, format!("{name} is not a regular file."));
    }
    if info.len() > MAX_FILE_BYTES {
        let bytes = info.len();
        return fail(UNSUPPORTED, format!("{name} is too large to read ({bytes} bytes)."));
    }
    let bytes = std::fs::read(&target).map_err(unread)?;
    if bytes.contains(&0) {
        return fail(UNSUPPORTED, format!("{name} is binary."));
    }
    let mut content = String::from_utf8_lossy(&bytes).into_owned();
    let mut reference = name.to_owned();
    if let (Some((start, end)), Some(lines)) = (range, lines) {
        // Only the line breaks between two lines lose their `\r`.
        let shown = content.replace("\r\n", "\n");
        let shown = shown.split('\n').skip(start - 1).take(end - start + 1);
        content = shown.collect::<Vec<_>>().join("\n");
        reference = format!("{name}:{lines}");
    }
    Ok(Section::new(format!("file {reference}"), content, reference))
}

async fn sections_of(source: &Js, ctx: &Js, host: &impl Host) -> Result<Vec<Section>, Failure> {
    if !matches!(source, Js::Obj(_)) {
        return fail(INVALID, "Each source must be an object.");
    }
    if matches!(source.prop("tool"), Js::Str(_)) {
        return Ok(vec![tool_result(source, ctx, host).await?]);
    }
    if source.prop("last") != Js::Undef {
        return last_results(&source.prop("last"), ctx, host).await;
    }
    if let Js::Str(name) = source.prop("file") {
        let root = ctx.prop("workingDirectory").js_string();
        return Ok(vec![file(&name, source.prop("lines"), &root)?]);
    }
    if let Js::Str(text) = source.prop("text") {
        let bytes = text.len();
        if bytes > MAX_TEXT_BYTES {
            return fail(INVALID, format!("Text sources are limited to {MAX_TEXT_BYTES} bytes (got {bytes}). Point at the tool result or file instead."));
        }
        return Ok(vec![Section::new("text".into(), text, "text".into())]);
    }
    fail(INVALID, "Each source needs one of `tool`, `last`, `file`, or `text`.")
}

/// The state text and what each part of it is, or the error to answer.
async fn state_of(sources: &Js, ctx: &Js, host: &impl Host) -> Result<(String, Vec<Js>), Js> {
    let sources = items(sources);
    if sources.is_empty() || sources.len() > MAX_SOURCES {
        let message = format!("`sources` must list 1 to {MAX_SOURCES} items.");
        return Err(Failure { code: INVALID, message }.answer(Js::Undef));
    }
    let (mut parts, mut metas) = (Vec::new(), Vec::new());
    for (index, source) in sources.iter().enumerate() {
        let sections = sections_of(source, ctx, host).await;
        for mut section in sections.map_err(|why| why.answer(Js::Num(index as f64)))? {
            metas.push(section.meta());
            parts.push(format!("### [{}] {}\n{}", metas.len(), section.label, section.content));
        }
    }
    let state = parts.join("\n\n");
    let bytes = state.len();
    if bytes > MAX_STATE_BYTES {
        let message = format!("Resolved sources total {bytes} bytes; the limit is {MAX_STATE_BYTES}. Use fewer sources or narrower `lines`.");
        return Err(Failure { code: "STATE_TOO_LARGE", message }.answer(Js::Undef));
    }
    Ok((state, metas))
}

/// `systemOne.resolve`: `{ state, sources }`, or the error to answer.
pub(super) async fn resolve(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    match state_of(&args.prop("sources"), ctx, host).await {
        Ok((state, sources)) => {
            Js::obj(vec![("state", Js::Str(state)), ("sources", Js::Arr(sources))])
        }
        Err(error) => error,
    }
}

async fn judge(args: &Js, ctx: &Js, host: &impl Host) -> Result<Js, Js> {
    let sources = args.prop("sources");
    if !matches!(sources, Js::Arr(_)) {
        let message = "`sources` must be an array.".into();
        return Err(Failure { code: INVALID, message }.answer(Js::Undef));
    }
    let (state, sources) = state_of(&sources, ctx, host).await?;
    let request = vec![Js::Str(state), args.prop("questions")];
    let response = host.call("decisions.evaluate", request).await.map_err(|err| {
        Failure { code: "DECISION_UPSTREAM_FAILED", message: err.message }.answer(Js::Undef)
    })?;
    let refused = response.prop("refused");
    if refused.truthy() {
        return Err(Js::obj(vec![
            ("error", refused.prop("code")),
            ("message", refused.prop("message")),
            ("details", some(refused.prop("details"))),
        ]));
    }
    Ok(Js::obj(vec![
        ("answers", response.prop("answers")),
        ("sources", Js::Arr(sources)),
        ("model", response.prop("model")),
        ("durationMs", response.prop("metadata").prop("durationMs")),
    ]))
}

pub(super) async fn system_one(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let answer = judge(args, ctx, host).await.unwrap_or_else(|error| error);
    Ok(Js::Str(answer.stringify().unwrap_or_default()))
}
