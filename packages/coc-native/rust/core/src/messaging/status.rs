//! Status replies of the bridges: provider quota, local Git status, and chat
//! compaction.

use super::js;
use crate::repo_groups::values::date_parse;

/// One quota window of a provider.
#[derive(Clone, Debug, Default)]
pub struct QuotaWindow {
    pub kind: String,
    pub unlimited: bool,
    /// Fraction left, 0 to 1; anything not finite is unknown.
    pub remaining: Option<f64>,
    pub reset_date: Option<String>,
}

/// One provider's quota.
#[derive(Clone, Debug, Default)]
pub struct ProviderQuota {
    pub id: String,
    pub failed: bool,
    pub windows: Vec<QuotaWindow>,
}

/// `five_hour` and `seven_day` shortened, behind any limit id: Codex prefixes
/// window names with one, and it tells them apart.
fn window_label(kind: &str) -> String {
    for (name, short) in [("five_hour", "5h"), ("seven_day", "7d")] {
        if let Some(prefix) = kind.strip_suffix(name) {
            if prefix.is_empty() || prefix.ends_with('_') {
                return format!("{prefix}{short}");
            }
        }
    }
    kind.to_owned()
}

/// How long until `ms`, in its largest unit that is still telling; `None` once
/// it has passed. A chat app can't show a time in its reader's time zone.
fn time_until(ms: f64, now_ms: f64) -> Option<String> {
    let minutes = Some(((ms - now_ms) / 60_000.0).ceil()).filter(|minutes| *minutes > 0.0)?;
    Some(match minutes {
        _ if minutes < 60.0 => format!("{minutes}m"),
        _ if minutes < 48.0 * 60.0 => format!("{}h", (minutes / 60.0).round()),
        _ => format!("{}d", (minutes / 1440.0).round()),
    })
}

fn window_text(window: &QuotaWindow, now_ms: f64) -> String {
    let remaining = match window.remaining.filter(|value| value.is_finite()) {
        Some(value) => format!("{}% left", (value * 100.0 + 0.5).floor().clamp(0.0, 100.0)),
        None => "remaining unknown".into(),
    };
    let reset = window
        .reset_date
        .as_deref()
        .map(date_parse)
        .and_then(|ms| time_until(ms, now_ms))
        .map_or_else(String::new, |left| format!(", resets in {left}"));
    format!("{remaining} ({}{reset})", window_label(&window.kind))
}

/// The `quota` reply: one line per provider, without error details.
pub fn quota_reply(providers: &[ProviderQuota], now_ms: f64) -> String {
    if providers.is_empty() {
        return "Quota data is unavailable.".into();
    }
    let line = |provider: &ProviderQuota| {
        let limited: Vec<String> = provider
            .windows
            .iter()
            .filter(|w| !w.unlimited)
            .map(|w| window_text(w, now_ms))
            .collect();
        let text = if provider.failed {
            "unavailable".into()
        } else if !limited.is_empty() {
            limited.join("; ")
        } else if provider.windows.is_empty() {
            "no quota data".into()
        } else {
            "unlimited".into()
        };
        format!("{}: {text}", provider.id)
    };
    providers.iter().map(line).collect::<Vec<_>>().join("\n")
}

/// Changes and conflicts read from the two porcelain formats.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct GitChanges {
    /// Porcelain v1 lines for the ordinary parser: unmerged files left out,
    /// and type changes shown as modifications, which that parser counts.
    pub ordinary: String,
    pub conflicts: u32,
    /// Whether the upstream exists, so ahead counts mean something.
    pub tracking: bool,
}

/// Split `git status` output (`--porcelain=v2 --branch`, and `--porcelain`).
/// Porcelain v1's parser takes `AA` and `DD` for ordinary changes, so conflicts
/// are counted from v2, which reports one `u` line per file.
pub fn git_changes(v2: &str, v1: &str) -> GitChanges {
    const UNMERGED: [&str; 7] = ["DD ", "AU ", "UD ", "UA ", "DU ", "AA ", "UU "];
    let ordinary: Vec<String> = v1
        .split('\n')
        .filter(|line| !UNMERGED.iter().any(|code| line.starts_with(code)))
        .map(|line| {
            let letter = |(index, c)| if index < 2 && c == 'T' { 'M' } else { c };
            line.chars().enumerate().map(letter).collect()
        })
        .collect();
    GitChanges {
        ordinary: ordinary.join("\n"),
        conflicts: v2.split('\n').filter(|line| line.starts_with("u ")).count() as u32,
        tracking: v2.split('\n').any(|line| line.starts_with("# branch.ab ")),
    }
}

/// Counts of one repo's status.
#[derive(Clone, Copy, Debug, Default)]
pub struct GitCounts {
    pub staged: u32,
    pub unstaged: u32,
    pub untracked: u32,
    pub conflicts: u32,
    /// Commits ahead of a usable upstream.
    pub ahead: Option<f64>,
}

/// `clean`, or the nonzero counts, then a positive ahead count.
pub fn git_summary(counts: &GitCounts) -> String {
    let conflicts = if counts.conflicts == 1 { "conflict" } else { "conflicts" };
    let parts: Vec<String> = [
        (counts.staged, "staged"),
        (counts.unstaged, "unstaged"),
        (counts.untracked, "untracked"),
        (counts.conflicts, conflicts),
    ]
    .into_iter()
    .filter(|(count, _)| *count > 0)
    .map(|(count, name)| format!("{count} {name}"))
    .collect();
    let summary = if parts.is_empty() { "clean".into() } else { parts.join(", ") };
    match counts.ahead.filter(|ahead| *ahead > 0.0 && ahead.fract() == 0.0) {
        Some(ahead) => format!("{summary}, {ahead} ahead"),
        None => summary,
    }
}

/// Why a repo's status could not be read, without the error itself.
pub fn git_failure(message: &str) -> &'static str {
    let message = message.to_ascii_lowercase();
    let has = |text: &str| message.contains(text);
    if has("not a git repository") {
        "not a Git repository"
    } else if ["enoent", "does not exist", "cannot change", "cannot chdir", "no such file"]
        .into_iter()
        .any(has)
    {
        "repository unavailable"
    } else {
        "status failed"
    }
}

/// The `git status` reply for `repos` repos and their lines.
pub fn git_reply(repos: u32, lines: &[String]) -> String {
    let body = if lines.is_empty() {
        "No accessible local repos registered.".into()
    } else {
        lines.join("\n")
    };
    format!("Git status - local repos ({repos})\n\n{body}")
}

/// What a `compact` command did.
#[derive(Clone, Copy, Debug)]
pub enum Compaction {
    /// Handed to the queue; `true` when it was already running.
    Queued(bool),
    /// Done, with the context size before and after when both are known.
    Done(Option<(f64, f64)>),
}

fn tokens(value: f64) -> String {
    if value >= 1000.0 {
        format!("{}k", (value / 1000.0 + 0.5).floor())
    } else {
        value.to_string()
    }
}

/// The `compact` reply; `title` is already escaped for the chat.
pub fn compact_reply(title: &str, outcome: Compaction) -> String {
    match outcome {
        Compaction::Queued(running) => {
            let state = if running { "already running" } else { "queued" };
            format!("🗜️ Compaction {state} for \"{title}\". Completion will be reported here.")
        }
        Compaction::Done(Some((before, after))) => format!(
            "🗜️ Compacted \"{title}\" — context {} → {} tokens",
            tokens(before),
            tokens(after)
        ),
        Compaction::Done(None) => format!("🗜️ Compacted \"{title}\""),
    }
}

/// `text.slice(0, limit)` in UTF-16 code units.
pub(super) fn slice(text: &str, limit: usize) -> String {
    let units = js::units(text);
    js::string(&units[..units.len().min(limit)])
}

#[cfg(test)]
mod tests {
    use super::time_until;

    #[test]
    fn a_reset_is_told_as_the_time_left() {
        let left = |minutes: f64| time_until(minutes * 60_000.0, 0.0);
        assert_eq!(left(0.0), None);
        assert_eq!(left(0.5).as_deref(), Some("1m"));
        assert_eq!(left(59.0).as_deref(), Some("59m"));
        assert_eq!(left(60.0).as_deref(), Some("1h"));
        assert_eq!(left(47.0 * 60.0).as_deref(), Some("47h"));
        assert_eq!(left(72.0 * 60.0).as_deref(), Some("3d"));
        assert_eq!(left(f64::NAN), None);
    }
}
