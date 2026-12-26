//! `search_conversations`, `get_conversation` and `list_workspaces`: finding
//! past chats, reading one within a size budget, and the repos a chat can
//! start work in.
//!
//! Host operations (a store or server that lacks one says so in `ctx.can`):
//! - `chats.summaries(filter)`, `chats.recent(filter)`,
//!   `chats.search(query, filter)`, `chats.process(id)`, `chats.turns(id)`;
//! - `chats.summarize(transcript, query, meta)`: an AI summary, or nothing;
//! - `workspaces.name(id)`, `directory.entry(id)`, `directory.list()`,
//!   `workspaces.git(targets)`: one git summary per target, in order;
//! - `directory.chatSummaries(server, workspace, filter)`,
//!   `directory.chatTurns(server, workspace, chat)`, `threads.remote(chat)`:
//!   chats on other servers;
//! - `dashboard.searchChats(workspace, request)`,
//!   `dashboard.workspaces(workspace)`: what the dashboard can see; nothing
//!   when no dashboard is connected.

use super::{can, error_result, first_set, is, items, or, trimmed, Host, ToolError, ToolResult};
use crate::devtunnel::js::{is_integer, utf16_len, utf16_prefix};
use crate::language_servers::uri_mapping::{decode_uri_component, encode_uri_component};
use crate::ralph::json::Js;
use crate::schedules::js_trim;

const MAX_RESULTS: f64 = 100.0;
const DEFAULT_LIMIT: f64 = 10.0;
const MAX_SUMMARIZED_CHATS: usize = 5;
const PREVIEW_LENGTH: usize = 500;
const MAX_TRANSCRIPT_LENGTH: usize = 100_000;
const TITLE_PAGE_SIZE: f64 = 200.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const DASHBOARD_UNAVAILABLE: &str = "Dashboard title lookup is unavailable.";
pub(super) const REMOTE_KEY_PREFIX: &str = "remote:";

fn coded_error(message: &str, code: &str) -> Js {
    Js::obj(vec![("error", Js::str(message)), ("code", Js::str(code))])
}

fn count(value: usize) -> Js {
    Js::Num(value as f64)
}

/// `text`, cut to `max` UTF-16 units plus an ellipsis.
fn clipped(text: &str, max: usize) -> String {
    if utf16_len(text) <= max {
        text.to_owned()
    } else {
        utf16_prefix(text, max) + "…"
    }
}

/// `{ serverId, workspaceId }` of a `remote:<server>:<workspace>` key.
pub(super) fn parse_remote_key(key: &str) -> Option<(String, String)> {
    let (server, workspace) = key.strip_prefix(REMOTE_KEY_PREFIX)?.split_once(':')?;
    let part = |text| decode_uri_component(text).filter(|text| !text.is_empty());
    Some((part(server)?, part(workspace)?))
}

// ---------------------------------------------------------------------------
// search_conversations
// ---------------------------------------------------------------------------

/// Four modes: this chat's own earlier messages (`in_this_chat`), a
/// displayed-title lookup (`title`), the recent chats (no `query`) and a
/// full-text search of the other chats. `ctx`: `workspaceId`, `currentProcessId`.
pub(super) async fn search(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let source = args.prop("source");
    if is(&source, "dashboard") {
        return Ok(search_dashboard(args, ctx, host).await);
    }
    if source != Js::Undef && !is(&source, "registered") {
        return Ok(coded_error("Invalid source: must be registered or dashboard.", "invalid"));
    }
    if args.prop("target") != Js::Undef {
        return Ok(coded_error("A dashboard target requires source dashboard.", "invalid"));
    }

    let number = |key: &str, default: f64| match args.prop(key) {
        value if value.is_nullish() => default,
        value => value.to_number(),
    };
    let search = Search {
        workspace: first_set(vec![args.prop("workspaceId"), ctx.prop("workspaceId")]),
        since: date_arg(args, "since")?,
        until: date_arg(args, "until")?,
        limit: number("limit", DEFAULT_LIMIT).clamp(1.0, MAX_RESULTS),
        offset: number("offset", 0.0).max(0.0),
        current: ctx.prop("currentProcessId"),
        archived: is_true(&args.prop("include_archived")),
    };
    let query = args.prop("query");
    let query = match &query {
        Js::Str(text) if !js_trim(text).is_empty() => text.as_str(),
        _ => "",
    };

    if is_true(&args.prop("in_this_chat")) {
        if query.is_empty() || args.prop("title") != Js::Undef {
            return Ok(coded_error(
                "Searching this chat requires a nonempty query, without title.",
                "invalid",
            ));
        }
        return search.in_this_chat(query, ctx, host).await;
    }
    if args.prop("title") != Js::Undef {
        let title = args.prop("title");
        let title = trimmed(&title);
        return match &search.workspace {
            Js::Str(id) if !title.is_empty() && query.is_empty() && !id.is_empty() => {
                search.by_title(id, title, ctx, host).await
            }
            _ => Ok(coded_error(
                "Title lookup requires a nonempty title and workspaceId, without query.",
                "invalid",
            )),
        };
    }
    if query.is_empty() {
        return search.recent(ctx, host).await;
    }
    search.by_keyword(query, args.prop("summarize").truthy(), ctx, host).await
}

fn is_true(value: &Js) -> bool {
    matches!(value, Js::Bool(true))
}

/// An optional ISO date-time argument, as an ISO string in UTC.
fn date_arg(args: &Js, name: &str) -> ToolResult {
    let value = args.prop(name);
    let text = trimmed(&value);
    if text.is_empty() {
        return Ok(Js::Undef);
    }
    // JavaScript also reads a space between date and time.
    let ms = crate::repo_groups::values::date_parse(&text.replacen(' ', "T", 1));
    super::iso(ms).map(Js::Str).map_err(|_| {
        ToolError::new(format!(
            "Invalid {name} datetime: {}. Expected an ISO 8601 datetime.",
            value.js_string()
        ))
    })
}

struct Search {
    workspace: Js,
    since: Js,
    until: Js,
    limit: f64,
    offset: f64,
    /// The searching chat itself, left out of the results.
    current: Js,
    archived: bool,
}

impl Search {
    fn filter(&self, limit: f64, offset: f64, more: Vec<(&str, Js)>) -> Js {
        Js::obj(vec![
            ("workspaceId", self.workspace.clone()),
            ("since", self.since.clone()),
            ("until", self.until.clone()),
            ("limit", Js::Num(limit)),
            ("offset", Js::Num(offset)),
        ])
        .spread(more)
    }

    /// The summaries filter that hides archived chats.
    fn unarchived(&self) -> Js {
        if self.archived {
            Js::Undef
        } else {
            Js::Bool(false)
        }
    }

    fn include_archived(&self) -> Js {
        if self.archived {
            Js::Bool(true)
        } else {
            Js::Undef
        }
    }

    fn is_current(&self, id: &Js) -> bool {
        self.current.truthy() && self.current == *id
    }

    async fn by_keyword(
        &self,
        query: &str,
        summarize: bool,
        ctx: &Js,
        host: &impl Host,
    ) -> ToolResult {
        if !can(ctx, "search") {
            return Ok(Js::obj(vec![
                ("mode", Js::str("search")),
                ("results", Js::Arr(vec![])),
                ("total", Js::Num(0.0)),
                ("query", Js::str(query)),
                ("note", Js::str("Conversation search is not available (requires SQLite backend)")),
            ]));
        }
        let filter = self.filter(
            self.limit,
            self.offset,
            vec![("includeArchived", self.include_archived())],
        );
        let found = host.call("chats.search", vec![Js::str(query), filter]).await?;
        let results = found.prop("results");
        let hits = items(&results).iter().filter(|hit| !self.is_current(&hit.prop("processId")));
        if summarize {
            return summaries(hits, query, ctx, host).await;
        }
        let rows = hits.map(|hit| {
            Js::obj(vec![
                ("processId", hit.prop("processId")),
                ("title", or(hit.prop("processTitle"), hit.prop("promptPreview"))),
                ("snippet", Js::Str(strip_marks(&hit.prop("snippet").js_string()))),
                ("status", hit.prop("processStatus")),
                ("startTime", hit.prop("startTime")),
            ])
        });
        Ok(Js::obj(vec![
            ("mode", Js::str("search")),
            ("results", Js::Arr(rows.collect())),
            ("total", found.prop("total")),
            ("query", Js::str(query)),
            ("limit", Js::Num(self.limit)),
            ("offset", Js::Num(self.offset)),
        ]))
    }

    /// This chat's messages from before the one being answered. They stay in
    /// the store when the provider compacts them out of the model's context.
    async fn in_this_chat(&self, query: &str, ctx: &Js, host: &impl Host) -> ToolResult {
        if !can(ctx, "search") || !self.current.truthy() {
            return Ok(coded_error("Searching this chat is not available here.", "unavailable"));
        }
        let filter = self.filter(
            self.limit,
            self.offset,
            vec![("workspaceId", Js::Undef), ("earlierIn", self.current.clone())],
        );
        let found = host.call("chats.search", vec![Js::str(query), filter]).await?;
        let hits = found.prop("results");
        let rows = items(&hits).iter().map(|hit| {
            Js::obj(vec![
                ("turnIndex", hit.prop("turnIndex")),
                ("role", hit.prop("role")),
                ("timestamp", hit.prop("timestamp")),
                ("snippet", Js::Str(strip_marks(&hit.prop("snippet").js_string()))),
            ])
        });
        let total = found.prop("total");
        let message = if total.truthy() {
            "Read around a hit with get_conversation: this processId, fromTurn and toTurn."
        } else {
            "No earlier message has all these words. Try fewer words, or synonyms joined by OR."
        };
        Ok(Js::obj(vec![
            ("mode", Js::str("this_chat")),
            ("processId", self.current.clone()),
            ("results", Js::Arr(rows.collect())),
            ("total", total),
            ("query", Js::str(query)),
            ("limit", Js::Num(self.limit)),
            ("offset", Js::Num(self.offset)),
            ("message", Js::str(message)),
        ]))
    }

    async fn recent(&self, ctx: &Js, host: &impl Host) -> ToolResult {
        let one_more = self.limit + 1.0;
        let archived = ("archived", self.unarchived());
        let limit = self.limit as usize;
        let (rows, total, has_more) = if can(ctx, "recent") {
            let filter = self.filter(
                one_more,
                self.offset,
                vec![
                    ("excludeProcessId", self.current.clone()),
                    ("includeArchived", self.include_archived()),
                ],
            );
            let found = host.call("chats.recent", vec![filter]).await?;
            let rows: Vec<Js> = items(&found).iter().take(limit).cloned().collect();
            let shown = self.offset + rows.len() as f64;
            if can(ctx, "summaries") {
                let filter = self.filter(1.0, 0.0, vec![archived, ("offset", Js::Undef)]);
                let all = host.call("chats.summaries", vec![filter]).await?;
                let all = all.prop("total").to_number();
                let total = if self.current.truthy() { (all - 1.0).max(0.0) } else { all };
                (rows, total, shown < total)
            } else {
                (rows, shown, items(&found).len() > limit)
            }
        } else if can(ctx, "summaries") {
            let filter = self.filter(one_more, self.offset, vec![archived]);
            let found = host.call("chats.summaries", vec![filter]).await?;
            let entries = found.prop("entries");
            let rows: Vec<Js> = items(&entries)
                .iter()
                .filter(|entry| !self.is_current(&entry.prop("id")))
                .take(limit)
                .cloned()
                .collect();
            let total = found.prop("total").to_number();
            let has_more = self.offset + (rows.len() as f64) < total;
            (rows, total, has_more)
        } else {
            return Ok(self.recent_page(
                &[],
                0.0,
                false,
                "Recent session listing is not available (requires SQLite backend)".into(),
            ));
        };
        let message = format!("Showing {} recent session metadata row(s).", rows.len());
        Ok(self.recent_page(&rows, total, has_more, message))
    }

    fn recent_page(&self, rows: &[Js], total: f64, has_more: bool, message: String) -> Js {
        Js::obj(vec![
            ("mode", Js::str("recent")),
            ("results", Js::Arr(rows.iter().map(recent_row).collect())),
            ("count", count(rows.len())),
            ("total", Js::Num(total)),
            ("hasMore", Js::Bool(has_more)),
            ("limit", Js::Num(self.limit)),
            ("offset", Js::Num(self.offset)),
            ("message", Js::Str(message)),
        ])
    }

    /// Match titles before paginating, so older titles and duplicate names
    /// stay discoverable. Remote failures never carry transport details,
    /// which may contain endpoints, nor partial matches.
    async fn by_title(&self, key: &str, title: &str, ctx: &Js, host: &impl Host) -> ToolResult {
        let remote_unavailable =
            || coded_error("Remote title lookup is unavailable.", "unavailable");
        let remote = parse_remote_key(key);
        if key.starts_with(REMOTE_KEY_PREFIX) && !(remote.is_some() && can(ctx, "remoteSummaries"))
        {
            return Ok(remote_unavailable());
        }
        if remote.is_none() && !can(ctx, "summaries") {
            return Ok(coded_error(
                "Title lookup is unavailable (requires process summaries).",
                "unavailable",
            ));
        }
        let (label, server, mut identity) = if remote.is_some() {
            let entry = host.call("directory.entry", vec![Js::str(key)]).await?;
            if !entry.prop("online").truthy() {
                return Ok(coded_error("Remote workspace is unavailable.", "unavailable"));
            }
            (entry.prop("name"), entry.prop("server"), entry.prop("serverIdentity"))
        } else {
            let name = host.call("workspaces.name", vec![Js::str(key)]).await?;
            (first_set(vec![name, Js::str(key)]), Js::str("local"), Js::Undef)
        };

        let owner = Js::str(remote.as_ref().map_or(key, |(_, workspace)| workspace));
        let needle = title.to_lowercase();
        let mut target = Js::Undef;
        let mut rows = Vec::new();
        let mut total = 0.0;
        let mut scanned = 0.0;
        loop {
            let page = match &remote {
                Some((server, workspace)) => {
                    let more = vec![
                        ("workspaceId", Js::Undef),
                        ("serverIdentity", identity.clone()),
                        ("target", target.clone()),
                    ];
                    let filter = self.filter(TITLE_PAGE_SIZE, scanned, more);
                    let args = vec![Js::str(server.as_str()), Js::str(workspace.as_str()), filter];
                    match host.call("directory.chatSummaries", args).await {
                        Ok(page) => page,
                        Err(_) => return Ok(remote_unavailable()),
                    }
                }
                None => {
                    let more = vec![("type", Js::str("chat")), ("archived", self.unarchived())];
                    let filter = self.filter(TITLE_PAGE_SIZE, scanned, more);
                    host.call("chats.summaries", vec![filter]).await?
                }
            };
            if remote.is_some() && page.prop("target").truthy() {
                target = page.prop("target");
                identity = target.prop("serverIdentity");
            }
            let entries = page.prop("entries");
            for entry in items(&entries) {
                let shown = or(
                    entry.prop("customTitle"),
                    or(entry.prop("title"), entry.prop("promptPreview")),
                );
                let shown = or(shown, Js::str(""));
                if entry.prop("workspaceId") != owner
                    || (remote.is_none() && entry.prop("id") == self.current)
                    || (entry.prop("archived").truthy() && !self.archived)
                    || !is(&entry.prop("type"), "chat")
                    || !shown.js_string().to_lowercase().contains(&needle)
                {
                    continue;
                }
                if total >= self.offset && (rows.len() as f64) < self.limit {
                    rows.push(
                        recent_row(entry)
                            .spread(vec![("workspaceId", Js::str(key)), ("title", shown)]),
                    );
                }
                total += 1.0;
            }
            let read = items(&entries).len() as f64;
            if read == 0.0 || scanned + read >= page.prop("total").to_number() {
                break;
            }
            scanned += TITLE_PAGE_SIZE;
        }

        for row in &mut rows {
            row.set("server", server.clone());
            row.set("workspaceLabel", label.clone());
            if let Some((server, workspace)) = &remote {
                row.set("serverId", Js::str(server.as_str()));
                row.set("conversationWorkspaceId", Js::str(workspace.as_str()));
                if identity.truthy() {
                    row.set("serverIdentity", identity.clone());
                }
            }
        }
        let has_more = self.offset + (rows.len() as f64) < total;
        Ok(Js::obj(vec![
            ("mode", Js::str("title")),
            ("results", Js::Arr(rows)),
            ("total", Js::Num(total)),
            ("limit", Js::Num(self.limit)),
            ("offset", Js::Num(self.offset)),
            ("hasMore", Js::Bool(has_more)),
            ("ambiguous", Js::Bool(total > 1.0)),
            ("message", Js::Str(title_message(total))),
        ]))
    }
}

fn title_message(total: f64) -> String {
    if total > 1.0 {
        "Multiple chats match. Ask the user which chat to attach.".into()
    } else {
        format!("Found {total} matching chat(s).")
    }
}

fn recent_row(entry: &Js) -> Js {
    let field = |key: &str| (entry.prop(key), key.to_owned());
    let preview = entry.prop("promptPreview");
    let started = entry.prop("startTime");
    let mut row = Js::obj(vec![
        ("processId", entry.prop("id")),
        ("workspaceId", entry.prop("workspaceId")),
        ("title", or(entry.prop("title"), preview.clone())),
    ]);
    for (value, key) in ["status", "type", "startTime", "endTime", "lastEventAt"].map(field) {
        row.set(&key, value);
    }
    row.set(
        "activityAt",
        first_set(vec![entry.prop("activityAt"), entry.prop("lastEventAt"), started]),
    );
    row.set("preview", Js::Str(clipped(&preview.js_string(), PREVIEW_LENGTH)));
    if entry.prop("archived").truthy() {
        row.set("archived", Js::Bool(true));
    }
    row
}

/// Search snippets mark hits for the web UI; the model needs no markup.
pub(super) fn strip_marks(text: &str) -> String {
    text.replace("<mark>", "").replace("</mark>", "")
}

/// A dashboard-visible workspace's chats by title, on any server.
async fn search_dashboard(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    let text = |value: &Js| match value {
        Js::Str(s) => !js_trim(s).is_empty() && utf16_len(s) <= 512,
        _ => false,
    };
    let whole = |key: &str, min: f64, max: f64| match args.prop(key) {
        Js::Undef => true,
        Js::Num(n) => is_integer(n) && (min..=max).contains(&n),
        _ => false,
    };
    let target = args.prop("target");
    let exact_target = match &target {
        Js::Obj(fields) => {
            fields.iter().all(|(key, _)| key == "serverIdentity" || key == "workspaceId")
        }
        _ => false,
    };
    let title = args.prop("title");
    let others =
        ["workspaceId", "query", "since", "until", "summarize", "include_archived", "in_this_chat"];
    if !exact_target
        || !text(&target.prop("serverIdentity"))
        || !text(&target.prop("workspaceId"))
        || !text(&title)
        || others.iter().any(|key| args.prop(key) != Js::Undef)
        || !whole("limit", 1.0, MAX_RESULTS)
        || !whole("offset", 0.0, MAX_SAFE_INTEGER)
    {
        return coded_error(
            "Dashboard title lookup requires title and an exact serverIdentity/workspaceId target, with optional limit (1–100) and offset only.",
            "invalid",
        );
    }
    let workspace = ctx.prop("workspaceId");
    if !workspace.truthy() {
        return coded_error(
            "Dashboard title lookup requires an invoking workspace.",
            "unavailable",
        );
    }
    let limit = first_set(vec![args.prop("limit"), Js::Num(DEFAULT_LIMIT)]);
    let offset = first_set(vec![args.prop("offset"), Js::Num(0.0)]);
    let request = Js::obj(vec![
        (
            "target",
            Js::obj(vec![
                ("serverIdentity", target.prop("serverIdentity")),
                ("workspaceId", target.prop("workspaceId")),
            ]),
        ),
        ("title", Js::str(trimmed(&title))),
        ("limit", limit.clone()),
        ("offset", offset.clone()),
    ]);
    let found = match host.call("dashboard.searchChats", vec![workspace, request]).await {
        Ok(found) if !found.is_nullish() => found,
        _ => return coded_error(DASHBOARD_UNAVAILABLE, "unavailable"),
    };
    let target = found.prop("target");
    let chats = found.prop("conversations");
    let rows = items(&chats).iter().map(|chat| {
        Js::obj(vec![
            ("processId", chat.prop("processId")),
            ("title", chat.prop("title")),
            ("serverIdentity", target.prop("serverIdentity")),
            ("workspaceId", target.prop("workspaceId")),
            ("serverLabel", found.prop("serverLabel")),
            ("workspaceLabel", found.prop("workspaceLabel")),
            ("verification", found.prop("verification")),
        ])
    });
    let total = found.prop("total").to_number();
    let has_more = offset.to_number() + (items(&chats).len() as f64) < total;
    Js::obj(vec![
        ("source", Js::str("dashboard")),
        ("mode", Js::str("title")),
        ("target", target.clone()),
        ("serverLabel", found.prop("serverLabel")),
        ("workspaceLabel", found.prop("workspaceLabel")),
        ("serverKind", found.prop("serverKind")),
        ("verification", found.prop("verification")),
        ("results", Js::Arr(rows.collect())),
        ("total", Js::Num(total)),
        ("limit", limit),
        ("offset", offset),
        ("hasMore", Js::Bool(has_more)),
        ("ambiguous", Js::Bool(total > 1.0)),
        ("message", Js::Str(title_message(total))),
    ])
}

/// One summary per found chat: the AI's, else the start of its transcript.
async fn summaries(
    hits: impl Iterator<Item = &Js>,
    query: &str,
    ctx: &Js,
    host: &impl Host,
) -> ToolResult {
    let mut chats: Vec<&Js> = Vec::new();
    for hit in hits {
        if chats.len() == MAX_SUMMARIZED_CHATS {
            break;
        }
        if chats.iter().all(|chat| chat.prop("processId") != hit.prop("processId")) {
            chats.push(hit);
        }
    }
    let mut results = Vec::new();
    for chat in &chats {
        let id = chat.prop("processId");
        let preview = chat.prop("promptPreview");
        let title = or(chat.prop("processTitle"), preview.clone());
        let (started, status) = (chat.prop("startTime"), chat.prop("processStatus"));
        let turns = turns_of(&id, ctx, host).await?;
        let summary = if items(&turns).is_empty() {
            or(preview, Js::str("(no content)"))
        } else {
            let transcript = plain_transcript(items(&turns));
            let mut summary = Js::Undef;
            if can(ctx, "summarize") {
                let meta = Js::obj(vec![
                    ("processId", id.clone()),
                    ("title", title.clone()),
                    ("startTime", started.clone()),
                    ("status", status.clone()),
                ]);
                let excerpt = excerpt(&transcript, query, MAX_TRANSCRIPT_LENGTH);
                let args = vec![Js::Str(excerpt), Js::str(query), meta];
                summary = host.call("chats.summarize", args).await.unwrap_or(Js::Undef);
            }
            or(summary, Js::Str(clipped(&transcript, PREVIEW_LENGTH)))
        };
        results.push(Js::obj(vec![
            ("processId", id),
            ("title", title),
            ("status", status),
            ("startTime", started),
            ("summary", summary),
        ]));
    }
    Ok(Js::obj(vec![
        ("mode", Js::str("summarized")),
        ("results", Js::Arr(results)),
        ("query", Js::str(query)),
        ("sessionsSearched", count(chats.len())),
    ]))
}

async fn turns_of(id: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    if can(ctx, "turns") {
        host.call("chats.turns", vec![id.clone()]).await
    } else if can(ctx, "process") {
        Ok(host.call("chats.process", vec![id.clone()]).await?.prop("conversationTurns"))
    } else {
        Ok(Js::Undef)
    }
}

fn plain_transcript(turns: &[Js]) -> String {
    let lines = turns.iter().map(|turn| {
        let role = if is(&turn.prop("role"), "user") { "User" } else { "Assistant" };
        format!("[{role}]: {}", turn.prop("content").js_string())
    });
    lines.collect::<Vec<_>>().join("\n\n")
}

/// Where `query` first appears in `text` (UTF-16, both lower-cased): the
/// whole phrase, else the first of its words.
fn first_match(text: &str, query: &str) -> Option<usize> {
    let text: Vec<u16> = text.to_lowercase().encode_utf16().collect();
    let find = |needle: &str| {
        let needle: Vec<u16> = needle.encode_utf16().collect();
        text.windows(needle.len().max(1)).position(|window| window == needle)
    };
    let query = query.to_lowercase();
    let query = js_trim(&query);
    find(query)
        .or_else(|| query.split(is_space).filter(|word| !word.is_empty()).filter_map(find).min())
}

fn is_space(c: char) -> bool {
    js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}

/// At most `max` units of `transcript`, a quarter of them before the first
/// match of `query`.
pub(super) fn excerpt(transcript: &str, query: &str, max: usize) -> String {
    const CUT: &str = "…[truncated]";
    let units: Vec<u16> = transcript.encode_utf16().collect();
    if units.len() <= max {
        return transcript.to_owned();
    }
    let start = first_match(transcript, query).map_or(0, |at| at.saturating_sub(max / 4));
    let start = start.min(units.len());
    let end = units.len().min(start + max);
    let mut text = String::from_utf16_lossy(&units[start..end]);
    if start > 0 {
        text = format!("{CUT}\n{text}");
    }
    if end < units.len() {
        text = format!("{text}\n{CUT}");
    }
    text
}

// ---------------------------------------------------------------------------
// get_conversation
// ---------------------------------------------------------------------------

const DEFAULT_MAX_CHARS: f64 = 15_000.0;
const HARD_MAX_CHARS: f64 = 60_000.0;
const PROSE_HEAD: usize = 300;
const PROSE_TAIL: usize = 100;
const TOOL_RESULT_HEAD: usize = 200;
const TOOL_ARG_MAX: usize = 80;
const KEEP_FIRST_TURNS: usize = 2;
const SEPARATOR: &str = "\n\n";

/// Calls that changed something or decided something. The rest is reading
/// the model can redo, so it goes first.
const IMPORTANT_TOOLS: &[&str] = &[
    "edit",
    "write",
    "notebookedit",
    "bash",
    "taskcreate",
    "taskupdate",
    "ask_user",
    "add_diff_comment",
    "resolve_comment",
];

pub(super) async fn get(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("processId");
    let nothing = |note: &str| {
        Ok(Js::obj(vec![
            ("processId", id.clone()),
            ("totalTurns", Js::Num(0.0)),
            ("returnedTurns", Js::Num(0.0)),
            ("truncated", Js::Bool(false)),
            ("compactionLevel", Js::Num(0.0)),
            ("transcript", Js::str("")),
            ("note", Js::str(note)),
        ]))
    };

    let mut process = None;
    let mut remote_key = args.prop("workspaceId");
    // A thread of this project on another server is found by its chat id
    // alone, unless a local chat has that id.
    if remote_key == Js::Undef && can(ctx, "remoteThread") {
        let local = process_of(&id, ctx, host).await?;
        if !local.truthy() {
            let link = host.call("threads.remote", vec![id.clone()]).await?;
            if link.truthy() {
                let part = |key: &str| encode_uri_component(&link.prop(key).js_string());
                let key =
                    format!("{REMOTE_KEY_PREFIX}{}:{}", part("serverId"), part("workspaceId"));
                remote_key = Js::Str(key);
            }
        }
        process = Some(local);
    }

    let mut note = Js::Undef;
    let (head, turns) = match &remote_key {
        Js::Str(key) if key.starts_with(REMOTE_KEY_PREFIX) => {
            let Some((server, workspace)) =
                parse_remote_key(key).filter(|_| can(ctx, "remoteTurns"))
            else {
                return nothing("Remote conversation reads are unavailable.");
            };
            let place = vec![Js::Str(server), Js::Str(workspace), id.clone()];
            let read = match host.call("directory.chatTurns", place).await {
                Ok(read) if read.truthy() => read,
                Ok(_) => return nothing("Conversation not found on the remote host."),
                // Transport details may contain endpoints; do not expose them.
                Err(_) => {
                    return nothing(
                        "Remote conversation is unavailable (host offline or unreachable).",
                    );
                }
            };
            let turns = read.prop("turns");
            let (got, all) = (items(&turns).len(), read.prop("totalTurns").to_number());
            if all > got as f64 {
                note = Js::Str(format!(
                    "Only the latest {got} of {all} turns were read from the remote host."
                ));
            }
            (read, turns)
        }
        _ => {
            let process = match process {
                Some(process) => process,
                None => process_of(&id, ctx, host).await?,
            };
            let turns = if can(ctx, "turns") {
                host.call("chats.turns", vec![id.clone()]).await?
            } else {
                process.prop("conversationTurns")
            };
            // The store answers an unknown id with no turns; a real empty chat
            // has a process record. Without an id, the answer stays as it was.
            let no_turns = matches!(&turns, Js::Arr(list) if list.is_empty());
            if no_turns && can(ctx, "process") && !id.is_nullish() && !process.truthy() {
                return nothing(match &remote_key {
                    Js::Str(_) => {
                        "No conversation with this id on this server, and workspaceId is not a \
                         remote key. For a chat on another server pass the remote workspaceId \
                         from search_conversations."
                    }
                    _ => {
                        "No conversation with this id on this server. For a chat on another \
                         server pass the remote workspaceId from search_conversations."
                    }
                });
            }
            let title = first_set(vec![process.prop("title"), process.prop("promptPreview")]);
            (process.spread(vec![("title", title)]), turns)
        }
    };
    let Js::Arr(turns) = turns else {
        return nothing("Conversation not found or store does not support transcript retrieval.");
    };

    let max_chars = match args.prop("maxChars") {
        value if value.is_nullish() => DEFAULT_MAX_CHARS,
        value => value.to_number().clamp(1_000.0, HARD_MAX_CHARS),
    };
    let tool_calls = first_set(vec![args.prop("includeToolCalls"), Js::Bool(true)]).truthy();
    // `fromTurn` and `toTurn` are inclusive turn indices.
    let bound = |key: &str| match args.prop(key) {
        Js::Num(n) => Some(n),
        _ => None,
    };
    let (from, to) = (bound("fromTurn"), bound("toTurn"));
    let windowed: Vec<&Js> = turns
        .iter()
        .filter(|turn| {
            let at = turn.prop("turnIndex").to_number();
            (from.is_none() && to.is_none())
                || (at >= from.unwrap_or(0.0) && at <= to.unwrap_or(f64::INFINITY))
        })
        .collect();
    let whole = windowed.len() == turns.len();
    let compacted = compact(windowed, max_chars as usize, tool_calls);
    let truncated = compacted.level > 0 || !whole;
    Ok(Js::obj(vec![
        ("processId", id),
        ("title", head.prop("title")),
        ("status", head.prop("status")),
        ("startTime", head.prop("startTime")),
        ("totalTurns", count(turns.len())),
        ("returnedTurns", count(compacted.returned)),
        ("truncated", Js::Bool(truncated)),
        ("compactionLevel", count(compacted.level)),
        ("transcript", Js::Str(compacted.transcript)),
        ("note", note),
    ]))
}

async fn process_of(id: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    if can(ctx, "process") {
        host.call("chats.process", vec![id.clone()]).await
    } else {
        Ok(Js::Undef)
    }
}

struct Compacted {
    transcript: String,
    /// 0 everything, 1 short tool results, 2 important calls only, 3 clipped
    /// prose, 4 middle turns dropped.
    level: usize,
    returned: usize,
    total: usize,
}

/// The least compacted transcript that fits `max` UTF-16 units. Deleted
/// turns never show.
fn compact(turns: Vec<&Js>, max: usize, tool_calls: bool) -> Compacted {
    let turns: Vec<&Js> =
        turns.into_iter().filter(|turn| !turn.prop("deletedAt").truthy()).collect();
    let render = |level: usize| -> Vec<String> {
        turns.iter().map(|turn| render_turn(turn, level, tool_calls)).collect()
    };
    let total = turns.len();
    let mut blocks = Vec::new();
    for level in 0..=3 {
        blocks = render(level);
        let transcript = blocks.join(SEPARATOR);
        if utf16_len(&transcript) <= max {
            return Compacted { transcript, level, returned: total, total };
        }
    }
    let (transcript, returned) = drop_middle(&blocks, max);
    Compacted { transcript, level: 4, returned, total }
}

/// The first turns and as many of the last as fit.
fn drop_middle(blocks: &[String], max: usize) -> (String, usize) {
    /// Room for the "turn(s) omitted" line.
    const MARKER: usize = 40;
    if blocks.len() <= KEEP_FIRST_TURNS {
        return (blocks.join(SEPARATOR), blocks.len());
    }
    let (head, rest) = blocks.split_at(KEEP_FIRST_TURNS);
    let fixed = utf16_len(&head.join(SEPARATOR)) + MARKER + 2 * SEPARATOR.len();
    let mut kept = 0;
    let mut used = 0;
    for block in rest.iter().rev() {
        used += utf16_len(block) + if kept == 0 { 0 } else { SEPARATOR.len() };
        if fixed + used > max {
            break;
        }
        kept += 1;
    }
    let omitted = rest.len() - kept;
    let mut parts = head.to_vec();
    if omitted > 0 {
        parts.push(format!("…[{omitted} turn(s) omitted]…"));
    }
    parts.extend_from_slice(&rest[omitted..]);
    (parts.join(SEPARATOR), head.len() + kept)
}

fn render_turn(turn: &Js, level: usize, tool_calls: bool) -> String {
    let role = if is(&turn.prop("role"), "user") { "User" } else { "Assistant" };
    let content = match turn.prop("content") {
        content if content.is_nullish() => String::new(),
        content => content.js_string(),
    };
    let content = if level >= 3 { clip_prose(content) } else { content };
    let mut lines = vec![format!("[{role}]: {content}")];
    let calls = turn.prop("toolCalls");
    if !tool_calls {
        return lines.remove(0);
    }
    let mut shown = Vec::new();
    let mut dropped = 0;
    for call in items(&calls) {
        let name = call.prop("name").js_string();
        let status = call.prop("status").js_string();
        let lower = name.to_lowercase();
        if level >= 2 && status != "failed" && !IMPORTANT_TOOLS.contains(&lower.as_str()) {
            dropped += 1;
            continue;
        }
        shown
            .push(format!("  - {name}({}) [{status}]", summarize_args(&lower, &call.prop("args"))));
        let output = |text: &Js| {
            let text = text.js_string();
            if level >= 1 {
                clip_result(text)
            } else {
                text
            }
        };
        if call.prop("error").truthy() {
            shown.push(format!("    error: {}", output(&call.prop("error"))));
        } else if call.prop("result").truthy() {
            shown.push(format!("    result: {}", output(&call.prop("result"))));
        }
    }
    if !shown.is_empty() {
        lines.push("  tool_calls:".into());
        lines.append(&mut shown);
    }
    if dropped > 0 {
        lines.push(format!("  [+ {dropped} read/search call(s) omitted]"));
    }
    lines.join("\n")
}

fn clip_prose(text: String) -> String {
    let length = utf16_len(&text);
    if length <= PROSE_HEAD + PROSE_TAIL + 20 {
        return text;
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let tail = String::from_utf16_lossy(&units[length - PROSE_TAIL..]);
    let omitted = length - PROSE_HEAD - PROSE_TAIL;
    format!("{}\n…[{omitted} chars omitted]\n{tail}", utf16_prefix(&text, PROSE_HEAD))
}

fn clip_result(text: String) -> String {
    let length = utf16_len(&text);
    if length <= TOOL_RESULT_HEAD {
        return text;
    }
    let omitted = length - TOOL_RESULT_HEAD;
    format!("{}…[{omitted} chars omitted]", utf16_prefix(&text, TOOL_RESULT_HEAD))
}

/// The most telling argument of a call, on one line.
fn summarize_args(tool: &str, args: &Js) -> String {
    let pick = |keys: &[&str]| {
        keys.iter().find_map(|key| match args.prop(key) {
            Js::Str(text) => Some(text),
            _ => None,
        })
    };
    let telling = match tool {
        "read" | "write" | "edit" | "notebookedit" => {
            pick(&["file_path", "path", "notebook_path"]).map(|path| ("file=", path))
        }
        "glob" | "grep" => pick(&["pattern"]).map(|pattern| ("pattern=", pattern)),
        "bash" => pick(&["command"]).map(|command| ("cmd=", collapse_spaces(&command))),
        "webfetch" | "websearch" => pick(&["url", "query"]).map(|place| ("", place)),
        _ => None,
    };
    if let Some((label, text)) = telling.filter(|(_, text)| !text.is_empty()) {
        return format!("{label}{}", clipped(&text, TOOL_ARG_MAX));
    }
    let first = args.spread_entries().into_iter().find_map(|(key, value)| match value {
        Js::Str(text) if !text.is_empty() => {
            Some(format!("{key}={}", clipped(&text, TOOL_ARG_MAX)))
        }
        _ => None,
    });
    first.unwrap_or_default()
}

/// `text.replace(/\s+/g, ' ')`.
fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        let space = is_space(c);
        if !space {
            out.push(c);
        } else if !in_space {
            out.push(' ');
        }
        in_space = space;
    }
    out
}

/// The compaction on its own: `args.turns`, `maxChars`, `includeToolCalls`.
pub(super) fn compact_transcript(args: &Js) -> Js {
    let turns = args.prop("turns");
    let max = args.prop("maxChars").to_number() as usize;
    let done = compact(items(&turns).iter().collect(), max, args.prop("includeToolCalls").truthy());
    Js::obj(vec![
        ("transcript", Js::Str(done.transcript)),
        ("compactionLevel", count(done.level)),
        ("truncated", Js::Bool(done.level > 0)),
        ("returnedTurns", count(done.returned)),
        ("totalTurns", count(done.total)),
    ])
}

// ---------------------------------------------------------------------------
// list_workspaces
// ---------------------------------------------------------------------------

/// Most workspaces one call lists.
const MAX_WORKSPACES: usize = 50;

pub(super) async fn list_workspaces(args: &Js, ctx: &Js, host: &impl Host) -> Js {
    let (query, source) = (args.prop("query"), args.prop("source"));
    if !matches!(query, Js::Undef | Js::Str(_)) {
        return error_result("Invalid query: must be a string when provided.");
    }
    let query = trimmed(&query).to_lowercase();
    if is(&source, "dashboard") {
        return dashboard_workspaces(&query, ctx, host).await;
    }
    if source != Js::Undef && !is(&source, "registered") {
        return error_result("Invalid source: must be registered or dashboard.");
    }
    let listing = async {
        let listed = host.call("directory.list", vec![]).await?;
        let entries = listed.prop("entries");
        let (rows, total) = matching(items(&entries), &query, "name", "server");
        let rows = with_git(rows, &["id", "serverIdentity", "online"], host).await?;
        let mut servers = listed.prop("servers");
        if let Js::Arr(servers) = &mut servers {
            servers.iter_mut().for_each(|server| server.remove("serverId"));
        }
        Ok::<Js, ToolError>(Js::obj(vec![
            ("workspaces", Js::Arr(rows)),
            ("servers", servers),
            ("total", count(total)),
            ("truncated", Js::Bool(total > MAX_WORKSPACES)),
        ]))
    };
    listing
        .await
        .unwrap_or_else(|err| error_result(format!("Failed to list workspaces: {}", err.message)))
}

/// Read-only observations of the dashboard, never message destinations.
async fn dashboard_workspaces(query: &str, ctx: &Js, host: &impl Host) -> Js {
    let workspace = ctx.prop("workspaceId");
    if !workspace.truthy() {
        return error_result("Dashboard discovery requires an invoking workspace.");
    }
    let listing = async {
        let seen = host.call("dashboard.workspaces", vec![workspace]).await?;
        if seen.is_nullish() {
            return Ok(error_result("Dashboard workspace discovery unavailable."));
        }
        let (mut rows, total) = matching(items(&seen), query, "workspaceLabel", "serverLabel");
        for row in &mut rows {
            let identity = row.prop("serverIdentity");
            if identity != Js::Undef {
                let workspace = row.prop("workspaceId");
                let target =
                    Js::obj(vec![("serverIdentity", identity), ("workspaceId", workspace)]);
                row.set("target", target);
            }
        }
        let rows = with_git(rows, &["serverIdentity", "workspaceId", "online"], host).await?;
        Ok::<Js, ToolError>(Js::obj(vec![
            ("source", Js::str("dashboard")),
            ("workspaces", Js::Arr(rows)),
            ("total", count(total)),
            ("truncated", Js::Bool(total > MAX_WORKSPACES)),
        ]))
    };
    listing.await.unwrap_or_else(|_| {
        error_result(
            "Dashboard workspace discovery unavailable. No registered or local fallback was attempted.",
        )
    })
}

/// The first rows whose name or server contains `query`, and how many do.
fn matching(rows: &[Js], query: &str, name: &str, server: &str) -> (Vec<Js>, usize) {
    let has = |row: &Js, key: &str| row.prop(key).js_string().to_lowercase().contains(query);
    let matches: Vec<&Js> =
        rows.iter().filter(|row| query.is_empty() || has(row, name) || has(row, server)).collect();
    (matches.iter().take(MAX_WORKSPACES).map(|row| (*row).clone()).collect(), matches.len())
}

/// Every repo row with its `git` summary; `target_keys` name its owner.
async fn with_git(
    mut rows: Vec<Js>,
    target_keys: &[&str],
    host: &impl Host,
) -> Result<Vec<Js>, ToolError> {
    let mut asked = Vec::new();
    let mut targets = Vec::new();
    for (index, row) in rows.iter_mut().enumerate() {
        if !is(&row.prop("type"), "repo") {
            continue;
        }
        if row.prop("online").truthy() {
            asked.push(index);
            targets.push(Js::obj(target_keys.iter().map(|key| (*key, row.prop(key))).collect()));
        } else {
            row.set("git", Js::obj(vec![("state", Js::str("offline"))]));
        }
    }
    if !targets.is_empty() {
        let summaries = host.call("workspaces.git", vec![Js::Arr(targets)]).await?;
        for (index, summary) in asked.into_iter().zip(items(&summaries)) {
            rows[index].set("git", summary.clone());
        }
    }
    Ok(rows)
}
