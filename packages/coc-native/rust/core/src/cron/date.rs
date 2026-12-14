//! `nextCronTime`'s walk, replayed with ECMAScript `Date` local-time rules.
//!
//! Each TypeScript setter call is one [`JsDate`] method below, in the same
//! order, because every setter round-trips through local time and the
//! round-trip itself moves the instant in a DST gap or fold.

use jiff::civil::DateTime;
use jiff::tz::{AmbiguousOffset, TimeZone};
use jiff::Timestamp;

use super::parse::CronFields;
use super::CronError;

const MS_PER_MINUTE: i64 = 60_000;
const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;

/// Days from 1970-01-01 to `year-month-01` (`month` 1-based), proleptic
/// Gregorian.
fn days_from_civil(year: i64, month: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `(year, month 0-based, date)` of a day count.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let date = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month - 1, date)
}

/// ECMAScript `MakeDay(year, month, date)`: months overflow into years.
fn make_day(year: i64, month: i64, date: i64) -> i64 {
    let year = year + month.div_euclid(12);
    days_from_civil(year, month.rem_euclid(12) + 1) + date - 1
}

/// Local wall-clock fields of an instant.
struct Local {
    ms: i64,
}

impl Local {
    fn day(&self) -> i64 {
        self.ms.div_euclid(MS_PER_DAY)
    }
    fn time_in_day(&self) -> i64 {
        self.ms.rem_euclid(MS_PER_DAY)
    }
    fn ymd(&self) -> (i64, i64, i64) {
        civil_from_days(self.day())
    }
    fn hours(&self) -> i64 {
        self.time_in_day() / MS_PER_HOUR
    }
    fn minutes(&self) -> i64 {
        self.time_in_day() / MS_PER_MINUTE % 60
    }
    fn seconds_and_ms(&self) -> i64 {
        self.time_in_day() % MS_PER_MINUTE
    }
    fn weekday(&self) -> i64 {
        // 1970-01-01 was a Thursday.
        (self.day() + 4).rem_euclid(7)
    }
}

struct JsDate<'a> {
    t: i64,
    tz: &'a TimeZone,
}

impl JsDate<'_> {
    fn local(&self) -> Result<Local, CronError> {
        let ts = Timestamp::from_millisecond(self.t).map_err(|_| CronError::OutOfRange)?;
        let offset = i64::from(self.tz.to_offset(ts).seconds()) * 1000;
        Ok(Local { ms: self.t + offset })
    }

    /// ECMAScript `UTC(t)`: a skipped wall time takes the offset in force
    /// before the transition, a repeated one its earlier instant.
    fn set_local(&mut self, local_ms: i64) -> Result<(), CronError> {
        let (year, month0, date) = civil_from_days(local_ms.div_euclid(MS_PER_DAY));
        let in_day = local_ms.rem_euclid(MS_PER_DAY);
        let civil = DateTime::new(
            i16::try_from(year).map_err(|_| CronError::OutOfRange)?,
            (month0 + 1) as i8,
            date as i8,
            (in_day / MS_PER_HOUR) as i8,
            (in_day / MS_PER_MINUTE % 60) as i8,
            (in_day / 1000 % 60) as i8,
            (in_day % 1000 * 1_000_000) as i32,
        )
        .map_err(|_| CronError::OutOfRange)?;
        let offset = match self.tz.to_ambiguous_timestamp(civil).offset() {
            AmbiguousOffset::Unambiguous { offset } => offset,
            AmbiguousOffset::Gap { before, .. } | AmbiguousOffset::Fold { before, .. } => before,
        };
        self.t = local_ms - i64::from(offset.seconds()) * 1000;
        Ok(())
    }

    /// `setSeconds(0, 0)`.
    fn clear_seconds(&mut self) -> Result<(), CronError> {
        let local = self.local()?;
        self.set_local(local.ms - local.seconds_and_ms())
    }

    /// `setMinutes(getMinutes() + 1)` (seconds kept) and
    /// `setMinutes(getMinutes() + 1, 0, 0)` (`keep_seconds = false`).
    fn next_minute(&mut self, keep_seconds: bool) -> Result<(), CronError> {
        let local = self.local()?;
        let seconds = if keep_seconds { local.seconds_and_ms() } else { 0 };
        let time = local.hours() * MS_PER_HOUR + (local.minutes() + 1) * MS_PER_MINUTE + seconds;
        self.set_local(local.day() * MS_PER_DAY + time)
    }

    /// `setHours(hours, 0, 0, 0)`.
    fn set_hours(&mut self, hours: i64) -> Result<(), CronError> {
        let local = self.local()?;
        self.set_local(local.day() * MS_PER_DAY + hours * MS_PER_HOUR)
    }

    /// `setDate(getDate() + 1)`.
    fn next_date(&mut self) -> Result<(), CronError> {
        let local = self.local()?;
        let (year, month0, date) = local.ymd();
        self.set_local(make_day(year, month0, date + 1) * MS_PER_DAY + local.time_in_day())
    }

    /// `setMonth(getMonth() + 1, 1)`.
    fn next_month(&mut self) -> Result<(), CronError> {
        let local = self.local()?;
        let (year, month0, _) = local.ymd();
        self.set_local(make_day(year, month0 + 1, 1) * MS_PER_DAY + local.time_in_day())
    }
}

pub(super) fn next_after(
    fields: &CronFields,
    after_ms: i64,
    tz: &TimeZone,
) -> Result<Option<i64>, CronError> {
    let limit = after_ms + 366 * MS_PER_DAY;
    let mut candidate = JsDate { t: after_ms, tz };
    candidate.clear_seconds()?;
    candidate.next_minute(true)?;

    while candidate.t < limit {
        let local = candidate.local()?;
        let (_, month0, date) = local.ymd();
        if !CronFields::has(fields.months, month0 + 1) {
            candidate.next_month()?;
            candidate.set_hours(0)?;
            continue;
        }
        if !CronFields::has(fields.days_of_month, date)
            || !CronFields::has(fields.days_of_week, local.weekday())
        {
            candidate.next_date()?;
            candidate.set_hours(0)?;
            continue;
        }
        if !CronFields::has(fields.hours, local.hours()) {
            candidate.set_hours(local.hours() + 1)?;
            continue;
        }
        if !CronFields::has(fields.minutes, local.minutes()) {
            candidate.next_minute(false)?;
            continue;
        }
        return Ok(Some(candidate.t));
    }
    Ok(None)
}
