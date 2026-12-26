//! What a schedule's clock waited for, and what a time that passed meanwhile
//! becomes: a late run within the hour, one missed entry after.

use std::collections::HashSet;

use coc_native_core::schedules::clock_marks::{
    catch_up, latest_due, CatchUp, ClockMark, ClockMarks,
};
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;

/// 2026-01-01 10:00 UTC.
const TEN: f64 = 1_767_261_600_000.0;
const MINUTE: f64 = 60_000.0;
const HOUR: f64 = 60.0 * MINUTE;
const DAILY: &str = "0 10 * * *";
const TEN_MINUTES: &str = "*/10 * * * *";

fn mark(cron: &str, due: f64, handled: Option<f64>) -> ClockMark {
    ClockMark { cron: cron.to_owned(), time_zone: "UTC".to_owned(), due, handled }
}

#[test]
fn a_time_that_passed_within_the_hour_runs_late() {
    let daily = mark(DAILY, TEN, None);
    assert_eq!(catch_up(&daily, DAILY, "UTC", TEN + 2.0 * MINUTE), Some(CatchUp::RunLate(TEN)));
    assert_eq!(catch_up(&daily, DAILY, "UTC", TEN + HOUR), Some(CatchUp::RunLate(TEN)));
}

#[test]
fn an_older_time_is_missed_once() {
    let daily = mark(DAILY, TEN, None);
    assert_eq!(catch_up(&daily, DAILY, "UTC", TEN + 5.0 * HOUR), Some(CatchUp::Missed(TEN)));
    // Three days later: one entry, for the last of the three times.
    let later = TEN + 3.0 * 24.0 * HOUR;
    assert_eq!(catch_up(&daily, DAILY, "UTC", later + 2.0 * HOUR), Some(CatchUp::Missed(later)));
    assert_eq!(
        catch_up(&daily, DAILY, "UTC", later + 30.0 * MINUTE),
        Some(CatchUp::RunLate(later))
    );
}

#[test]
fn a_frequent_schedule_runs_once_for_the_last_time() {
    let often = mark(TEN_MINUTES, TEN, None);
    let hour_later = TEN + HOUR + 3.0 * MINUTE;
    assert_eq!(
        catch_up(&often, TEN_MINUTES, "UTC", hour_later),
        Some(CatchUp::RunLate(TEN + HOUR))
    );
    let five_hours = TEN + 5.0 * HOUR + 3.0 * MINUTE;
    assert_eq!(
        catch_up(&often, TEN_MINUTES, "UTC", five_hours),
        Some(CatchUp::RunLate(TEN + 5.0 * HOUR))
    );
    assert_eq!(latest_due(TEN_MINUTES, "UTC", TEN, TEN + 10.0 * MINUTE), TEN + 10.0 * MINUTE);
    assert_eq!(latest_due(TEN_MINUTES, "UTC", TEN, TEN + 9.0 * MINUTE), TEN);
}

#[test]
fn nothing_is_caught_up_that_was_handled_or_follows_another_time() {
    let now = TEN + 2.0 * MINUTE;
    assert_eq!(catch_up(&mark(DAILY, TEN, Some(TEN)), DAILY, "UTC", now), None);
    assert_eq!(catch_up(&mark(DAILY, now + MINUTE, None), DAILY, "UTC", now), None);
    assert_eq!(catch_up(&mark(DAILY, TEN, None), "0 11 * * *", "UTC", now), None);
    assert_eq!(catch_up(&mark(DAILY, TEN, None), DAILY, "Europe/Paris", now), None);
}

#[test]
fn records_keep_what_was_handled_while_the_time_stays() {
    let database = Database::open(":memory:", false).unwrap();
    let marks = ClockMarks::new(database.clone()).unwrap();
    // Nothing is written for a clock that was never set.
    marks.fired("ws", "a", TEN, None, 1).unwrap();
    assert_eq!(marks.get("ws", "a").unwrap(), None);

    marks.armed("ws", "a", DAILY, "UTC", TEN, 1).unwrap();
    marks.fired("ws", "a", TEN, Some(TEN + 24.0 * HOUR), 2).unwrap();
    let fired = mark(DAILY, TEN + 24.0 * HOUR, Some(TEN));
    assert_eq!(marks.get("ws", "a").unwrap(), Some(fired));
    // An older time never goes back.
    marks.fired("ws", "a", TEN - HOUR, None, 3).unwrap();
    assert_eq!(marks.get("ws", "a").unwrap().unwrap().handled, Some(TEN));

    marks.armed("ws", "a", DAILY, "UTC", TEN + 24.0 * HOUR, 4).unwrap();
    assert_eq!(marks.get("ws", "a").unwrap().unwrap().handled, Some(TEN));
    marks.armed("ws", "a", "0 11 * * *", "UTC", TEN + 25.0 * HOUR, 5).unwrap();
    assert_eq!(marks.get("ws", "a").unwrap().unwrap().handled, None);

    marks.armed("ws", "b", DAILY, "UTC", TEN, 6).unwrap();
    Documents::new(database, "schedule-clocks").unwrap().put("ws", "c", "{", 7).unwrap();
    let listed: Vec<String> = marks.list("ws").unwrap().into_iter().map(|(id, _)| id).collect();
    assert_eq!(listed, ["a", "b"]);
    marks.retain("ws", &HashSet::from(["b".to_owned()])).unwrap();
    assert_eq!(marks.list("ws").unwrap(), [("b".to_owned(), mark(DAILY, TEN, None))]);
    marks.remove("ws", "b").unwrap();
    assert!(marks.list("ws").unwrap().is_empty());
}
