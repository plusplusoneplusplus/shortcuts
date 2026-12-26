//! Reading git's answers for the notes repository, with the JavaScript
//! string rules the TypeScript parsers had.

use super::{DiffFile, FileVersion, LogEntry};
use crate::git::status::{parse_name_status_z, parse_porcelain, ChangeStage};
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

/// `git status --porcelain=v1 -z` as (staged, unstaged, untracked); a
/// renamed file is listed under its new name.
pub fn parse_status(output: &str) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut lists = (Vec::new(), Vec::new(), Vec::new());
    for entry in parse_porcelain(output) {
        match entry.stage {
            ChangeStage::Staged => lists.0.push(entry.path),
            ChangeStage::Unstaged => lists.1.push(entry.path),
            ChangeStage::Untracked => lists.2.push(entry.path),
        }
    }
    lists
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

/// Pieces of a patch starting at each line that begins `diff --git `. Only a
/// line feed ends a line: a file's content may hold other line terminators.
fn split_file_diffs(raw: &str) -> Vec<&str> {
    let mut starts = vec![0];
    for (i, c) in raw.char_indices() {
        let next = i + c.len_utf8();
        if c == '\n' && next < raw.len() && raw[next..].starts_with("diff --git ") {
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

/// Raw diff text and `git diff --name-status -z` output into per-file
/// entries. Git prints the same files in the same order in both, so a path
/// comes from the name list, not from the quoted `diff --git` line. If the
/// counts differ, the header's path is used; name-status files without a
/// patch follow.
pub fn parse_diff_output(raw_diff: &str, name_status: &str) -> Vec<DiffFile> {
    let rows = parse_name_status_z(name_status);
    let names: Vec<&str> = rows.iter().map(|row| row.path.as_str()).collect();
    let mut status_map: Vec<(String, String)> = Vec::new();
    for row in &rows {
        let status = row.code.chars().next().map(String::from).unwrap_or_default();
        match status_map.iter_mut().find(|(p, _)| *p == row.path) {
            Some(entry) => entry.1 = status,
            None => status_map.push((row.path.clone(), status)),
        }
    }

    let pieces: Vec<&str> =
        split_file_diffs(raw_diff).into_iter().filter(|piece| !js_trim(piece).is_empty()).collect();
    let named = pieces.len() == names.len();
    let mut files: Vec<DiffFile> = Vec::new();
    for (i, file_diff) in pieces.into_iter().enumerate() {
        let path = if named { Some(names[i]) } else { header_path(file_diff) };
        let Some(path) = path else { continue };
        let status = status_map
            .iter()
            .find(|(p, _)| p == path)
            .map(|(_, s)| s.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "M".to_owned());
        files.push(DiffFile { path: path.to_owned(), status, diff: file_diff.to_owned() });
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
        let files = parse_diff_output(raw, "M\0a\0A\0b\0D\0c\0");
        let got: Vec<_> = files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(got, vec![("a", "M"), ("b", "A"), ("c", "D")]);
        assert_eq!(files[0].diff, "diff --git a/a b/a\n+x\n");
    }

    #[test]
    fn names_stay_whole_in_z_lists() {
        let name = "Ü \"x\"\nline.md";
        let (staged, unstaged, untracked) =
            parse_status(&format!("A  {name}\0 M {name}\0?? {name}\0R  new.md\0old.md\0"));
        assert_eq!(staged, vec![name, "new.md"]);
        assert_eq!(unstaged, vec![name]);
        assert_eq!(untracked, vec![name]);

        let raw = "diff --git \"a/x\" \"b/x\"\n+x\ndiff --git a/y b/y\n+y\n";
        let files = parse_diff_output(raw, &format!("M\0{name}\0R100\0y\0z\0"));
        let got: Vec<_> = files.iter().map(|f| (f.path.as_str(), f.status.as_str())).collect();
        assert_eq!(got, vec![(name, "M"), ("z", "R")]);
    }
}
