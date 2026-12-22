//! Bookkeeping for the CoC web terminal's sessions (the PTYs themselves live
//! in [`crate::pty`] and are driven from TypeScript).
//!
//! - [`scrollback`] holds the per-session output buffer, capped at
//!   [`SCROLLBACK_MAX_BYTES`] by dropping whole chunks from the front.
//! - [`persistence`] writes `<dataDir>/repos/<workspaceId>/terminals/<id>.json`
//!   (metadata, `JSON.stringify(meta, null, 2)`) and `<id>.log` (raw
//!   scrollback), written atomically with 0700/0600 modes.
//! - [`registry`] keeps the session map in insertion order: create, output, exit,
//!   restart carry-over, closed-tombstone eviction and lazy per-workspace
//!   hydration from disk. Timestamps are passed in (`Date.now()` on the
//!   TypeScript side) so callers keep control of the clock.
//!
//! Numbers are `f64` throughout because the TypeScript stored JS numbers and
//! the on-disk JSON must read back the same.

pub mod persistence;
pub mod registry;
pub mod scrollback;

pub use persistence::{LoadedTerminalSession, PersistedTerminalMeta, TerminalPersistence};
pub use registry::{InputCheck, RestartPlan, RestartRefusal, TerminalRegistry, TerminalSession};
pub use scrollback::Scrollback;

/// Approximate scrollback cap per session (~1 MiB).
pub const SCROLLBACK_MAX_BYTES: usize = 1_048_576;
/// Safety cap on simultaneously live terminals.
pub const MAX_LIVE_SESSIONS: u32 = 100;
/// How many exited tombstones are kept before the oldest are evicted.
pub const MAX_CLOSED_SESSIONS: u32 = 50;
/// Exit code recorded for sessions ended because the server shut down.
pub const SERVER_SHUTDOWN_EXIT_CODE: f64 = -2.0;
/// Directory under `<dataDir>/repos/<workspaceId>/`.
pub const TERMINALS_DIR_NAME: &str = "terminals";
pub const DEFAULT_COLS: u32 = 80;
pub const DEFAULT_ROWS: u32 = 24;

/// Lifecycle state of a session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionStatus {
    Running,
    Exited,
}

impl SessionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            SessionStatus::Running => "running",
            SessionStatus::Exited => "exited",
        }
    }
}

/// The dim rule written into a restarted session's scrollback:
/// `\r\n\x1b[2m── restarted <Date.toISOString()> ──\x1b[0m\r\n`.
pub fn restart_separator(at_ms: f64) -> String {
    format!(
        "\r\n\x1b[2m\u{2500}\u{2500} restarted {} \u{2500}\u{2500}\x1b[0m\r\n",
        iso_string(at_ms)
    )
}

/// `new Date(ms).toISOString()` for the range `Date` can hold as a
/// four-digit or extended year.
pub fn iso_string(ms: f64) -> String {
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let rem = ms.rem_euclid(86_400_000);
    let (year, month, day) = civil_from_days(days);
    let (h, m, s, milli) = (rem / 3_600_000, rem / 60_000 % 60, rem / 1000 % 60, rem % 1000);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    format!("{year}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{milli:03}Z")
}

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 to (y, m, d).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}
