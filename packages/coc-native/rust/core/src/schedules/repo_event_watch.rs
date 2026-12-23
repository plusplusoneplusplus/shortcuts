//! What the repo-event poller decides between two reads: which workspaces to
//! poll, what a list page changes, and whether an event fires a schedule or is
//! skipped, with the reason.
//!
//! Ported from coc's `repo-event-poller.ts`; the timer, the HTTP calls, the
//! store and the firing itself stay there.
//!
//! - The first read of a list (or one not read for 10 minutes) only records a
//!   baseline, so enabling a trigger never replays old activity.
//! - A schedule only sees events that happened after its triggers were set.
//! - Loop guard: while a run fired for a PR or issue is going, and for two
//!   minutes after, further events on that item are skipped for that schedule,
//!   so a "fix on synchronize" automation cannot trigger itself.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::iso_from_ms;
use super::repo_event_diff::{diff_repo_items, DiffInput, SNAPSHOT_RETENTION_MS};
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::shared_helpers;
use crate::transcripts::json::Json;

/// A list not read for this long is read as a new baseline instead of diffed.
pub const REBASELINE_AFTER_MS: f64 = 10.0 * 60_000.0;
/// How long after a run ends its item stays guarded.
pub const LOOP_GUARD_COOLDOWN_MS: f64 = 2.0 * 60_000.0;
/// Later than every timestamp: no item missing from the snapshot is new.
const NEVER: &str = "\u{FFFF}";

// ============================================================================
// Lists
// ============================================================================

/// Whether a list must be read afresh: never read, or not read recently.
pub fn is_stale(cursor: &Js, now_ms: f64) -> bool {
    !cursor.truthy()
        || now_ms - date_parse(&cursor.prop("lastPolledAt").js_string()) > REBASELINE_AFTER_MS
}

/// The stored cursor after a read, and the new events, oldest first:
/// `{ cursor, events }`. `page` is an `ok` or `not-modified` answer of
/// [`super::repo_items::page`].
pub fn advance(kind: &str, repo: &str, cursor: &Js, page: &Js, now_ms: f64) -> Result<Js, String> {
    let now = Js::Str(iso_from_ms(now_ms)?);
    let answer = |cursor: Js, events: Vec<Js>| {
        Js::obj(vec![("cursor", cursor), ("events", Js::Arr(events))])
    };
    if page.prop("status") == Js::str("not-modified") {
        return Ok(answer(cursor.spread(vec![("lastPolledAt", now)]), Vec::new()));
    }
    let stale = is_stale(cursor, now_ms);
    let retention_start = iso_from_ms(now_ms - SNAPSHOT_RETENTION_MS)?;
    let baseline_at = cursor.prop("baselineAt").js_string();
    let new_since = match stale {
        true => NEVER,
        false if baseline_at > retention_start => &baseline_at,
        false => &retention_start,
    };
    let previous = if stale { Js::Undef } else { cursor.prop("items") };
    let previous = match json(&previous) {
        Some(Json::Obj(items)) => items,
        _ => Vec::new(),
    };
    let items = match json(&page.prop("items")) {
        Some(Json::Arr(items)) => items,
        _ => Vec::new(),
    };
    let diff = diff_repo_items(&DiffInput {
        kind,
        repo,
        previous: &previous,
        page: &items,
        new_since,
        now_ms,
    })?;
    let snapshot = js(&Json::Obj(diff.snapshot));
    let etag = page.prop("etag");
    if stale {
        let baseline = Js::obj(vec![
            ("etag", etag),
            ("baselineAt", now.clone()),
            ("lastPolledAt", now),
            ("items", snapshot),
        ]);
        return Ok(answer(baseline, Vec::new()));
    }
    let mut events: Vec<Js> = diff.events.iter().map(js).collect();
    events.sort_by_cached_key(|event| event.prop("occurredAt").js_string());
    Ok(answer(
        cursor.spread(vec![("etag", etag), ("lastPolledAt", now), ("items", snapshot)]),
        events,
    ))
}

fn json(value: &Js) -> Option<Json> {
    Json::parse(&value.stringify()?)
}

fn js(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or(Js::Undef)
}

// ============================================================================
// Delivery
// ============================================================================

struct Armed {
    signature: String,
    at: f64,
}

#[derive(Default)]
struct Guard {
    in_flight: u32,
    until: f64,
}

/// What the poller remembers between passes. Lost on restart, on purpose:
/// receipts in the store are what stops an event from firing twice.
#[derive(Default)]
pub struct RepoEventWatch {
    /// Per schedule: its event triggers and when they were first seen.
    armed: HashMap<String, Armed>,
    guards: HashMap<String, Guard>,
    polled: Vec<String>,
    started: bool,
}

fn schedule_key(repo_id: &str, schedule_id: &str) -> String {
    format!("{repo_id}|{schedule_id}")
}

fn shared(op: &str, args: Vec<Value>) -> Result<Value, String> {
    shared_helpers::call(op, &Value::Array(args))
}

fn value(js: &Js) -> Value {
    js.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

/// The text of a shared helper's UTF-16 answer.
fn units(answer: &Value) -> Option<String> {
    let units: Vec<u16> =
        answer.as_array()?.iter().map(|unit| unit.as_u64().unwrap_or(0xFFFD) as u16).collect();
    Some(String::from_utf16_lossy(&units))
}

impl RepoEventWatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts a pass over every schedule (`{ repoId, id, status, events }`).
    /// Answers `{ repos: [{ repoId, schedules }], dropped }`: the workspaces to
    /// poll with the positions of their schedules, and those no longer polled.
    pub fn begin(&mut self, schedules: &Js, now_ms: f64) -> Js {
        let schedules = match schedules {
            Js::Arr(schedules) => schedules.as_slice(),
            _ => &[],
        };
        let mut repos: Vec<(String, Vec<Js>)> = Vec::new();
        let mut seen = HashSet::new();
        for (index, schedule) in schedules.iter().enumerate() {
            let events = schedule.prop("events");
            let watching = matches!(&events, Js::Arr(events) if !events.is_empty());
            if schedule.prop("status") != Js::str("active") || !watching {
                continue;
            }
            let repo_id = schedule.prop("repoId").js_string();
            let key = schedule_key(&repo_id, &schedule.prop("id").js_string());
            let signature = events.to_json();
            if self.armed.get(&key).is_none_or(|armed| armed.signature != signature) {
                // Schedules present at startup keep catching up from the stored
                // cursor; ones set up later only see events from now on.
                let at = if self.started { now_ms } else { 0.0 };
                self.armed.insert(key.clone(), Armed { signature, at });
            }
            seen.insert(key);
            let position = Js::Num(index as f64);
            match repos.iter_mut().find(|(id, _)| *id == repo_id) {
                Some((_, positions)) => positions.push(position),
                None => repos.push((repo_id, vec![position])),
            }
        }
        self.armed.retain(|key, _| seen.contains(key));
        self.started = true;
        let polled = repos.iter().map(|(id, _)| id.clone()).collect();
        let dropped = std::mem::replace(&mut self.polled, polled)
            .into_iter()
            .filter(|id| !self.polled.contains(id))
            .map(Js::Str)
            .collect();
        let repos = repos
            .into_iter()
            .map(|(id, positions)| {
                Js::obj(vec![("repoId", Js::Str(id)), ("schedules", Js::Arr(positions))])
            })
            .collect();
        Js::obj(vec![("repos", Js::Arr(repos)), ("dropped", Js::Arr(dropped))])
    }

    /// What to do with `event` for one schedule: `undefined` when it does not
    /// watch it, `{ skip }` with the record to log, or `{ fire: { text,
    /// summary }, guard? }`. A returned guard is held until [`Self::release`].
    pub fn deliver(
        &mut self,
        repo_id: &str,
        schedule: &Js,
        event: &Js,
        has_receipt: bool,
        now_ms: f64,
    ) -> Result<Js, String> {
        let schedule_id = schedule.prop("id").js_string();
        let key = schedule_key(repo_id, &schedule_id);
        let events = schedule.prop("events");
        let triggers: Vec<&Js> = match &events {
            Js::Arr(triggers) => triggers.iter().filter(|t| watches(t, event)).collect(),
            _ => Vec::new(),
        };
        let armed_at = self.armed.get(&key).map_or(0.0, |armed| armed.at);
        let occurred = date_parse(&event.prop("occurredAt").js_string());
        if triggers.is_empty() || occurred < armed_at {
            return Ok(Js::Undef);
        }
        let mut matched = false;
        for trigger in triggers {
            let answer = shared("matchesRepoEventTrigger", vec![value(trigger), value(event)])?;
            matched = matched || answer == Value::Bool(true);
        }
        let item = units(&shared("repoEventItemKey", vec![value(event)])?);
        let guard = item.map(|item| format!("{key}|{item}"));
        let reason = if !matched {
            Some("filtered")
        } else if has_receipt {
            Some("duplicate")
        } else if guard.as_ref().is_some_and(|guard| self.is_guarded(guard, now_ms)) {
            Some("loop-guard")
        } else {
            None
        };
        if let Some(reason) = reason {
            return Ok(Js::obj(vec![("skip", skip_record(event, reason, now_ms)?)]));
        }
        if let Some(guard) = &guard {
            self.guards.entry(guard.clone()).or_default().in_flight += 1;
        }
        let mut payload = event.clone();
        payload.remove("dedupeKey");
        Ok(Js::obj(vec![
            (
                "fire",
                Js::obj(vec![
                    ("text", Js::Str(payload.to_pretty_json().unwrap_or_default())),
                    ("summary", Js::Str(summary(event)?)),
                ]),
            ),
            ("guard", Js::opt_str(guard.as_deref())),
        ]))
    }

    fn is_guarded(&mut self, key: &str, now_ms: f64) -> bool {
        let guarded =
            self.guards.get(key).is_some_and(|guard| guard.in_flight > 0 || guard.until > now_ms);
        if !guarded {
            self.guards.remove(key);
        }
        guarded
    }

    /// A fire finished (`cooldown`) or never started.
    pub fn release(&mut self, key: &str, cooldown: bool, now_ms: f64) {
        let Some(guard) = self.guards.get_mut(key) else { return };
        guard.in_flight = guard.in_flight.saturating_sub(1);
        if cooldown {
            guard.until = now_ms + LOOP_GUARD_COOLDOWN_MS;
        }
        if guard.in_flight == 0 && guard.until <= now_ms {
            self.guards.remove(key);
        }
    }
}

/// Whether the trigger names this event's kind and action (filters aside).
fn watches(trigger: &Js, event: &Js) -> bool {
    trigger.prop("event") == event.prop("event")
        && match trigger.prop("actions") {
            Js::Arr(actions) => actions.contains(&event.prop("action")),
            _ => true,
        }
}

fn summary(event: &Js) -> Result<String, String> {
    Ok(units(&shared("summarizeRepoEvent", vec![value(event)])?).unwrap_or_default())
}

/// The log entry of an event that started no run.
pub fn skip_record(event: &Js, reason: &str, now_ms: f64) -> Result<Js, String> {
    Ok(Js::obj(vec![
        ("at", Js::Str(iso_from_ms(now_ms)?)),
        ("event", event.prop("event")),
        ("action", event.prop("action")),
        ("summary", Js::Str(summary(event)?)),
        ("url", event.prop("url")),
        ("reason", Js::str(reason)),
    ]))
}
