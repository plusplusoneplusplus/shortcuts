//! The Teams bridge's connection history: one record per attempt in the
//! `teams-attempts` collection of the shared `documents` table. Records hold
//! only fixed names, counts and times, never message content.

use super::files::count;
use crate::preferences::Val;
use crate::providers::util::{iso_from_millis, millis};
use crate::sqlite::{self, Database, Parameters, Value};

const COLLECTION: &str = "teams-attempts";
/// The history belongs to the machine, not to a workspace.
const GLOBAL: &str = "";
const MAX_EVENTS: usize = 100;
const MAX_COMPLETED: usize = 200;
const RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

const EVENTS: [&str; 10] = [
    "poll-failed",
    "inbound-observed",
    "inbound-skipped",
    "dispatch-command",
    "dispatch-queued",
    "dispatch-follow-up",
    "dispatch-failed",
    "reply-attempt",
    "reply-accepted",
    "reply-rejected",
];
const SKIP_REASONS: [&str; 5] = ["initial", "unchanged", "own", "empty", "bot"];

/// The table every documents collection shares.
const CREATE_TABLE: &str = "
    CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, workspace_id, id)
    )
";

fn text(value: &str) -> Val {
    Val::Str(value.into())
}

fn field<'v>(record: &'v Val, key: &str) -> Option<&'v str> {
    record.get(key).and_then(Val::as_str)
}

/// Appends to a record's list field.
fn push(record: &mut Val, key: &str, item: Val) {
    if let Some(Val::Arr(items)) = record.get_mut(key) {
        items.push(item);
    }
}

fn increment(record: &mut Val, key: &str) {
    let next = (count(record.get(key)).unwrap_or(0) + 1).min(MAX_SAFE_INTEGER);
    record.set(key, Val::Num(next as f64));
}

/// Attempts, newest first; each change writes only the attempt it touched.
pub struct TeamsAttempts {
    db: Database,
    attempts: Vec<Val>,
    active: Option<String>,
}

impl TeamsAttempts {
    /// Loads the history. An attempt left open by a stopped server ends now,
    /// as `interrupted`.
    pub fn open(db: Database, now: i64) -> sqlite::Result<Self> {
        db.exec(CREATE_TABLE)?;
        let rows = db
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = ? ORDER BY id",
            )
            .all(&Parameters::Positional(vec![
                Value::Text(COLLECTION.into()),
                Value::Text(GLOBAL.into()),
            ]))?;
        let mut attempts: Vec<Val> = rows
            .iter()
            .filter_map(|row| match row.get("json") {
                Some(Value::Text(json)) => Val::parse(json),
                _ => None,
            })
            .collect();
        attempts.sort_by_key(|attempt| std::cmp::Reverse(seq(attempt)));
        let mut history = Self { db, attempts, active: None };
        for index in 0..history.attempts.len() {
            if field(&history.attempts[index], "endedAt").is_none_or(str::is_empty) {
                history.attempts[index].set("endedAt", text(&iso_from_millis(now)));
                history.attempts[index].set("result", text("interrupted"));
                history.save(index, now)?;
            }
        }
        history.prune(now)?;
        Ok(history)
    }

    /// The attempts as JSON, newest first, each with its current stage.
    pub fn list(&mut self, now: i64) -> sqlite::Result<String> {
        self.prune(now)?;
        let shown = self.attempts.iter().map(describe).collect();
        Ok(Val::Arr(shown).stringify().unwrap_or_default())
    }

    /// Opens an attempt, superseding the live one, and returns its id.
    pub fn start(&mut self, now: i64) -> sqlite::Result<String> {
        if let Some(live) = self.active.clone() {
            self.finish(&live, "superseded", None, now)?;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let at = text(&iso_from_millis(now));
        let next = self.attempts.first().map_or(0, seq) + 1;
        let phase = Val::Obj(vec![("stage".into(), text("started")), ("at".into(), at.clone())]);
        let attempt = [
            ("id", text(&id)),
            ("seq", Val::Num(next as f64)),
            ("startedAt", at),
            ("phases", Val::Arr(vec![phase])),
            ("events", Val::Arr(Vec::new())),
            ("totals", Val::empty_obj()),
            ("pollSuccessCount", Val::Num(0.0)),
            ("pollDegraded", Val::Bool(false)),
            ("sendDegraded", Val::Bool(false)),
        ];
        let attempt = attempt.map(|(key, value)| (key.to_owned(), value)).to_vec();
        self.attempts.insert(0, Val::Obj(attempt));
        self.active = Some(id.clone());
        self.save(0, now)?;
        self.prune(now)?;
        Ok(id)
    }

    /// The live attempt reached `stage`. Like every change below, this does
    /// nothing unless `id` is the live attempt.
    pub fn phase(&mut self, id: &str, stage: &str, now: i64) -> sqlite::Result<()> {
        self.change(id, now, |attempt, at| {
            push(
                attempt,
                "phases",
                Val::Obj(vec![("stage".into(), text(stage)), ("at".into(), at)]),
            );
        })
    }

    pub fn finish(
        &mut self,
        id: &str,
        result: &str,
        category: Option<&str>,
        now: i64,
    ) -> sqlite::Result<()> {
        let Some(index) = self.live(id) else { return Ok(()) };
        let attempt = &mut self.attempts[index];
        attempt.set("endedAt", text(&iso_from_millis(now)));
        attempt.set("result", text(result));
        if let Some(category) = category.filter(|category| !category.is_empty()) {
            attempt.set("failureCategory", text(category));
        }
        self.active = None;
        self.save(index, now)?;
        self.prune(now)
    }

    pub fn poll(&mut self, id: &str, succeeded: bool, now: i64) -> sqlite::Result<()> {
        self.change(id, now, |attempt, at| {
            if succeeded {
                increment(attempt, "pollSuccessCount");
                if let Some(totals) = attempt.get_mut("totals") {
                    increment(totals, "poll-success");
                }
                attempt.set("lastPollSuccessAt", at);
            } else {
                append(attempt, "poll-failed", None, at);
            }
            attempt.set("pollDegraded", Val::Bool(!succeeded));
        })
    }

    pub fn send(&mut self, id: &str, accepted: bool, now: i64) -> sqlite::Result<()> {
        self.change(id, now, |attempt, at| {
            attempt.set("sendDegraded", Val::Bool(!accepted));
            if accepted {
                attempt.set("lastSendSuccessAt", at.clone());
            }
            append(attempt, if accepted { "reply-accepted" } else { "reply-rejected" }, None, at);
        })
    }

    /// Records an event; names outside the fixed lists are left out.
    pub fn event(
        &mut self,
        id: &str,
        event: &str,
        reason: Option<&str>,
        now: i64,
    ) -> sqlite::Result<()> {
        if !EVENTS.contains(&event) {
            return Ok(());
        }
        let reason =
            reason.filter(|reason| event == "inbound-skipped" && SKIP_REASONS.contains(reason));
        self.change(id, now, |attempt, at| append(attempt, event, reason, at))
    }

    fn change(
        &mut self,
        id: &str,
        now: i64,
        apply: impl FnOnce(&mut Val, Val),
    ) -> sqlite::Result<()> {
        let Some(index) = self.live(id) else { return Ok(()) };
        apply(&mut self.attempts[index], text(&iso_from_millis(now)));
        self.save(index, now)
    }

    fn live(&self, id: &str) -> Option<usize> {
        if self.active.as_deref() != Some(id) {
            return None;
        }
        self.attempts.iter().position(|attempt| field(attempt, "id") == Some(id))
    }

    /// Drops attempts past retention or beyond the completed cap, here and in
    /// the database.
    fn prune(&mut self, now: i64) -> sqlite::Result<()> {
        let cutoff = now - RETENTION_MS;
        let mut completed = 0;
        let (kept, dropped): (Vec<Val>, Vec<Val>) =
            std::mem::take(&mut self.attempts).into_iter().partition(|attempt| {
                let Some(ended) = field(attempt, "endedAt") else { return true };
                millis(ended).is_some_and(|ended| ended >= cutoff) && {
                    completed += 1;
                    completed <= MAX_COMPLETED
                }
            });
        self.attempts = kept;
        if dropped.is_empty() {
            return Ok(());
        }
        self.db.transaction(|| {
            for attempt in &dropped {
                self.db
                    .prepare("DELETE FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?")
                    .run(&Parameters::Positional(vec![
                        Value::Text(COLLECTION.into()),
                        Value::Text(GLOBAL.into()),
                        Value::Text(field(attempt, "id").unwrap_or_default().into()),
                    ]))?;
            }
            Ok(())
        })
    }

    fn save(&self, index: usize, now: i64) -> sqlite::Result<()> {
        let attempt = &self.attempts[index];
        self.db
            .prepare(
                "INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            )
            .run(&Parameters::Positional(vec![
                Value::Text(COLLECTION.into()),
                Value::Text(GLOBAL.into()),
                Value::Text(field(attempt, "id").unwrap_or_default().into()),
                Value::Text(super::files::json(attempt)),
                Value::Integer(now),
            ]))?;
        Ok(())
    }
}

/// Orders attempts even when two start in the same millisecond.
fn seq(attempt: &Val) -> u64 {
    count(attempt.get("seq")).unwrap_or(0)
}

fn append(attempt: &mut Val, event: &str, reason: Option<&str>, at: Val) {
    let category = reason.or(match event {
        "poll-failed" => Some("polling"),
        "dispatch-failed" => Some("dispatch"),
        "reply-rejected" => Some("send"),
        _ => None,
    });
    let mut entry = vec![("at".to_owned(), at), ("type".to_owned(), text(event))];
    entry.extend(category.map(|category| ("category".to_owned(), text(category))));
    if let Some(totals) = attempt.get_mut("totals") {
        increment(totals, event);
    }
    if let Some(Val::Arr(events)) = attempt.get_mut("events") {
        events.push(Val::Obj(entry));
        if events.len() > MAX_EVENTS {
            events.remove(0);
        }
    }
}

/// The attempt as clients see it: known fields only.
fn describe(attempt: &Val) -> Val {
    let items = |key: &str, keys: &[&str]| -> Val {
        let Some(Val::Arr(items)) = attempt.get(key) else { return Val::Arr(Vec::new()) };
        Val::Arr(items.iter().map(|item| pick(item, keys)).collect())
    };
    let stage = match attempt.get("phases") {
        Some(Val::Arr(phases)) => phases.last().and_then(|phase| phase.get("stage")).cloned(),
        _ => None,
    };
    let degraded = |key| attempt.get(key).is_some_and(Val::truthy);
    let mut out = pick(attempt, &["id", "startedAt"]);
    out.set("phases", items("phases", &["stage", "at"]));
    out.set("stage", stage.unwrap_or(Val::Undef));
    let optional = |out: &mut Val, key: &str| {
        if let Some(value) = attempt.get(key).filter(|value| value.truthy()) {
            out.set(key, value.clone());
        }
    };
    for key in ["endedAt", "result", "failureCategory"] {
        optional(&mut out, key);
    }
    out.set("events", items("events", &["at", "type", "category"]));
    out.set("totals", attempt.get("totals").cloned().unwrap_or_else(Val::empty_obj));
    let polls = count(attempt.get("pollSuccessCount")).unwrap_or(0);
    out.set("pollSuccessCount", Val::Num(polls as f64));
    for key in ["lastPollSuccessAt", "lastSendSuccessAt"] {
        optional(&mut out, key);
    }
    for key in ["pollDegraded", "sendDegraded"] {
        out.set(key, Val::Bool(degraded(key)));
    }
    out.set("degraded", Val::Bool(degraded("pollDegraded") || degraded("sendDegraded")));
    out
}

fn pick(value: &Val, keys: &[&str]) -> Val {
    let entries =
        keys.iter().filter_map(|key| value.get(key).map(|v| ((*key).to_owned(), v.clone())));
    Val::Obj(entries.collect())
}
