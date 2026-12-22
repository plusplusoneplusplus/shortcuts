//! Reading git's answers for the notes repository, with the JavaScript
//! string rules the TypeScript parsers had.

use super::{DiffFile, FileVersion, LogEntry};
use crate::transcripts::turns::{is_js_space, js_trim};

/// JavaScript line terminators (what `.` and `^`/`$` with `m` stop at).
fn is_line_terminator(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// `parseInt(s, 10)`: leading whitespace, a sign, then digits; NaN if none.
fn parse_int(s: &str) -> f64 {
    let s = s.trim_start_matches(is_js_space);
    let (negative, rest) = match s.as_bytes().first() {
        Some(b'-') => (true, &s[1..]),
        Some(b'+') => (false, &s[1..]),
        _ => (false, s),
    };
    let digits: &str = &rest[..rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len())];
    if digits.is_empty() {
        return f64::NAN;
    }
    let n: f64 = digits.parse().unwrap_or(f64::NAN);
    if negative {
        -n
    } else {
        n
    }
}

/// `rev-list --left-right --count` output as `(behind, ahead)`, each 0 when
/// it does not read as a number.
pub(super) fn parse_left_right(counts: &str) -> (f64, f64) {
    let trimmed = js_trim(counts);
    let mut fields = trimmed.split(is_js_space).filter(|f| !f.is_empty());
    let mut next = || fields.next().map(parse_int).filter(|n| n.is_finite()).unwrap_or(0.0);
    let behind = next();
    let ahead = next();
    (behind, ahead)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `line.substring(n)` for ASCII-led lines (falls back to char counting).
fn substring_from(line: &str, n: usize) -> &str {
    match line.char_indices().nth(n) {
        Some((i, _)) => &line[i..],
        None => "",
    }
}

/// `git status --porcelain=v1` as (staged, unstaged, untracked).
pub fn parse_status(output: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut untracked = Vec::new();
    if js_trim(output).is_empty() {
        return (staged, unstaged, untracked);
    }
    for line in output.split('\n') {
        if line.is_empty() || utf16_len(line) < 3 {
            continue;
        }
        let mut chars = line.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let file_path = substring_from(line, 3).to_owned();
        if x == '?' && y == '?' {
            untracked.push(file_path);
        } else {
            if x != ' ' && x != '?' {
                staged.push(file_path.clone());
            }
            if y != ' ' {
                unstaged.push(file_path);
            }
        }
    }
    (staged, unstaged, untracked)
}

/// `/(\d+)\s+file/` over one line: the digits, parsed.
fn files_changed(line: &str) -> Option<f64> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        let rest = &line[i..];
        let after_space = rest.trim_start_matches(is_js_space);
        if after_space.len() < rest.len() && after_space.starts_with("file") {
            return Some(parse_int(&line[start..i]));
        }
    }
    None
}

/// The combined `--format=%H%x00%h%x00%s%x00%aI` + `--shortstat` log.
pub fn parse_log_output(output: &str) -> Vec<LogEntry> {
    let lines: Vec<&str> = output.split('\n').collect();
    let mut entries = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if !line.contains('\0') {
            continue;
        }
        let parts: Vec<&str> = line.split('\0').collect();
        if parts.len() < 4 {
            continue;
        }
        let end = (i + 4).min(lines.len());
        let files = lines[i + 1..end].iter().find_map(|l| files_changed(l)).unwrap_or(0.0);
        entries.push(LogEntry {
            hash: parts[0].to_owned(),
            short_hash: parts[1].to_owned(),
            message: parts[2].to_owned(),
            date: parts[3].to_owned(),
            files_changed: files,
        });
    }
    entries
}

/// `git log --follow` lines for one file.
pub fn parse_file_log(output: &str) -> Vec<FileVersion> {
    output
        .split('\n')
        .filter(|line| line.contains('\0'))
        .filter_map(|line| {
            let parts: Vec<&str> = line.split('\0').collect();
            if parts.len() < 4 {
                return None;
            }
            let message = js_trim(parts[2]);
            Some(FileVersion {
                hash: js_trim(parts[0]).to_owned(),
                short_hash: js_trim(parts[1]).to_owned(),
                message: message.to_owned(),
                date: js_trim(parts[3]).to_owned(),
                is_named_checkpoint: message.starts_with("[v] "),
            })
        })
        .collect()
}

/// `rawDiff.split(/^(?=diff --git )/m)`: pieces starting at each line start
/// that begins `diff --git `.
fn split_file_diffs(raw: &str) -> Vec<&str> {
    let mut starts = vec![0];
    for (i, c) in raw.char_indices() {
        let next = i + c.len_utf8();
        if is_line_terminator(c) && next < raw.len() && raw[next..].starts_with("diff --git ") {
            starts.push(next);
        }
    }
    starts.push(raw.len());
    starts.dedup();
    starts.windows(2).map(|w| &raw[w[0]..w[1]]).collect()
}

/// `/^diff --git a\/(.+?) b\/(.+)/`: the second path.
fn header_path(file_diff: &str) -> Option<&str> {
    let line_end = file_diff.find(is_line_terminator).unwrap_or(file_diff.len());
    let rest = file_diff[..line_end].strip_prefix("diff --git a/")?;
    // Lazy first group: the earliest " b/" after at least one character,
    // followed by at least one character.
    let mut chars = rest.char_indices();
    chars.next()?;
    for (i, _) in chars {
        if rest[i..].starts_with(" b/") && rest.len() > i + 3 {
            return Some(&rest[i + 3..]);
        }
    }
    None
}

/// Raw diff text and `--name-status` output into per-file entries: files with
/// a patch in diff order, then name-status files without one.
pub fn parse_diff_output(raw_diff: &str, name_status: &str) -> Vec<DiffFile> {
    let mut status_map: Vec<(String, String)> = Vec::new();
    if !js_trim(name_status).is_empty() {
        for line in name_status.split('\n') {
            if js_trim(line).is_empty() {
                continue;
            }
            let status = line.chars().next().map(String::from).unwrap_or_default();
            let path = js_trim(substring_from(line, 1));
            if path.is_empty() {
                continue;
            }
            match status_map.iter_mut().find(|(p, _)| p == path) {
                Some(entry) => entry.1 = status,
                None => status_map.push((path.to_owned(), status)),
            }
        }
    }

    let mut files: Vec<DiffFile> = Vec::new();
    if !js_trim(raw_diff).is_empty() {
        for file_diff in split_file_diffs(raw_diff) {
            if js_trim(file_diff).is_empty() {
                continue;
            }
            let Some(path) = header_path(file_diff) else {
                continue;
            };
            let status = status_map
                .iter()
                .find(|(p, _)| p == path)
                .map(|(_, s)| s.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "M".to_owned());
            files.push(DiffFile { path: path.to_owned(), status, diff: file_diff.to_owned() });
        }
    }

    for (path, status) in status_map {
        if !files.iter().any(|f| f.path == path) {
            files.push(DiffFile { path, status, diff: String::new() });
        }
    }
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_is_lazy() {
        assert_eq!(header_path("diff --git a/x b/y b/z\n"), Some("y b/z"));
        assert_eq!(header_path("diff --git a/ b/y"), None);
        assert_eq!(header_path("diff --git a/x b/"), None);
    }

    #[test]
    fn shortstat_digits() {
        assert_eq!(files_changed(" 3 files changed, 2 insertions(+)"), Some(3.0));
        assert_eq!(files_changed(" 1 file changed"), Some(1.0));
        assert_eq!(files_changed("12 insertions"), None);
    }

    #[test]
    fn left_right_counts() {
        assert_eq!(parse_left_right("2\t5"), (2.0, 5.0));
        assert_eq!(parse_left_right("7"), (7.0, 0.0));
        assert_eq!(parse_left_right(""), (0.0, 0.0));
    }

    #[test]
    fn diff_pieces_split_at_headers() {
        let raw = "diff --git a/a b/a\n+x\ndiff --git a/b b/b\n+y";
        let files = parse_diff_output(raw, "M\ta\nA\tb\nD\tc");
        let got: Vec<_> = files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(got, vec![("a", "M"), ("b", "A"), ("c", "D")]);
        assert_eq!(files[0].diff, "diff --git a/a b/a\n+x\n");
    }
}
