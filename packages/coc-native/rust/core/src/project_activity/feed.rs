//! A project's aggregated chat list: the chats of the project and of every
//! member repo, one page at a time.
//!
//! The caller reads each source (its queue snapshot, a few columns of each
//! of its chats, search hits, read state) and adds it to a [`ChatFeed`]; the
//! feed decides what is listed, in which order, and the counts, and answers
//! with references to the caller's own records. A whole chat is loaded only
//! when it makes it onto the page.
//!
//! History pages merge the sources by latest activity. A cursor binds the
//! per-source offsets to the membership, the filters and a snapshot of what
//! is listed, so any changed activity restarts paging rather than skipping
//! chats.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use base64::Engine as _;
use regex::Regex;

use super::mcp::short_hash;
use super::{items, or, text, text_of};
use crate::comments::page::node_base64_decode;
use crate::forge_utils::js_trim;
use crate::providers::util::iso_from_millis;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;
use crate::repo_groups::values::date_parse;
use crate::shared_runtime;

const STATUSES: [&str; 5] = ["running", "queued", "completed", "failed", "cancelled"];
const DEFAULT_LIMIT: f64 = 50.0;
const MAX_LIMIT: f64 = 200.0;

fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

/// The words of a search query.
pub(super) fn terms(query: &str) -> Vec<&str> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_]+").expect("a valid pattern"));
    WORD.find_iter(query).map(|word| word.as_str()).collect()
}

fn sorted_unique(mut values: Vec<String>) -> Vec<String> {
    values.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    values.dedup();
    values
}

fn strings(values: Vec<String>) -> Js {
    Js::Arr(values.into_iter().map(Js::Str).collect())
}

/// The feed's query string (`[name, value]` pairs, the first of a name
/// wins), validated: `{ query }` or `{ invalid: message }`.
pub(super) fn parse_query(params: &Js) -> Js {
    let param = |name: &str| match params {
        Js::Arr(pairs) => pairs.iter().find_map(|pair| match pair {
            Js::Arr(pair) if pair.first() == Some(&Js::str(name)) => pair.get(1).and_then(text_of),
            _ => None,
        }),
        _ => None,
    };
    let invalid = |message: String| Js::obj(vec![("invalid", Js::Str(message))]);
    let list = |name: &str| {
        param(name).map(|value| -> Vec<String> {
            value.split(',').map(js_trim).filter(|v| !v.is_empty()).map(str::to_owned).collect()
        })
    };
    let limit = param("limit").map_or(DEFAULT_LIMIT, |value| Js::Str(value).to_number());
    if !limit.is_finite() || limit.fract() != 0.0 || limit < 1.0 {
        return invalid("Invalid \"limit\" parameter".into());
    }
    let statuses = list("statuses").unwrap_or_else(|| STATUSES.map(str::to_owned).to_vec());
    if let Some(status) = statuses.iter().find(|status| !STATUSES.contains(&status.as_str())) {
        return invalid(format!("Invalid status filter: {status}"));
    }
    let archived = param("archived").unwrap_or_else(|| "exclude".into());
    if !["exclude", "only", "include"].contains(&archived.as_str()) {
        return invalid(format!("Invalid archived filter: {archived}"));
    }
    let set = |value: Option<String>| Js::opt_str(value.filter(|v| !v.is_empty()).as_deref());
    let owners = list("owners").filter(|owners| !owners.is_empty()).map(sorted_unique);
    let query = Js::obj(vec![
        ("limit", Js::Num(limit.min(MAX_LIMIT))),
        ("cursor", set(param("cursor"))),
        ("owners", owners.map_or(Js::Undef, strings)),
        ("statuses", strings(sorted_unique(statuses))),
        ("archived", Js::Str(archived)),
        ("type", set(param("type"))),
        ("q", set(param("q").filter(|q| !js_trim(q).is_empty()))),
    ]);
    Js::obj(vec![("query", query)])
}

/// Why a page was refused.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FeedError {
    /// The cursor is from another membership, filter set or snapshot.
    Stale,
    /// The cursor is not one.
    InvalidCursor,
}

/// A running or queued chat: the caller's record `at` in its source.
struct Active {
    at: usize,
    id: String,
    kind: Js,
    ms: f64,
    /// What a search matches besides the chat's own messages.
    text: String,
}

/// One stored chat as the feed sorts, counts and filters it.
struct Row {
    id: String,
    kind: String,
    status: String,
    archived: bool,
    pinned_at: Option<String>,
    end_ms: Option<f64>,
    ms: f64,
    /// Visible task type, and not a step of a dream run.
    eligible: bool,
}

#[derive(Default)]
struct Source {
    workspace: String,
    selected: bool,
    failed: bool,
    active_ids: HashSet<String>,
    running: Vec<Active>,
    queued: Vec<Active>,
    rows: Option<Vec<Row>>,
    /// The listed finished chats, as indexes into `rows`, newest first.
    history: Option<Vec<usize>>,
}

fn is_visible(kind: &Js) -> bool {
    match kind {
        Js::Str(kind) => {
            let def = shared_runtime::call("getTaskDef", &serde_json::json!([kind]));
            !def.is_ok_and(|def| def["visible"] == serde_json::Value::Bool(false))
        }
        _ => true,
    }
}

/// Rows as `processHeadsJson` lists them: `[id, type, status, archived,
/// pinnedAt, startTime, endTime, lastEventAt, isDreamStep, …]`.
fn rows_of(heads: &Js) -> Vec<Row> {
    let Js::Arr(heads) = heads else { return Vec::new() };
    // Many rows, few types.
    let mut visible: HashMap<String, bool> = HashMap::new();
    heads
        .iter()
        .filter_map(|head| {
            let Js::Arr(columns) = head else { return None };
            let column = |at: usize| columns.get(at).unwrap_or(&Js::Null);
            let words = |at: usize| text_of(column(at)).filter(|text| !text.is_empty());
            let time = |at: usize| words(at).map(|text| date_parse(&text));
            let kind = words(1).unwrap_or_default();
            let shown = *visible.entry(kind.clone()).or_insert_with(|| is_visible(&Js::str(&kind)));
            let end_ms = time(6);
            let ms = time(7).or(end_ms).or_else(|| time(5)).unwrap_or(0.0);
            Some(Row {
                id: words(0)?,
                kind,
                status: words(2).unwrap_or_default(),
                archived: column(3).truthy(),
                pinned_at: words(4),
                end_ms,
                ms: if ms.is_finite() { ms } else { 0.0 },
                eligible: shown && !column(8).truthy(),
            })
        })
        .collect()
}

/// Newest first, then by workspace and id.
fn compare(a: (f64, &str, &str), b: (f64, &str, &str)) -> Ordering {
    b.0.total_cmp(&a.0)
        .then_with(|| locale_compare(a.1, b.1))
        .then_with(|| locale_compare(a.2, b.2))
}

/// The next row of a `(source, rows, offset)` stream: its time and id.
fn head<'a>((_, rows, offset): &(usize, Vec<&'a Row>, usize)) -> Option<(f64, &'a str)> {
    rows.get(*offset).map(|row| (row.ms, row.id.as_str()))
}

fn offset_of(offsets: &Js, key: &str) -> usize {
    match offsets.prop(key) {
        Js::Num(n) if n.is_finite() && n > 0.0 => n as usize,
        _ => 0,
    }
}

fn reference(source: usize, record: Js) -> Js {
    Js::Arr(vec![Js::Num(source as f64), record])
}

fn count(n: usize) -> Js {
    Js::Num(n as f64)
}

/// One request's feed. Sources are numbered in the order given: the project
/// first, then its members.
pub struct ChatFeed {
    sources: Vec<Source>,
    /// The source each known chat was listed from, for parent links.
    owners: HashMap<String, usize>,
    query: Js,
    membership_key: String,
}

impl ChatFeed {
    /// `workspaces` are the sources' ids, `query` what `parse_query` answered.
    pub fn new(workspaces: Vec<String>, query: Js) -> Self {
        let owners: Option<Vec<Js>> =
            query.prop("owners").truthy().then(|| items(&query, "owners"));
        let membership_key = short_hash(&strings(workspaces.clone()));
        let sources = workspaces
            .into_iter()
            .map(|workspace| Source {
                selected: owners
                    .as_ref()
                    .is_none_or(|owners| owners.contains(&Js::str(&workspace))),
                workspace,
                ..Source::default()
            })
            .collect();
        ChatFeed { sources, owners: HashMap::new(), query, membership_key }
    }

    pub fn is_selected(&self, source: usize) -> bool {
        self.sources[source].selected
    }

    /// The source could not be read; what was added stays, the rest is left out.
    pub fn fail(&mut self, source: usize) {
        self.sources[source].failed = true;
    }

    /// Adds a source's queue: its records' `{ id?, type?, hidden?, ms, text }`
    /// as `{ running, queued }`, where `id` is the chat's process id and `ms`
    /// its latest activity. Hidden tasks and further records of a chat already
    /// listed are left out. Records are numbered running first.
    pub fn add_queue(&mut self, source: usize, queue: &Js) {
        let state = &mut self.sources[source];
        let (running, queued) = (items(queue, "running"), items(queue, "queued"));
        let split = running.len();
        for (at, task) in running.into_iter().chain(queued).enumerate() {
            let kind = task.prop("type");
            let id = match text_of(&task.prop("id")) {
                Some(id) if !task.prop("hidden").truthy() && is_visible(&kind) => id,
                _ => continue,
            };
            if !state.active_ids.insert(id.clone()) {
                continue;
            }
            self.owners.insert(id.clone(), source);
            let ms = task.prop("ms").to_number();
            let active = Active { at, id, kind, ms, text: text(&task, "text") };
            let list = if at < split { &mut state.running } else { &mut state.queued };
            list.push(active);
        }
    }

    /// Adds the stored chats of a source. Answers those the caller must load
    /// for the active sections: `[id, at]` for a chat its queue already lists
    /// (as record `at`), `[id, status]` for one that runs without a record.
    pub fn add_chats(&mut self, source: usize, heads: &Js) -> Js {
        let state = &mut self.sources[source];
        let rows = rows_of(heads);
        let mut load = Vec::new();
        for row in rows.iter().filter(|row| row.eligible) {
            let active = state.running.iter_mut().chain(&mut state.queued).find(|t| t.id == row.id);
            // A follow-up can still have the finished status of the turn
            // before; the queue decides what the chat is doing.
            let what = if let Some(active) = active {
                active.ms = row.ms;
                count(active.at)
            } else if row.status == "running" || row.status == "queued" {
                Js::str(&row.status)
            } else {
                continue;
            };
            self.owners.insert(row.id.clone(), source);
            load.push(Js::Arr(vec![Js::str(&row.id), what]));
        }
        state.rows = Some(rows);
        Js::Arr(load)
    }

    /// Adds the loaded chats that run without a queue record, as `{ id, at,
    /// text }` with the caller's record number.
    pub fn add_active(&mut self, source: usize, chats: &Js) {
        let state = &mut self.sources[source];
        let Js::Arr(chats) = chats else { return };
        for chat in chats {
            let id = text(chat, "id");
            let Some(row) = state.rows.iter().flatten().find(|row| row.id == id) else { continue };
            let active = Active {
                at: chat.prop("at").to_number() as usize,
                id: id.clone(),
                kind: Js::str(&row.kind),
                ms: row.ms,
                text: text(chat, "text"),
            };
            let list = if row.status == "running" { &mut state.running } else { &mut state.queued };
            list.push(active);
            state.active_ids.insert(id);
        }
    }

    /// Sorts out a source's history once its chats are added. `hits` are the
    /// ids whose messages match the search, when there is one.
    pub fn finish(&mut self, source: usize, hits: Option<&HashSet<String>>) {
        let statuses = items(&self.query, "statuses");
        let kind = text_of(&self.query.prop("type"));
        let archived = text(&self.query, "archived");
        let state = &mut self.sources[source];
        let rows = state.rows.as_deref().unwrap_or_default();
        let mut history = Vec::new();
        for (at, row) in rows.iter().enumerate() {
            if !is_terminal(&row.status)
                || !statuses.contains(&Js::str(&row.status))
                || kind.as_ref().is_some_and(|kind| *kind != row.kind)
                || !row.eligible
            {
                continue;
            }
            self.owners.insert(row.id.clone(), source);
            let wanted = match archived.as_str() {
                "include" => true,
                "only" => row.archived,
                _ => !row.archived,
            };
            if wanted
                && !state.active_ids.contains(&row.id)
                && hits.is_none_or(|hits| hits.contains(&row.id))
            {
                history.push(at);
            }
        }
        history.sort_by(|&a, &b| {
            rows[b].ms.total_cmp(&rows[a].ms).then_with(|| locale_compare(&rows[a].id, &rows[b].id))
        });
        state.history = Some(history);

        if let Some(query) = text_of(&self.query.prop("q")) {
            let query = query.to_lowercase();
            let words = terms(&query);
            let matches = |task: &Active| {
                hits.is_some_and(|hits| hits.contains(&task.id)) || {
                    let text = task.text.to_lowercase();
                    !words.is_empty() && words.iter().all(|word| text.contains(word))
                }
            };
            state.running.retain(matches);
            state.queued.retain(matches);
        }
    }

    fn selected(&self) -> impl Iterator<Item = (usize, &Source)> {
        self.sources.iter().enumerate().filter(|(_, source)| source.selected)
    }

    fn snapshot_key(&self) -> String {
        let active = |tasks: &[Active]| {
            Js::Arr(tasks.iter().map(|t| Js::Arr(vec![Js::str(&t.id), Js::Num(t.ms)])).collect())
        };
        let sources = self.selected().map(|(_, source)| {
            let rows = source.rows.as_deref().unwrap_or_default();
            let history = source.history.as_ref().map_or(Js::Null, |history| {
                Js::Arr(
                    history
                        .iter()
                        .map(|&at| {
                            let row = &rows[at];
                            Js::Arr(vec![
                                Js::str(&row.id),
                                Js::Num(row.ms),
                                row.pinned_at.as_ref().map_or(Js::Null, Js::str),
                                Js::Bool(row.archived),
                            ])
                        })
                        .collect(),
                )
            });
            Js::Arr(vec![
                Js::str(&source.workspace),
                Js::Bool(!source.failed),
                history,
                active(&source.running),
                active(&source.queued),
            ])
        });
        short_hash(&Js::Arr(sources.collect()))
    }

    fn filter_key(&self) -> String {
        let keys = ["owners", "statuses", "archived", "type", "q"];
        short_hash(&Js::obj(keys.iter().map(|key| (*key, self.query.prop(key))).collect()))
    }

    fn offsets(&self, cursor: &str, filter: &str, snapshot: &str) -> Result<Js, FeedError> {
        let units: Vec<u16> = cursor.encode_utf16().collect();
        let parsed = Js::parse(&String::from_utf8_lossy(&node_base64_decode(&units)))
            .ok_or(FeedError::InvalidCursor)?;
        let offsets = parsed.prop("o");
        if parsed.prop("v") != Js::Num(1.0) || !matches!(offsets, Js::Obj(_) | Js::Arr(_)) {
            return Err(FeedError::InvalidCursor);
        }
        let is = |key: &str, value: &str| parsed.prop(key) == Js::str(value);
        if !is("m", &self.membership_key) || !is("f", filter) || !is("snapshot", snapshot) {
            return Err(FeedError::Stale);
        }
        Ok(offsets)
    }

    fn wants(&self, status: &str) -> bool {
        self.query.prop("archived") != Js::str("only")
            && items(&self.query, "statuses").contains(&Js::str(status))
    }

    fn listed<'a>(&self, tasks: &'a [Active], status: &str) -> Vec<&'a Active> {
        let kind = self.query.prop("type");
        let shown = self.wants(status);
        tasks.iter().filter(|t| shown && (!kind.truthy() || t.kind == kind)).collect()
    }

    /// This page: `{ membershipKey, running, queued, history, pinned, hasMore,
    /// nextCursor? }`. Active chats are `[source, record]`, finished ones
    /// `[source, id]`. Pinned chats come on the first page of a list.
    pub fn page(&self) -> Result<Js, FeedError> {
        let (filter, snapshot) = (self.filter_key(), self.snapshot_key());
        let cursor = text_of(&self.query.prop("cursor"));
        let offsets = match &cursor {
            Some(cursor) => self.offsets(cursor, &filter, &snapshot)?,
            None => Js::Obj(Vec::new()),
        };
        let limit = self.query.prop("limit").to_number() as usize;
        let mut next = offsets.clone();
        let mut page = if self.query.prop("q").truthy() {
            self.search_page(&offsets, &mut next, limit)
        } else {
            self.list_page(&offsets, &mut next, limit, cursor.is_none())
        };
        page.set("membershipKey", Js::str(&self.membership_key));
        if page.prop("hasMore").truthy() {
            let cursor = Js::obj(vec![
                ("v", Js::Num(1.0)),
                ("m", Js::str(&self.membership_key)),
                ("f", Js::Str(filter)),
                ("o", next),
                ("snapshot", Js::Str(snapshot)),
            ]);
            let json = cursor.stringify().unwrap_or_default();
            let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json);
            page.set("nextCursor", Js::Str(encoded));
        }
        Ok(page)
    }

    /// A search page is a stretch of all matches, whatever their status.
    fn search_page(&self, offsets: &Js, next: &mut Js, limit: usize) -> Js {
        let mut matches: Vec<(&str, f64, &str, &str, Js)> = Vec::new();
        for status in ["running", "queued"] {
            for (at, source) in self.selected() {
                let tasks = if status == "running" { &source.running } else { &source.queued };
                for task in self.listed(tasks, status) {
                    let record = reference(at, count(task.at));
                    matches.push((status, task.ms, &source.workspace, &task.id, record));
                }
            }
        }
        for (at, source) in self.selected().filter(|(_, source)| !source.failed) {
            let rows = source.rows.as_deref().unwrap_or_default();
            for &row in source.history.iter().flatten() {
                let row = &rows[row];
                let record = reference(at, Js::str(&row.id));
                matches.push(("history", row.ms, &source.workspace, &row.id, record));
            }
        }
        matches.sort_by(|a, b| compare((a.1, a.2, a.3), (b.1, b.2, b.3)));
        let total = matches.len();
        let start = offset_of(offsets, "search");
        let page: Vec<_> = matches.into_iter().skip(start).take(limit).collect();
        let end = start + page.len();
        next.set("search", count(end));
        let section = |name: &str| {
            Js::Arr(page.iter().filter(|m| m.0 == name).map(|m| m.4.clone()).collect())
        };
        Js::obj(vec![
            ("running", section("running")),
            ("queued", section("queued")),
            ("history", section("history")),
            ("pinned", Js::Arr(Vec::new())),
            ("hasMore", Js::Bool(end < total)),
        ])
    }

    fn list_page(&self, offsets: &Js, next: &mut Js, limit: usize, first: bool) -> Js {
        let mut streams = Vec::new();
        let mut pinned = Vec::new();
        for (at, source) in self.selected().filter(|(_, source)| !source.failed) {
            let rows = source.rows.as_deref().unwrap_or_default();
            let (pins, rest): (Vec<&Row>, Vec<&Row>) = source
                .history
                .iter()
                .flatten()
                .map(|&row| &rows[row])
                .partition(|row| row.pinned_at.is_some() && !row.archived);
            pinned.extend(pins.into_iter().map(|row| (at, row)));
            streams.push((at, rest, offset_of(offsets, &source.workspace)));
        }
        let mut history = Vec::new();
        while history.len() < limit {
            let best =
                (0..streams.len()).filter(|&i| head(&streams[i]).is_some()).min_by(|&a, &b| {
                    let key = |i: usize| {
                        let (ms, id) = head(&streams[i]).unwrap_or_default();
                        (ms, self.sources[streams[i].0].workspace.as_str(), id)
                    };
                    compare(key(a), key(b))
                });
            let Some(best) = best else { break };
            let (at, rows, offset) = &mut streams[best];
            history.push(reference(*at, Js::str(&rows[*offset].id)));
            *offset += 1;
            next.set(&self.sources[*at].workspace, count(*offset));
        }
        let more = streams.iter().any(|(_, rows, offset)| *offset < rows.len());

        let pin_ms = |row: &Row| row.pinned_at.as_deref().map_or(0.0, date_parse);
        pinned.sort_by(|(a_at, a), (b_at, b)| {
            let (a_at, b_at) = (&self.sources[*a_at].workspace, &self.sources[*b_at].workspace);
            compare((pin_ms(a), a_at, &a.id), (pin_ms(b), b_at, &b.id))
        });
        let section = |status: &str| {
            let mut out = Vec::new();
            for (at, source) in self.selected().filter(|_| first) {
                let tasks = if status == "running" { &source.running } else { &source.queued };
                let listed = self.listed(tasks, status).into_iter();
                out.extend(listed.map(|task| reference(at, count(task.at))));
            }
            Js::Arr(out)
        };
        let pins = pinned.iter().filter(|_| first);
        Js::obj(vec![
            ("running", section("running")),
            ("queued", section("queued")),
            ("history", Js::Arr(history)),
            ("pinned", Js::Arr(pins.map(|(at, row)| reference(*at, Js::str(&row.id))).collect())),
            ("hasMore", Js::Bool(more)),
        ])
    }

    /// The workspace each of these chats is listed from, null when it is not.
    pub fn owners_of(&self, chats: &Js) -> Js {
        let Js::Arr(chats) = chats else { return Js::Arr(Vec::new()) };
        let owner = |chat: &Js| {
            let source = text_of(chat).and_then(|id| self.owners.get(&id).copied());
            source.map_or(Js::Null, |at| Js::str(&self.sources[at].workspace))
        };
        Js::Arr(chats.iter().map(owner).collect())
    }

    /// The finished chats of a source its user has not seen: seen means the
    /// saved time is the chat's end time. `seen` maps chat ids to it;
    /// `heads` are the source's chats when they were not added.
    pub fn unread(&self, source: usize, seen: &Js, heads: Option<&Js>) -> usize {
        let read = heads.map(rows_of);
        let rows = read.as_deref().or(self.sources[source].rows.as_deref()).unwrap_or_default();
        let seen: HashMap<String, Js> = seen.spread_entries().into_iter().collect();
        let is_unread = |row: &&Row| {
            let Some(end) = row.end_ms else { return false };
            matches!(row.status.as_str(), "completed" | "failed")
                && !row.archived
                && row.eligible
                && seen.get(&row.id) != Some(&Js::Str(iso_from_millis(end as i64)))
        };
        rows.iter().filter(is_unread).map(|row| row.id.as_str()).collect::<HashSet<_>>().len()
    }

    /// The counts of everything the filters select, whatever the page.
    /// `unread` is the badge over every source, `undefined` when unknown.
    pub fn counts(&self, unread: Js) -> Js {
        let mut by_owner = Js::Obj(Vec::new());
        let (mut running, mut queued, mut history) = (0, 0, 0);
        for (_, source) in self.selected() {
            let own_running = self.listed(&source.running, "running").len();
            let own_queued = self.listed(&source.queued, "queued").len();
            let own_history =
                if source.failed { 0 } else { source.history.as_ref().map_or(0, Vec::len) };
            running += own_running;
            queued += own_queued;
            history += own_history;
            by_owner.set(&source.workspace, count(own_running + own_queued + own_history));
        }
        Js::obj(vec![
            ("total", count(running + queued + history)),
            ("running", count(running)),
            ("queued", count(queued)),
            ("history", count(history)),
            ("unread", or(unread, || Js::Undef)),
            ("byOwner", by_owner),
            ("partial", Js::Bool(self.sources.iter().any(|source| source.failed))),
        ])
    }
}
