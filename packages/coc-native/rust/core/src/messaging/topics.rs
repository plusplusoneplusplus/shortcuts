//! Topic and remote-server lists behind the bridges' `list topics`,
//! `list remotes` and `select …` commands.
//!
//! Lists are returned as styled segments: each bridge has its own `strong`,
//! `code` and `escape`.

use std::cmp::Ordering;

use crate::connector::commands::{HelpSegment, HelpStyle};
use crate::connector::js::{is_js_whitespace, trim};

pub type Segment = HelpSegment;

const MINUTE_MS: f64 = 60_000.0;
const DAY_MS: f64 = 24.0 * 60.0 * MINUTE_MS;
/// How many chats a remote repo's list shows.
pub const REMOTE_TOPIC_LIMIT: usize = 10;
/// How many chats the local list shows.
pub const LOCAL_TOPIC_LIMIT: usize = 5;
const TITLE_MAX: usize = 40;
const CURRENT_MARKER: &str = "▶ ";
/// Not U+0020: a space-indented `n.` line renders as a Markdown list in Teams.
const INDENT: &str = "\u{2002}\u{2002}";
const LOCAL_HEADER: &str = "Topics · all repos · last24hours · top5";
const REPO_NOT_FOUND: &str = "Remote repo not found — run \"list remotes\".";
const LISTING_MISSING: &str = "No remote listing yet — run \"list remotes\" first.";

/// Segments under construction.
#[derive(Default)]
pub(super) struct Styled(Vec<Segment>);

impl Styled {
    fn push(&mut self, style: HelpStyle, text: impl Into<String>) {
        self.0.push(Segment { style, text: text.into(), escape_fallback: false });
    }
    pub(super) fn text(&mut self, text: impl Into<String>) {
        self.push(HelpStyle::Text, text);
    }
    pub(super) fn escape(&mut self, text: impl Into<String>) {
        self.push(HelpStyle::Escape, text);
    }
    pub(super) fn strong(&mut self, text: impl Into<String>) {
        self.push(HelpStyle::Strong, text);
    }
    pub(super) fn code(&mut self, text: impl Into<String>) {
        self.push(HelpStyle::Code, text);
    }
    pub(super) fn done(self) -> Vec<Segment> {
        self.0
    }
}

/// One chat of a list. Times are epoch milliseconds, absent when unknown.
#[derive(Clone, Debug, Default)]
pub struct Topic {
    pub id: String,
    pub status: Option<String>,
    pub title: Option<String>,
    pub custom_title: Option<String>,
    pub prompt_preview: Option<String>,
    /// Last conversation event, else the start time.
    pub activity: Option<f64>,
    pub created: Option<f64>,
    pub pinned: bool,
    pub workspace_id: String,
    /// The repo's display name (local lists only).
    pub repo: Option<String>,
    pub current: bool,
}

impl Topic {
    fn has_status(&self, status: &str) -> bool {
        self.status.as_deref() == Some(status)
    }
}

/// `now` / `Nm` / `Nh` / `Nd` since `at`; a future time is `now`.
pub fn relative_age(at: f64, now: f64) -> String {
    let minutes = ((now - at).max(0.0) / MINUTE_MS).floor();
    if minutes < 1.0 {
        return "now".into();
    }
    if minutes < 60.0 {
        return format!("{minutes}m");
    }
    let hours = (minutes / 60.0).floor();
    if hours < 24.0 {
        format!("{hours}h")
    } else {
        format!("{}d", (hours / 24.0).floor())
    }
}

/// One line of at most [`TITLE_MAX`] characters.
fn short_title(text: &str) -> String {
    let mut title = String::new();
    for word in trim(text).split(is_js_whitespace).filter(|word| !word.is_empty()) {
        if !title.is_empty() {
            title.push(' ');
        }
        title.push_str(word);
    }
    if title.chars().count() <= TITLE_MAX {
        return title;
    }
    let cut: String = title.chars().take(TITLE_MAX - 1).collect();
    format!("{}…", cut.trim_end_matches(is_js_whitespace))
}

fn status_emoji(status: Option<&str>) -> &'static str {
    match status {
        Some("running") => "⏳",
        Some("queued") => "🕒",
        Some("completed") => "✅",
        Some("failed") => "❌",
        Some("cancelled") => "⏹",
        _ => "❔",
    }
}

/// Numbered topic lines, each after a line break.
fn topic_lines(out: &mut Styled, topics: &[Topic], local: bool, verbose: bool, now: f64) {
    for (index, topic) in topics.iter().enumerate() {
        let title = topic.title.as_deref().or(topic.custom_title.as_deref());
        let title = short_title(title.or(topic.prompt_preview.as_deref()).unwrap_or_default());
        let marker = if topic.current { CURRENT_MARKER } else { INDENT };
        let emoji = status_emoji(topic.status.as_deref());
        out.text(format!("\n{marker}{}. {emoji} ", index + 1));
        out.escape(if title.is_empty() { "(untitled)".into() } else { title });
        if local && topic.has_status("queued") {
            out.text(" (queued)");
        }
        if let Some(repo) = topic.repo.as_deref().filter(|repo| !repo.is_empty()) {
            out.text(" · ");
            out.escape(repo);
        }
        if let Some(at) = topic.activity {
            out.text(format!(" · {}", relative_age(at, now)));
        }
        if verbose {
            out.text(" · ");
            // Qualified ids avoid collisions between per-workspace stores.
            out.code(if local {
                format!("{}/{}", topic.workspace_id, topic.id)
            } else {
                topic.id.clone()
            });
        }
    }
}

/// The local `list topics` reply; `prefix` is `/` where commands need one.
pub fn local_topic_list(topics: &[Topic], verbose: bool, prefix: &str, now: f64) -> Vec<Segment> {
    let mut out = Styled::default();
    if topics.is_empty() {
        out.text(format!("{LOCAL_HEADER}\nNo chat topics created in the last24hours."));
        return out.done();
    }
    out.strong(LOCAL_HEADER);
    topic_lines(&mut out, topics, true, verbose, now);
    out.text("\nReply ");
    out.code(format!("{prefix}select topic <n>"));
    if !verbose {
        out.text(" · ");
        out.code(format!("{prefix}list topics -v"));
        out.text(" for ids");
    }
    out.done()
}

/// The `list topics <reference>` reply: a remote repo's latest chats, read-only.
pub fn remote_topic_list(
    repo: &RemoteRepo,
    reference: &str,
    mut topics: Vec<Topic>,
    verbose: bool,
    now: f64,
) -> Vec<Segment> {
    let mut out = Styled::default();
    out.strong("Topics");
    out.text(" · ");
    out.escape(&repo.name);
    out.text(" @ ");
    out.escape(&repo.server);
    if topics.is_empty() {
        out.text("\nNo chat topics found.");
        return out.done();
    }
    topics.truncate(REMOTE_TOPIC_LIMIT);
    topics.sort_by(by_activity);
    topic_lines(&mut out, &topics, false, verbose, now);
    out.text("\nRead-only");
    if !verbose {
        out.text(" · ");
        out.code(format!("list topics {reference} -v"));
        out.text(" for ids");
    }
    out.done()
}

/// Most recent activity first; unknown times last.
fn by_activity(a: &Topic, b: &Topic) -> Ordering {
    let at = |topic: &Topic| topic.activity.unwrap_or(0.0);
    at(b).partial_cmp(&at(a)).unwrap_or(Ordering::Equal)
}

/// Pinned, then running, then queued, then the most recently active.
fn rank(a: &Topic, b: &Topic) -> Ordering {
    let units = |a: &str, b: &str| a.encode_utf16().cmp(b.encode_utf16());
    b.pinned
        .cmp(&a.pinned)
        .then_with(|| b.has_status("running").cmp(&a.has_status("running")))
        .then_with(|| b.has_status("queued").cmp(&a.has_status("queued")))
        .then_with(|| by_activity(a, b))
        .then_with(|| units(&a.workspace_id, &b.workspace_id))
        .then_with(|| units(&a.id, &b.id))
}

/// Indexes of the topics the local list shows, in order: created in the last
/// day, in one of `workspaces`. Feeding the winners back with the next store
/// page keeps the ranking over any number of pages.
pub fn pick_local_topics(topics: &[Topic], workspaces: &[String], now: f64) -> Vec<usize> {
    let mut picked: Vec<usize> = (0..topics.len())
        .filter(|&index| {
            let topic = &topics[index];
            topic.created.is_some_and(|at| at >= now - DAY_MS && at <= now)
                && workspaces.contains(&topic.workspace_id)
        })
        .collect();
    picked.sort_by(|&a, &b| rank(&topics[a], &topics[b]));
    picked.truncate(LOCAL_TOPIC_LIMIT);
    picked
}

/// A plain 1-based list position.
fn list_index(arg: &str) -> Option<f64> {
    let digits = arg.bytes().all(|byte| byte.is_ascii_digit());
    (digits && !arg.is_empty() && !arg.starts_with('0')).then(|| arg.parse().unwrap_or(f64::MAX))
}

/// What a `select topic` argument names.
#[derive(Clone, Debug, PartialEq)]
pub enum TopicTarget {
    /// A 1-based position in the last displayed list.
    Position(f64),
    /// `(workspace, chat)` candidates; only a single match selects.
    Chats(Vec<(String, String)>),
}

/// Read a `select topic` argument: a position, `<workspace>/<chat>`, or a
/// chat id looked up in every workspace.
pub fn topic_target(arg: &str, workspaces: &[String]) -> TopicTarget {
    if let Some(index) = list_index(arg) {
        return TopicTarget::Position(index);
    }
    let qualified = workspaces.iter().find_map(|id| {
        let chat = arg.strip_prefix(id.as_str())?.strip_prefix('/')?;
        Some(vec![(id.clone(), chat.to_owned())])
    });
    TopicTarget::Chats(
        qualified
            .unwrap_or_else(|| workspaces.iter().map(|id| (id.clone(), arg.to_owned())).collect()),
    )
}

/// The workspace `(id, name)` a `select repo` argument names: its position,
/// exact id, or name or id in any case.
pub fn find_workspace(workspaces: &[(String, Option<String>)], arg: &str) -> Option<usize> {
    if let Some(index) = list_index(arg).filter(|&index| index <= workspaces.len() as f64) {
        return Some(index as usize - 1);
    }
    if let Some(index) = workspaces.iter().position(|(id, _)| id == arg) {
        return Some(index);
    }
    let lower = arg.to_lowercase();
    workspaces.iter().position(|(id, name)| {
        name.as_deref().unwrap_or_default().to_lowercase() == lower || id.to_lowercase() == lower
    })
}

/// The `list repos` reply for `(name, location)` rows.
pub fn repo_list(repos: &[(String, String)]) -> Vec<Segment> {
    let mut out = Styled::default();
    if repos.is_empty() {
        out.text("No repos registered.");
        return out.done();
    }
    out.text(format!("Repos ({}):", repos.len()));
    for (index, (name, location)) in repos.iter().enumerate() {
        out.text(format!("\n{}. ", index + 1));
        out.strong(name);
        out.text(" — ");
        out.code(location);
    }
    out.done()
}

/// A configured remote server.
#[derive(Clone, Debug, Default)]
pub struct RemoteServer {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub online: bool,
}

/// A repo of a remote server, with the reference it is listed under.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RemoteRepo {
    /// `n.m`, or `name@server`.
    pub reference: String,
    pub server_id: String,
    pub server: String,
    pub workspace_id: String,
    pub name: String,
    /// Whether the entry was read from the server just now.
    pub online: bool,
}

/// The `list remotes` reply and the numbered repos it shows. Display names
/// only: never URLs, hosts or credentials.
pub fn remote_list(
    servers: &[RemoteServer],
    repos: &[RemoteRepo],
) -> (Vec<Segment>, Vec<RemoteRepo>) {
    let mut out = Styled::default();
    let mut listed = Vec::new();
    if servers.is_empty() {
        out.text("No remote servers configured.");
        return (out.done(), listed);
    }
    out.strong("Remote servers");
    for (index, server) in servers.iter().enumerate() {
        let number = index + 1;
        out.text(format!("\n{number}. "));
        out.escape(&server.name);
        let state = if server.online { "online" } else { "offline" };
        out.text(format!(" ({}) — {state}", server.kind));
        if !server.online {
            continue;
        }
        let own = repos.iter().filter(|repo| repo.online && repo.server_id == server.id);
        let before = listed.len();
        for (index, repo) in own.enumerate() {
            let reference = format!("{number}.{}", index + 1);
            out.text(format!("\n   {reference} "));
            out.escape(&repo.name);
            listed.push(RemoteRepo { reference, server: server.name.clone(), ..repo.clone() });
        }
        if listed.len() == before {
            out.text("\n   (no repos)");
        }
    }
    (out.done(), listed)
}

/// Whether a remote reference is an `n.m` number from `list remotes`.
pub fn is_numbered_reference(reference: &str) -> bool {
    let number = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    reference.split_once('.').is_some_and(|(server, repo)| number(server) && number(repo))
}

/// The repo a number from the last `list remotes` names, or the reply.
pub fn numbered_remote(
    reference: &str,
    listed: Option<&[RemoteRepo]>,
) -> Result<RemoteRepo, String> {
    let listed = listed.ok_or(LISTING_MISSING)?;
    let found = listed.iter().find(|repo| repo.reference == reference);
    Ok(found.ok_or(REPO_NOT_FOUND)?.clone())
}

/// The repo a `name@server` reference names, or the reply.
pub fn named_remote(
    reference: &str,
    servers: &[RemoteServer],
    repos: &[RemoteRepo],
) -> Result<RemoteRepo, String> {
    let (name, server) = reference.rsplit_once('@').ok_or(REPO_NOT_FOUND)?;
    let (name, server) = (name.to_lowercase(), server.to_lowercase());
    let server = servers.iter().find(|s| s.name.to_lowercase() == server).ok_or(REPO_NOT_FOUND)?;
    if !server.online {
        return Err(format!("{} is offline.", server.name));
    }
    let repo = repos
        .iter()
        .find(|repo| repo.server_id == server.id && repo.name.to_lowercase() == name)
        .ok_or(REPO_NOT_FOUND)?;
    Ok(RemoteRepo { reference: reference.into(), server: server.name.clone(), ..repo.clone() })
}
