//! Two snapshots of a repo's list endpoint to repo events.
//!
//! Ported from coc's `repo-event-diff.ts`. The poller reads the newest page
//! of a list (PRs, issues, releases or workflow runs, most recent first) and
//! keeps a compact snapshot of every item it has seen. Comparing an item with
//! its previous snapshot tells what changed: a new head SHA is `synchronize`,
//! a new label is `labeled`, and so on, named like GitHub's webhook actions.
//! Pure: no I/O; the clock is the caller's `nowMs`.
//!
//! Items, snapshots and events are JSON with JavaScript semantics: string
//! comparisons are UTF-16, a missing field is `undefined`, and the snapshot
//! map keeps a JavaScript object's key order (integer keys ascending, then
//! the rest in insertion order), since it is persisted as JSON.

use std::cmp::Ordering;

use sha1::{Digest, Sha1};

use super::{iso_from_ms, js_string, set_key, truthy};
use crate::transcripts::json::Json;

/// Snapshots older than this are dropped; items created before it never count as new.
pub const SNAPSHOT_RETENTION_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// Most items kept per snapshot; the least recently updated go first.
pub const MAX_SNAPSHOT_ITEMS: usize = 1000;

/// One diff: the previous snapshot map and the newest page of items.
pub struct DiffInput<'a> {
    pub kind: &'a str,
    /// `owner/repo`.
    pub repo: &'a str,
    pub previous: &'a [(String, Json)],
    pub page: &'a [Json],
    /// Items missing from `previous` count as new only if created at or after this time.
    pub new_since: &'a str,
    pub now_ms: f64,
}

pub struct DiffResult {
    pub events: Vec<Json>,
    /// In JavaScript object key order.
    pub snapshot: Vec<(String, Json)>,
}

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `a < b` for two values when both are strings (anything else compares false).
fn less(a: Option<&Json>, b: Option<&Json>) -> bool {
    match (a.and_then(Json::as_str), b.and_then(Json::as_str)) {
        (Some(a), Some(b)) => utf16_cmp(a, b) == Ordering::Less,
        _ => false,
    }
}

fn str_field<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Json::as_str)
}

/// A canonical array index: such keys enumerate first, ascending.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty()
        || (key.len() > 1 && key.starts_with('0'))
        || !key.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u64::from(u32::MAX)).map(|n| n as u32)
}

/// Object entries in JavaScript enumeration order.
fn js_order(entries: Vec<(String, Json)>) -> Vec<(String, Json)> {
    let (mut indexed, rest): (Vec<_>, Vec<_>) =
        entries.into_iter().partition(|(key, _)| array_index(key).is_some());
    indexed.sort_by_key(|(key, _)| array_index(key));
    indexed.extend(rest);
    indexed
}

/// `{ ...item, updatedAt }`.
fn with_updated_at(item: &Json, updated_at: Option<&Json>) -> Json {
    let mut entries = match item {
        Json::Obj(entries) => entries.clone(),
        _ => Vec::new(),
    };
    match updated_at {
        Some(value) => set_key(&mut entries, "updatedAt", value.clone()),
        None => entries.retain(|(key, _)| key != "updatedAt"),
    }
    Json::Obj(entries)
}

/// `[...values].sort()`: string order of each value, `undefined` last.
fn sorted(values: &Json) -> Json {
    match values {
        Json::Arr(items) => {
            let mut items = items.clone();
            items.sort_by(|a, b| utf16_cmp(&js_string(a), &js_string(b)));
            Json::Arr(items)
        }
        other => other.clone(),
    }
}

fn template(value: Option<&Json>) -> String {
    value.map_or_else(|| "undefined".to_owned(), js_string)
}

/// What is kept of an item between polls: enough to diff, no free text.
pub fn snapshot_item(item: &Json) -> Json {
    let mut snap: Vec<(String, Json)> = Vec::new();
    let mut put = |key: &str, value: Option<&Json>| {
        if let Some(value) = value {
            snap.push((key.to_owned(), value.clone()));
        }
    };
    put("state", item.get("state"));
    put("createdAt", item.get("createdAt"));
    let updated = item.get("updatedAt").filter(|v| !matches!(v, Json::Null));
    put("updatedAt", updated.or(item.get("createdAt")));
    let text = |key: &str| match item.get(key) {
        None | Some(Json::Null) => String::new(),
        Some(value) => js_string(value),
    };
    let digest = Sha1::digest(format!("{}\0{}", text("title"), text("body")).as_bytes());
    let hash: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    put("contentHash", Some(&Json::Str(hash)));
    put("merged", item.get("merged"));
    put("draft", item.get("draft"));
    put("headSha", item.get("headSha"));
    put("labels", item.get("labels").map(sorted).as_ref());
    put("assignees", item.get("assignees").map(sorted).as_ref());
    Json::Obj(snap)
}

/// Give an undated item a time: its creation when new, the previous time
/// when nothing tracked changed, else now.
fn dated(item: &Json, before: Option<&Json>, now_iso: &str) -> Json {
    if truthy(item.get("updatedAt")) {
        return item.clone();
    }
    let Some(before) = before else {
        return with_updated_at(item, item.get("createdAt"));
    };
    let unchanged = with_updated_at(item, before.get("updatedAt"));
    if snapshot_item(&unchanged).stringify() == before.stringify() {
        unchanged
    } else {
        with_updated_at(item, Some(&Json::Str(now_iso.to_owned())))
    }
}

const OPTIONAL_EVENT_FIELDS: [&str; 13] = [
    "author",
    "title",
    "body",
    "base",
    "head",
    "headSha",
    "labels",
    "draft",
    "merged",
    "tag",
    "workflow",
    "conclusion",
    "branch",
];

struct Emitter<'a> {
    kind: &'a str,
    repo: &'a str,
    item: &'a Json,
    events: &'a mut Vec<Json>,
}

impl Emitter<'_> {
    fn emit(&mut self, action: &str, detail: Option<(&str, &Json)>, discriminator: Option<&Json>) {
        let item = self.item;
        let mut event: Vec<(String, Json)> = vec![
            ("event".to_owned(), Json::Str(self.kind.to_owned())),
            ("repo".to_owned(), Json::Str(self.repo.to_owned())),
        ];
        if let Some(id) = item.get("id") {
            event.push(("number".to_owned(), id.clone()));
        }
        if let Some(url) = item.get("url") {
            event.push(("url".to_owned(), url.clone()));
        }
        for key in OPTIONAL_EVENT_FIELDS {
            if let Some(value) = item.get(key) {
                event.push((key.to_owned(), value.clone()));
            }
        }
        event.push(("action".to_owned(), Json::Str(action.to_owned())));
        let occurred = if action == "opened" || action == "created" {
            item.get("createdAt")
        } else {
            item.get("updatedAt")
        };
        if let Some(occurred) = occurred {
            event.push(("occurredAt".to_owned(), occurred.clone()));
        }
        let discriminator = template(discriminator);
        event.push((
            "dedupeKey".to_owned(),
            Json::Str(format!(
                "{}:{}:{}:{action}:{discriminator}",
                self.repo,
                self.kind,
                template(item.get("id"))
            )),
        ));
        if let Some((key, value)) = detail {
            event.push((key.to_owned(), value.clone()));
        }
        self.events.push(Json::Obj(event));
    }

    fn emit_at_update(&mut self, action: &str) {
        self.emit(action, None, self.item.get("updatedAt"));
    }

    fn emit_new(&mut self) {
        let created = self.item.get("createdAt");
        match self.kind {
            "pull_request" | "issues" => self.emit("opened", None, created),
            "release" => {
                self.emit("created", None, created);
                if str_field(self.item, "state") == Some("published") {
                    self.emit("published", None, created);
                }
            }
            "workflow_run" if str_field(self.item, "state") == Some("completed") => {
                self.emit("completed", None, created);
            }
            _ => {}
        }
    }

    fn emit_changes(&mut self, before: &Json, after: &Json) {
        let state = |value: &Json| str_field(value, "state").map(str::to_owned);
        let (was, is) = (state(before), state(after));
        if self.kind == "workflow_run" {
            if was.as_deref() != Some("completed") && is.as_deref() == Some("completed") {
                self.emit_at_update("completed");
            }
            return;
        }
        let edited = before.get("contentHash") != after.get("contentHash");
        if self.kind == "release" {
            if was.as_deref() == Some("draft") && is.as_deref() == Some("published") {
                self.emit_at_update("published");
            } else if edited {
                self.emit_at_update("edited");
            }
            return;
        }

        // Pull requests and issues.
        if was.as_deref() == Some("open") && is.as_deref() == Some("closed") {
            self.emit_at_update(if truthy(after.get("merged")) { "merged" } else { "closed" });
        } else if was.as_deref() == Some("closed") && is.as_deref() == Some("open") {
            self.emit_at_update("reopened");
        }
        if self.kind == "pull_request" {
            let (old_sha, new_sha) = (before.get("headSha"), after.get("headSha"));
            if is.as_deref() == Some("open")
                && truthy(new_sha)
                && truthy(old_sha)
                && new_sha != old_sha
            {
                self.emit("synchronize", None, new_sha);
            }
            let draft = |value: &Json| value.get("draft").cloned();
            if draft(before) == Some(Json::Bool(true)) && draft(after) == Some(Json::Bool(false)) {
                self.emit_at_update("ready_for_review");
            }
            if draft(before) == Some(Json::Bool(false)) && draft(after) == Some(Json::Bool(true)) {
                self.emit_at_update("converted_to_draft");
            }
        }
        let updated = template(self.item.get("updatedAt"));
        for label in added(before.get("labels"), after.get("labels")) {
            let discriminator = Json::Str(format!("{}@{updated}", js_string(&label)));
            self.emit("labeled", Some(("label", &label)), Some(&discriminator));
        }
        for label in added(after.get("labels"), before.get("labels")) {
            let discriminator = Json::Str(format!("{}@{updated}", js_string(&label)));
            self.emit("unlabeled", Some(("label", &label)), Some(&discriminator));
        }
        if self.kind == "issues" {
            for assignee in added(before.get("assignees"), after.get("assignees")) {
                let discriminator = Json::Str(format!("{}@{updated}", js_string(&assignee)));
                self.emit("assigned", Some(("assignee", &assignee)), Some(&discriminator));
            }
        }
        if edited {
            self.emit_at_update("edited");
        }
    }
}

/// `to` values that `from` lacks.
fn added(from: Option<&Json>, to: Option<&Json>) -> Vec<Json> {
    let had: &[Json] = from.and_then(Json::as_array).unwrap_or(&[]);
    to.and_then(Json::as_array)
        .unwrap_or(&[])
        .iter()
        .filter(|value| !had.contains(value))
        .cloned()
        .collect()
}

/// `Number(key)` for a snapshot key.
fn key_number(key: &str) -> Json {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Json::Num(0.0);
    }
    Json::Num(trimmed.parse::<f64>().unwrap_or(f64::NAN))
}

/// The events between `previous` and `page`, and the snapshot to keep. Fails
/// with `Invalid time value` when `now_ms` is not a valid date.
pub fn diff_repo_items(input: &DiffInput) -> Result<DiffResult, String> {
    let now_iso = iso_from_ms(input.now_ms)?;
    let mut events = Vec::new();
    let mut snapshot: Vec<(String, Json)> = input.previous.to_vec();
    let previous = |key: &str| input.previous.iter().find(|(k, _)| k == key).map(|(_, v)| v);

    for raw in input.page {
        let key = template(raw.get("id"));
        let before = previous(&key);
        let item = dated(raw, before, &now_iso);
        let after = snapshot_item(&item);
        set_key(&mut snapshot, &key, after.clone());
        let mut emitter =
            Emitter { kind: input.kind, repo: input.repo, item: &item, events: &mut events };
        let Some(before) = before else {
            let created = item.get("createdAt").and_then(Json::as_str);
            if created.is_some_and(|created| utf16_cmp(created, input.new_since) != Ordering::Less)
            {
                emitter.emit_new();
            }
            continue;
        };
        if before.get("updatedAt") == after.get("updatedAt")
            && before.get("state") == after.get("state")
            && before.get("headSha") == after.get("headSha")
        {
            continue;
        }
        emitter.emit_changes(before, &after);
    }

    if input.kind == "release" {
        // Releases list newest first. One missing from the page but newer
        // than the oldest one on it was deleted (older ones may just be off
        // the page).
        let mut oldest: Option<&Json> = None;
        for item in input.page {
            let created = item.get("createdAt");
            if oldest.is_none() || less(created, oldest) {
                oldest = created;
            }
        }
        let on_page: Vec<String> = input.page.iter().map(|item| template(item.get("id"))).collect();
        for (key, snap) in js_order(input.previous.to_vec()) {
            if on_page.contains(&key) || (oldest.is_some() && less(snap.get("createdAt"), oldest)) {
                continue;
            }
            snapshot.retain(|(k, _)| *k != key);
            events.push(Json::Obj(vec![
                ("event".to_owned(), Json::Str("release".to_owned())),
                ("action".to_owned(), Json::Str("deleted".to_owned())),
                ("repo".to_owned(), Json::Str(input.repo.to_owned())),
                ("number".to_owned(), key_number(&key)),
                (
                    "url".to_owned(),
                    Json::Str(format!("https://github.com/{}/releases", input.repo)),
                ),
                ("occurredAt".to_owned(), Json::Str(now_iso.clone())),
                (
                    "dedupeKey".to_owned(),
                    Json::Str(format!("{}:release:{key}:deleted:", input.repo)),
                ),
            ]));
        }
    }

    Ok(DiffResult { events, snapshot: prune(snapshot, input.now_ms)? })
}

fn prune(snapshot: Vec<(String, Json)>, now_ms: f64) -> Result<Vec<(String, Json)>, String> {
    let cutoff = Json::Str(iso_from_ms(now_ms - SNAPSHOT_RETENTION_MS)?);
    let mut kept: Vec<(String, Json)> = js_order(snapshot)
        .into_iter()
        .filter(|(_, snap)| {
            let updated = snap.get("updatedAt");
            updated.and_then(Json::as_str).is_some() && !less(updated, Some(&cutoff))
        })
        .collect();
    kept.sort_by(|(_, a), (_, b)| {
        let (a, b) = (a.get("updatedAt"), b.get("updatedAt"));
        if less(a, b) {
            Ordering::Greater
        } else if less(b, a) {
            Ordering::Less
        } else {
            Ordering::Equal
        }
    });
    kept.truncate(MAX_SNAPSHOT_ITEMS);
    Ok(js_order(kept))
}
