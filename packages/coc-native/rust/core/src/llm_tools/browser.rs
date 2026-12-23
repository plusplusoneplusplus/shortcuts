//! `browser`: one command to the browser the user shares, answered in text
//! the model can afford.
//!
//! A conversation (`ctx.browserKey`; `ctx.ticket` is from `browser.enqueue`,
//! or the end of the line) keeps its selected tab and what it last
//! saw of each tab across turns, so an action answers with what changed. Its
//! commands run one at a time; only a request for the user's help does not
//! wait for the ones before it.
//!
//! Host operations:
//! - `browser.start()`: raises when the turn has ended or browsing is off;
//! - `browser.execute(command, selectedTab?, queued)`: the browser's answer;
//!   raises when the turn ended meanwhile;
//! - `browser.saveScreenshot(image)`: the path it was written to.

use std::collections::{HashMap, VecDeque};
use std::pin::pin;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Value};
use tokio::sync::Notify;

use super::{first_set, is, items, Host, ToolError, ToolResult};
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::is_js_whitespace;
use crate::ralph::json::Js;

/// UTF-16 units each kind of answer may have.
const SNAPSHOT_CAP: usize = 6000;
const READ_CAP: usize = 8000;
const EVAL_CAP: usize = 4000;
const DELTA_LINES: usize = 40;

const EXPAND_FRAMES: &str = "[truncated: output-limit; use frames/read with an available handle]";
const EVAL_HINT: &str = "\ntruncated - return a smaller result";
const DELTA_HINT: &str = "truncated - snapshot to inspect remaining changes";

// ---------------------------------------------------------------------------
// What a conversation remembers
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Chat {
    memory: Mutex<Memory>,
    moved: Notify,
}

struct Memory {
    /// Tickets of the commands that have not finished, first the one running.
    line: VecDeque<f64>,
    /// Whether a queued command ever ran, so there is something to keep.
    used: bool,
    selected: Js,
    /// By tab: the pages it showed (`scope`) and the elements on them.
    snapshots: HashMap<String, (String, Elements)>,
    removed: bool,
}

impl Default for Memory {
    fn default() -> Self {
        Self {
            line: VecDeque::new(),
            used: false,
            selected: Js::Undef,
            snapshots: HashMap::new(),
            removed: false,
        }
    }
}

static CHATS: LazyLock<Mutex<HashMap<String, Arc<Chat>>>> = LazyLock::new(Default::default);

fn key(ctx: &Js) -> String {
    ctx.prop("browserKey").js_string()
}

/// `browser.enqueue`: a place in the conversation's line, which the server
/// takes as the model makes the call: calls made together start in order.
pub(super) fn enqueue(ctx: &Js) -> f64 {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let ticket = f64::from(NEXT.fetch_add(1, Ordering::Relaxed));
    let chat = CHATS.lock().entry(key(ctx)).or_default().clone();
    chat.memory.lock().line.push_back(ticket);
    ticket
}

/// `browser.forget`: the conversation was deleted. A command still running
/// in it fails instead of answering.
pub(super) fn forget(ctx: &Js) -> Js {
    let chat = CHATS.lock().remove(&key(ctx));
    if let Some(chat) = chat {
        chat.memory.lock().removed = true;
    }
    Js::Undef
}

/// A command's place in line; it leaves the line when dropped.
struct Place {
    chat: Arc<Chat>,
    ticket: f64,
}

impl Place {
    fn of(ctx: &Js) -> Result<Self, ToolError> {
        let ticket = match ctx.prop("ticket") {
            Js::Num(ticket) => ticket,
            _ => enqueue(ctx),
        };
        let chat = CHATS.lock().get(&key(ctx)).cloned();
        let chat = chat.filter(|chat| chat.memory.lock().line.contains(&ticket));
        Ok(Place { chat: chat.ok_or_else(removed)?, ticket })
    }

    async fn first(&self) {
        loop {
            let moved = self.chat.moved.notified();
            let mut moved = pin!(moved);
            moved.as_mut().enable();
            if self.chat.memory.lock().line.front() == Some(&self.ticket) {
                return;
            }
            moved.await;
        }
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.chat.memory.lock().line.retain(|ticket| *ticket != self.ticket);
        self.chat.moved.notify_waiters();
    }
}

fn removed() -> ToolError {
    ToolError::new("Browser process was removed")
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/// `value` on one line, runs of white space as one space.
fn clean(value: &Js) -> String {
    let text = if value.is_nullish() { String::new() } else { value.js_string() };
    text.split(is_js_whitespace).filter(|word| !word.is_empty()).collect::<Vec<_>>().join(" ")
}

/// `text` within `cap`, ending in `hint` when cut.
fn bounded(text: &str, cap: usize, hint: &str) -> String {
    if utf16_len(text) <= cap {
        text.to_owned()
    } else {
        utf16_prefix(text, cap.saturating_sub(utf16_len(hint))) + hint
    }
}

fn quoted(text: String) -> String {
    Js::Str(text).to_json()
}

fn indent(depth: &Js) -> String {
    "  ".repeat(depth.to_number().clamp(0.0, 8.0) as usize)
}

/// The non-empty `parts`, one per line.
fn lines(parts: &[&str]) -> String {
    parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("\n")
}

fn element_line(element: &Js) -> String {
    let checked = match element.prop("checked") {
        Js::Undef => "",
        checked if checked.truthy() => " [checked]",
        _ => " [unchecked]",
    };
    let (id, role) = (element.prop("ref").js_string(), element.prop("role").js_string());
    format!("{id} {role} {}{checked}", quoted(clean(&element.prop("name"))))
}

fn snapshot(elements: &[Js], all: bool) -> String {
    let mut shown = String::new();
    let mut length = 0;
    for element in elements {
        let indent = if all { indent(&element.prop("depth")) } else { String::new() };
        let text =
            format!("{}{indent}{}", if length > 0 { "\n" } else { "" }, element_line(element));
        let hint =
            format!("\ntruncated - snapshot ref={} to expand", element.prop("ref").js_string());
        let size = utf16_len(&text);
        shown += &text;
        if length + size + utf16_len(&hint) > SNAPSHOT_CAP {
            return utf16_prefix(&shown, SNAPSHOT_CAP - utf16_len(&hint)) + &hint;
        }
        length += size;
    }
    if shown.is_empty() {
        "(no matching elements)".into()
    } else {
        shown
    }
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

fn frame_header(frame: &Js) -> String {
    let label = |key: &str, cap| quoted(utf16_prefix(&clean(&frame.prop(key)), cap));
    let name = if frame.prop("parent").truthy() {
        format!("name {}", label("name", 160))
    } else {
        "main".into()
    };
    format!(
        "[frame {} | {name} | origin {} | {} | document {}]",
        clean(&frame.prop("id")),
        label("origin", 256),
        frame.prop("status").js_string(),
        clean(&frame.prop("document"))
    )
}

/// The frame a result is about; empty when it names none.
fn frame_scope(result: &Js) -> String {
    if !in_frame(result) {
        return String::new();
    }
    let (frame, document) = (clean(&result.prop("frame")), clean(&result.prop("document")));
    format!("[frame {frame} | document {document}]")
}

fn in_frame(result: &Js) -> bool {
    result.prop("frame").truthy() && result.prop("document").truthy()
}

/// Why the browser itself left something out; empty when it did not.
fn frame_warning(result: &Js) -> String {
    let truncated = result.prop("truncated");
    if truncated.truthy() {
        format!("[truncated: {}]", utf16_prefix(&clean(&truncated), 256))
    } else {
        String::new()
    }
}

/// A snapshot with the elements of each frame inside its markers.
struct FrameTree<'a> {
    frames: &'a [Js],
    elements: &'a [Js],
    all: bool,
    warning: usize,
    output: Vec<String>,
    closing: Vec<String>,
    visited: Vec<Js>,
    size: usize,
    stopped: bool,
    hinted: bool,
}

impl FrameTree<'_> {
    fn add(&mut self, text: String) -> bool {
        let length = utf16_len(&text) + 1;
        let closing: usize = self.closing.iter().map(|end| utf16_len(end) + 1).sum();
        let reserved = closing + EXPAND_FRAMES.len() + self.warning + 2;
        if self.size + length + reserved > SNAPSHOT_CAP {
            self.stopped = true;
            return false;
        }
        self.output.push(text);
        self.size += length;
        true
    }

    fn visit(&mut self, frame: &Js) {
        let id = frame.prop("id");
        if self.stopped || self.visited.iter().any(|seen| seen.strict_eq(&id)) {
            return;
        }
        self.visited.push(id.clone());
        let margin = indent(&frame.prop("depth"));
        let end = format!("{margin}[/frame {}]", clean(&id));
        self.closing.push(end);
        if !self.add(format!("{margin}{}", frame_header(frame))) {
            self.closing.pop();
            return;
        }
        for element in self.elements.iter().filter(|e| e.prop("frame").strict_eq(&id)) {
            let inner = if self.all { indent(&element.prop("depth")) } else { String::new() };
            if !self.add(format!("{margin}{inner}{}", element_line(element))) {
                break;
            }
        }
        let main = !frame.prop("parent").truthy();
        if self.elements.is_empty() && main && is(&frame.prop("status"), "ready") {
            self.add("(no matching content in inspected frames)".into());
        }
        let frames = self.frames;
        for child in frames.iter().filter(|child| child.prop("parent").strict_eq(&id)) {
            self.visit(child);
        }
        if self.stopped && !self.hinted {
            self.hinted = true;
            self.output.push(EXPAND_FRAMES.into());
            self.size += EXPAND_FRAMES.len() + 1;
        }
        let end = self.closing.pop().unwrap_or_default();
        self.size += utf16_len(&end) + 1;
        self.output.push(end);
    }
}

fn frame_snapshot(result: &Js, all: bool) -> String {
    let (frames, elements) = (result.prop("frames"), result.prop("elements"));
    let frames = items(&frames);
    let warning = frame_warning(result);
    let mut tree = FrameTree {
        frames,
        elements: items(&elements),
        all,
        warning: utf16_len(&warning),
        output: Vec::new(),
        closing: Vec::new(),
        visited: Vec::new(),
        size: 0,
        stopped: false,
        hinted: false,
    };
    for frame in frames {
        let parent = frame.prop("parent");
        if !parent.truthy() || !frames.iter().any(|other| other.prop("id").strict_eq(&parent)) {
            tree.visit(frame);
        }
    }
    if !warning.is_empty() {
        tree.output.push(warning);
    }
    if tree.output.is_empty() {
        "(no matching content in inspected frames)".into()
    } else {
        tree.output.join("\n")
    }
}

/// `text` within `cap` with every frame it is cut inside closed again, and
/// how much of it that shows.
fn bounded_frames(text: &str, cap: usize) -> (String, usize) {
    static START: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*\[frame ([^\s|\]]+)(?:\s*\|[^\n]*)?\]\s*$").expect("valid")
    });
    static END: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\s*\[/frame ([^\s|\]]+)\]\s*$").expect("valid"));
    let total = utf16_len(text);
    if total <= cap {
        return (text.to_owned(), total);
    }
    let mut closing: Vec<String> = Vec::new();
    let mut output = String::new();
    let mut consumed = 0;
    for segment in text.split_inclusive('\n') {
        let line = segment.trim_end_matches(is_js_whitespace);
        let (start, end) = (START.captures(line), END.captures(line));
        let mut next = closing.clone();
        if let Some(start) = &start {
            next.push(format!("[/frame {}]", &start[1]));
        }
        if let Some(end) = &end {
            if next.last().is_some_and(|open| *open == format!("[/frame {}]", &end[1])) {
                next.pop();
            }
        }
        let reserve: usize = next.iter().map(|line| utf16_len(line) + 1).sum();
        let length = utf16_len(segment);
        // `consumed` is also the length of `output`.
        if consumed + length + reserve > cap {
            if start.is_none() && end.is_none() {
                let count = cap.saturating_sub(consumed + reserve + 1);
                output += &utf16_prefix(segment, count);
                consumed += count;
            }
            break;
        }
        output += segment;
        consumed += length;
        closing = next;
    }
    let mut shown = vec![output.trim_end_matches(is_js_whitespace).to_owned()];
    shown.extend(closing.into_iter().rev());
    (shown.join("\n"), consumed)
}

// ---------------------------------------------------------------------------
// What changed
// ---------------------------------------------------------------------------

/// Lines by element ref, in page order.
#[derive(Default)]
struct Elements {
    lines: Vec<(String, String)>,
    index: HashMap<String, usize>,
}

impl Elements {
    fn new(entries: impl Iterator<Item = (String, String)>) -> Self {
        let mut elements = Elements::default();
        for (id, line) in entries {
            match elements.index.get(&id) {
                Some(at) => elements.lines[*at].1 = line,
                None => {
                    elements.index.insert(id.clone(), elements.lines.len());
                    elements.lines.push((id, line));
                }
            }
        }
        elements
    }

    fn on_page(elements: &[Js]) -> Self {
        Self::new(elements.iter().map(|element| {
            let frame = element.prop("frame");
            let frame =
                if frame.truthy() { format!("[frame {}] ", clean(&frame)) } else { String::new() };
            (element.prop("ref").js_string(), frame + &element_line(element))
        }))
    }

    fn has(&self, id: &str, line: &str) -> bool {
        self.index.get(id).is_some_and(|at| self.lines[*at].1 == line)
    }
}

fn delta(previous: &Elements, current: &Elements) -> String {
    let gone = previous.lines.iter().filter(|(id, line)| !current.has(id, line));
    let new = current.lines.iter().filter(|(id, line)| !previous.has(id, line));
    let mut changes: Vec<String> = gone.map(|(_, line)| format!("- {line}")).collect();
    changes.extend(new.map(|(_, line)| format!("+ {line}")));
    if changes.len() > DELTA_LINES {
        changes.truncate(DELTA_LINES);
        changes[DELTA_LINES - 1] = DELTA_HINT.into();
    }
    bounded(&changes.join("\n"), SNAPSHOT_CAP - 1024, &format!("\n{DELTA_HINT}"))
}

/// The pages a snapshot was of: it is only comparable with one of the same.
fn page_scope(tab: &str, result: &Js) -> String {
    let frames = result.prop("frames");
    let frames =
        items(&frames).iter().map(|frame| Js::Arr(vec![frame.prop("id"), frame.prop("document")]));
    Js::Arr(vec![
        Js::str(tab),
        result.prop("document"),
        result.prop("frame"),
        Js::Arr(frames.collect()),
    ])
    .to_json()
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

fn status(result: &Js) -> String {
    let part = |key: &str, cap| utf16_prefix(&clean(&result.prop(key)), cap);
    format!("ok · {} · {}", part("title", 160), part("url", 800))
}

fn success(text: String) -> Js {
    Js::obj(vec![("resultType", Js::str("success")), ("textResultForLlm", Js::Str(text))])
}

/// An array the browser must have answered with.
fn list(result: &Js, key: &str, missing: &str) -> Result<Vec<Js>, ToolError> {
    match result.prop(key) {
        Js::Arr(items) => Ok(items),
        _ => Err(ToolError::new(format!("Browser returned no {missing}"))),
    }
}

fn check(command: &Js) -> Result<(), ToolError> {
    let raw: Value = serde_json::from_str(&command.to_json()).unwrap_or_default();
    let keys: Vec<String> = command.spread_entries().into_iter().map(|(key, _)| key).collect();
    match crate::shared_helpers::call("browserValidate", &json!([raw, keys])) {
        Ok(Value::String(error)) | Err(error) => Err(ToolError::new(error)),
        _ => Ok(()),
    }
}

pub(super) async fn browser(command: &Js, ctx: &Js, host: &impl Host) -> Js {
    run(command, ctx, host).await.unwrap_or_else(|err| {
        let message = Js::Str(bounded(&err.message, EVAL_CAP, "\ntruncated error"));
        Js::obj(vec![
            ("resultType", Js::str("failure")),
            ("textResultForLlm", message.clone()),
            ("error", message),
        ])
    })
}

async fn run(command: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let place = Place::of(ctx)?;
    let chat = &place.chat;
    check(command)?;
    host.call("browser.start", vec![]).await?;
    if is(&command.prop("action"), "request_human") {
        // Help must pause the browser now, even while another command runs.
        let args = vec![command.clone(), Js::Undef, Js::Bool(false)];
        let result = host.call("browser.execute", args).await?;
        let elements = list(&result, "elements", "refreshed page context")?;
        {
            let mut memory = chat.memory.lock();
            if memory.used && result.prop("tab").truthy() {
                memory.selected = result.prop("tab");
            }
            memory.snapshots.clear();
        }
        return Ok(success(lines(&[
            "Control returned to agent. Already observed information cannot be erased.",
            &handoff_note(&result),
            &status(&result),
            &snapshot(&elements, false),
        ])));
    }
    place.first().await;
    let selected = {
        let mut memory = chat.memory.lock();
        still_there(&memory)?;
        memory.used = true;
        memory.selected.clone()
    };
    let args = vec![command.clone(), selected, Js::Bool(true)];
    let result = host.call("browser.execute", args).await?;
    let (mut text, image) = {
        let mut memory = chat.memory.lock();
        still_there(&memory)?;
        if result.prop("tab").truthy() {
            memory.selected = result.prop("tab");
        }
        match command.prop("action") {
            action if is(&action, "screenshot") => (String::new(), Some(screenshot(&result)?)),
            action => (answer(command, &action, &result, &mut memory)?, None),
        }
    };
    let mut pictures = Js::Undef;
    if let Some(image) = image {
        let path = host.call("browser.saveScreenshot", vec![image.clone()]).await?.js_string();
        text = format!("{}\nsaved: ![screenshot](<{}>)", status(&result), path.replace('\\', "/"));
        if command.prop("view") == Js::Bool(true) {
            pictures = Js::Arr(vec![Js::obj(vec![
                ("type", Js::str("image")),
                ("data", image.prop("data")),
                ("mimeType", image.prop("mimeType")),
                ("description", Js::str("Browser screenshot")),
            ])]);
        }
    }
    let late = result.prop("lateBlock");
    let late = if late.truthy() {
        // The page chose the address in it.
        let why = bounded(&clean(&late), 1000, "…");
        format!("Before this command, the page tried to leave. {why}\n")
    } else {
        String::new()
    };
    let mut note = handoff_note(&result);
    if !note.is_empty() {
        note.push('\n');
    }
    let mut reply = success(note + &late + &text);
    reply.set("binaryResultsForLlm", pictures);
    Ok(reply)
}

fn still_there(memory: &Memory) -> Result<(), ToolError> {
    if memory.removed {
        return Err(removed());
    }
    Ok(())
}

fn handoff_note(result: &Js) -> String {
    match result.prop("handoffNote") {
        note if note.truthy() => format!("Handoff note: {}", note.js_string()),
        _ => String::new(),
    }
}

fn screenshot(result: &Js) -> ToolResult {
    let image = result.prop("image");
    let kind = image.prop("mimeType");
    if !image.prop("data").truthy() || !(is(&kind, "image/jpeg") || is(&kind, "image/png")) {
        return Err(ToolError::new("Browser returned no screenshot"));
    }
    Ok(image)
}

fn answer(
    command: &Js,
    action: &Js,
    result: &Js,
    memory: &mut Memory,
) -> Result<String, ToolError> {
    let Js::Str(action) = action else { return Err(ToolError::new("Unknown browser action")) };
    Ok(match action.as_str() {
        "tabs" => tabs(&list(result, "tabs", "tab list")?, &memory.selected),
        "frames" => frames(command, result, &list(result, "frames", "frame inventory")?),
        "read" => read(command, result)?,
        "eval" => eval(result)?,
        "wait" => lines(&[&status(result), &frame_scope(result), &frame_warning(result)]),
        _ => page(command, action, result, memory)?,
    })
}

fn tabs(tabs: &[Js], selected: &Js) -> String {
    let lines: Vec<String> = tabs
        .iter()
        .map(|tab| {
            let id = tab.prop("id");
            let mark = if id.strict_eq(selected) { " *" } else { "" };
            let (title, url) = (quoted(clean(&tab.prop("title"))), clean(&tab.prop("url")));
            let engine = tab.prop("engine").js_string();
            format!("{}{mark} {title} · {url} · {engine}", id.js_string())
        })
        .collect();
    let text = lines.join("\n");
    let text = if text.is_empty() { "(no URL tabs)" } else { &text };
    bounded(text, SNAPSHOT_CAP, "\ntruncated - select a tab")
}

fn offset(command: &Js) -> f64 {
    first_set(vec![command.prop("offset"), Js::Num(0.0)]).to_number()
}

fn number(value: f64) -> String {
    Js::Num(value).js_string()
}

fn frames(command: &Js, result: &Js, frames: &[Js]) -> String {
    let warning = frame_warning(result);
    let mut size = utf16_len(&warning);
    let mut output = Vec::new();
    for frame in frames {
        let text = indent(&frame.prop("depth")) + &frame_header(frame);
        if size + utf16_len(&text) + 160 > SNAPSHOT_CAP {
            break;
        }
        size += utf16_len(&text) + 1;
        output.push(text);
    }
    let shown = output.len();
    let cut = !warning.is_empty();
    if cut {
        output.push(warning);
    }
    if shown > 0 && (shown < frames.len() || cut) {
        let next = number(offset(command) + shown as f64);
        output.push(format!("[truncated: frames offset={next} to continue]"));
    }
    if output.is_empty() {
        "(no inspected frames)".into()
    } else {
        output.join("\n")
    }
}

fn read(command: &Js, result: &Js) -> Result<String, ToolError> {
    let Js::Str(text) = result.prop("text") else {
        return Err(ToolError::new("Browser returned no page text"));
    };
    let total = match result.prop("textTotal") {
        Js::Num(total)
            if total.fract() == 0.0
                && (0.0..=9_007_199_254_740_991.0).contains(&total)
                && utf16_len(&text) <= READ_CAP =>
        {
            total
        }
        _ => return Err(ToolError::new("Browser returned an invalid page text result")),
    };
    let from = offset(command);
    let target = |key: &str| match command.prop(key) {
        value if value.truthy() => format!(" {key}={}", value.js_string()),
        _ => String::new(),
    };
    if in_frame(result) {
        let scope = frame_scope(result);
        let close = format!("[/frame {}]", clean(&result.prop("frame")));
        let warning = frame_warning(result);
        let target = Some(target("ref")).filter(|t| !t.is_empty()).unwrap_or(target("frame"));
        let used = [&scope, &close, &warning, &target].map(|part| utf16_len(part));
        let cap = READ_CAP.saturating_sub(used.iter().sum::<usize>() + 160);
        let (page, consumed) = bounded_frames(&text, cap);
        let next = from + consumed as f64;
        let hint = if !warning.is_empty() {
            warning
        } else if next < total {
            format!("truncated - read{target} offset={} to continue", number(next))
        } else {
            String::new()
        };
        return Ok(lines(&[&scope, &page, &close, &hint]));
    }
    let cap = READ_CAP - 80;
    let mut shown = utf16_prefix(&text, cap);
    if from + (utf16_len(&shown) as f64) < total {
        let next = number(from + cap as f64);
        shown += &format!("\ntruncated - read{} offset={next} to continue", target("ref"));
    }
    Ok(shown)
}

fn eval(result: &Js) -> Result<String, ToolError> {
    let Js::Str(value) = result.prop("valueJson") else {
        return Err(ToolError::new("Browser returned no evaluation result"));
    };
    let Js::Bool(truncated) = result.prop("valueTruncated") else {
        return Err(ToolError::new("Browser returned an invalid evaluation result"));
    };
    let length = utf16_len(&value);
    if length > EVAL_CAP {
        return Err(ToolError::new("Browser returned an invalid evaluation result"));
    }
    if !in_frame(result) {
        return Ok(if truncated {
            utf16_prefix(&value, EVAL_CAP - EVAL_HINT.len()) + EVAL_HINT
        } else {
            value
        });
    }
    let header = frame_scope(result) + "\n";
    let warning = frame_warning(result);
    let suffix = if truncated || utf16_len(&header) + length + utf16_len(&warning) > EVAL_CAP {
        EVAL_HINT.to_owned()
    } else if warning.is_empty() {
        String::new()
    } else {
        format!("\n{warning}")
    };
    let room = EVAL_CAP.saturating_sub(utf16_len(&header) + utf16_len(&suffix));
    Ok(header + &utf16_prefix(&value, room) + &suffix)
}

/// A snapshot, or what any other action changed on the page.
fn page(command: &Js, action: &str, result: &Js, memory: &mut Memory) -> Result<String, ToolError> {
    let elements = list(result, "elements", "snapshot")?;
    let all = command.prop("all").truthy();
    let current = match result.prop("interactiveElements") {
        Js::Arr(interactive) => Elements::on_page(&interactive),
        _ => Elements::on_page(&elements),
    };
    let tab = Some(&memory.selected).filter(|tab| tab.truthy()).map(Js::js_string);
    let scope = tab.as_deref().map(|tab| page_scope(tab, result)).unwrap_or_default();
    let changes = if action == "snapshot" {
        String::new()
    } else {
        let known = tab.as_ref().and_then(|tab| memory.snapshots.get(tab));
        let known = known.filter(|(known, _)| *known == scope).map(|(_, elements)| elements);
        delta(known.unwrap_or(&Elements::default()), &current)
    };
    if let Some(tab) = tab {
        if result.prop("truncated").truthy() {
            memory.snapshots.remove(&tab);
        } else {
            memory.snapshots.insert(tab, (scope, current));
        }
    }
    if action == "snapshot" {
        return Ok(if result.prop("frames").truthy() {
            frame_snapshot(result, all)
        } else {
            snapshot(&elements, all)
        });
    }
    let header = lines(&[&status(result), &frame_scope(result)]);
    let warning = frame_warning(result);
    let room = SNAPSHOT_CAP.saturating_sub(utf16_len(&header) + utf16_len(&warning) + 2);
    let changes = bounded(&changes, room, "\n[truncated: output-limit; snapshot to inspect]");
    Ok(lines(&[&header, &changes, &warning]))
}

// ---------------------------------------------------------------------------
// The formats on their own
// ---------------------------------------------------------------------------

/// `browser.snapshot`: `args.result` as the model reads it.
pub(super) fn format_snapshot(args: &Js) -> Js {
    let (result, all) = (args.prop("result"), args.prop("all").truthy());
    Js::Str(if result.prop("frames").truthy() {
        frame_snapshot(&result, all)
    } else {
        snapshot(items(&result.prop("elements")), all)
    })
}

/// `browser.delta`: what changed between two lists of `[ref, line]`.
pub(super) fn format_delta(args: &Js) -> Js {
    let elements = |key: &str| {
        let entries = args.prop(key);
        Elements::new(items(&entries).iter().map(|entry| match items(entry) {
            [id, line] => (id.js_string(), line.js_string()),
            _ => Default::default(),
        }))
    };
    Js::Str(delta(&elements("previous"), &elements("current")))
}
