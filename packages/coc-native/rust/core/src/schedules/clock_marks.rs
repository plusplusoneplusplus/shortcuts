//! What each schedule's clock waits for, kept across restarts in the shared
//! `documents` table (`schedule-clocks`, one record per schedule), so that a
//! time that passed while CoC was not running, or while the computer slept,
//! is run late or written down as missed, and only once.
//!
//! A record is `{cron, timeZone, due, handled}`: the clock follows `cron` in
//! `timeZone` and waits for `due` (ms); `handled` is the last due time a run
//! or a missed entry was written for, in the same transaction as that row.
//! A record is written whenever a clock is set; nothing is written for a
//! schedule that is paused, has no time or was never armed, so a schedule
//! that was created, resumed or got a new time has nothing to catch up.

use std::collections::HashSet;

use crate::cron::{next_cron_time, resolve_time_zone};
use crate::sqlite::{Database, Result};
use crate::store::documents::Documents;
use crate::transcripts::json::Json;

const COLLECTION: &str = "schedule-clocks";

/// A time that passed at most this long ago (ms) runs late; an older one is
/// written down as missed.
pub const LATE_WINDOW_MS: f64 = 3_600_000.0;
/// A clock that fires later than this (ms) after its time fires late: the
/// computer slept or its clock jumped.
pub const ON_TIME_MS: f64 = 60_000.0;
/// Why a time passed without its run, when CoC was not running.
pub const NOT_RUNNING: &str = "CoC was not running";
/// Why a time passed without its run, when the computer slept.
pub const ASLEEP: &str = "The computer was asleep";

/// What a schedule's clock waited for, as last written down.
#[derive(Clone, Debug, PartialEq)]
pub struct ClockMark {
    pub cron: String,
    pub time_zone: String,
    /// The time the clock waits for, in ms.
    pub due: f64,
    /// The last due time a run or a missed entry was written for.
    pub handled: Option<f64>,
}

/// What to do about the times a clock waited for that passed meanwhile.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CatchUp {
    /// Run once now, late; the last time that passed.
    RunLate(f64),
    /// Write down one missed entry for the last time that passed.
    Missed(f64),
}

impl ClockMark {
    fn to_json(&self) -> Json {
        let mut fields = vec![
            ("cron".to_owned(), Json::Str(self.cron.clone())),
            ("timeZone".to_owned(), Json::Str(self.time_zone.clone())),
            ("due".to_owned(), Json::Num(self.due)),
        ];
        if let Some(handled) = self.handled {
            fields.push(("handled".to_owned(), Json::Num(handled)));
        }
        Json::Obj(fields)
    }

    fn from_json(text: &str) -> Option<Self> {
        let json = Json::parse(text)?;
        let number = |key: &str| match json.get(key) {
            Some(Json::Num(value)) if value.is_finite() => Some(*value),
            _ => None,
        };
        Some(Self {
            cron: json.get("cron")?.as_str()?.to_owned(),
            time_zone: json.get("timeZone")?.as_str()?.to_owned(),
            due: number("due")?,
            handled: number("handled"),
        })
    }
}

/// What to do at `now` about a clock that waited for `mark` and now follows
/// `cron` in `time_zone`: nothing when it follows another time, its time has
/// not come, or that time was handled already.
pub fn catch_up(mark: &ClockMark, cron: &str, time_zone: &str, now: f64) -> Option<CatchUp> {
    if mark.cron != cron || mark.time_zone != time_zone || mark.due > now {
        return None;
    }
    if mark.handled.is_some_and(|handled| handled >= mark.due) {
        return None;
    }
    let latest = latest_due(cron, time_zone, mark.due, now);
    Some(if now - latest <= LATE_WINDOW_MS {
        CatchUp::RunLate(latest)
    } else {
        CatchUp::Missed(latest)
    })
}

/// The last time `cron` comes due in `[from, now]`; `from` is one.
pub fn latest_due(cron: &str, time_zone: &str, from: f64, now: f64) -> f64 {
    let zone = resolve_time_zone(time_zone);
    let next = |after: f64| match next_cron_time(cron, after as i64, &zone) {
        Ok(Some(next)) if (next as f64) <= now => Some(next as f64),
        _ => None,
    };
    // Look back over ever longer spans, so that a long gap is not walked a
    // minute at a time.
    const SPANS_MS: [f64; 4] = [LATE_WINDOW_MS, 86_400_000.0, 2_678_400_000.0, 31_622_400_000.0];
    let mut latest = from;
    for span in SPANS_MS {
        let start = (now - span).max(from);
        // A moment before, so that a time right at `start` counts.
        if let Some(first) = next(start - 1.0) {
            latest = first;
            break;
        }
    }
    while let Some(later) = next(latest) {
        latest = later;
    }
    latest
}

/// The `schedule-clocks` records of one database.
pub struct ClockMarks(Documents);

impl ClockMarks {
    /// Creates the `documents` table when it is missing.
    pub fn new(database: Database) -> Result<Self> {
        Ok(Self(Documents::new(database, COLLECTION)?))
    }

    /// A workspace's records, by schedule; one that can't be read is left out.
    pub fn list(&self, workspace: &str) -> Result<Vec<(String, ClockMark)>> {
        let rows = self.0.list(workspace)?;
        let marks =
            rows.into_iter().filter_map(|(id, json)| Some((id, ClockMark::from_json(&json)?)));
        Ok(marks.collect())
    }

    pub fn get(&self, workspace: &str, schedule: &str) -> Result<Option<ClockMark>> {
        Ok(self.0.get(workspace, schedule)?.as_deref().and_then(ClockMark::from_json))
    }

    /// The clock was set for `due`. What was handled stays while the clock
    /// follows the same time.
    pub fn armed(
        &self,
        workspace: &str,
        schedule: &str,
        cron: &str,
        time_zone: &str,
        due: f64,
        now_ms: i64,
    ) -> Result<()> {
        let old = self.get(workspace, schedule)?;
        let same = old.as_ref().filter(|old| old.cron == cron && old.time_zone == time_zone);
        let mark = ClockMark {
            cron: cron.to_owned(),
            time_zone: time_zone.to_owned(),
            due,
            handled: same.and_then(|old| old.handled),
        };
        self.0.put(workspace, schedule, &mark.to_json().stringify(), now_ms)
    }

    /// A run or a missed entry was written for the due time `handled`; the
    /// clock waits for `next` now, when known. Nothing without a record.
    pub fn fired(
        &self,
        workspace: &str,
        schedule: &str,
        handled: f64,
        next: Option<f64>,
        now_ms: i64,
    ) -> Result<()> {
        let Some(mut mark) = self.get(workspace, schedule)? else { return Ok(()) };
        mark.handled = Some(mark.handled.map_or(handled, |old| old.max(handled)));
        if let Some(next) = next {
            mark.due = next;
        }
        self.0.put(workspace, schedule, &mark.to_json().stringify(), now_ms)
    }

    pub fn remove(&self, workspace: &str, schedule: &str) -> Result<()> {
        self.0.delete(workspace, schedule).map(|_| ())
    }

    /// Delete the workspace's records but those of `keep`.
    pub fn retain(&self, workspace: &str, keep: &HashSet<String>) -> Result<()> {
        for id in self.0.list_ids(workspace)? {
            if !keep.contains(&id) {
                self.0.delete(workspace, &id)?;
            }
        }
        Ok(())
    }
}
