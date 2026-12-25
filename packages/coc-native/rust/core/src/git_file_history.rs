//! One file's history and blame on the current branch, plus the working-tree
//! path rules every per-file git read shares. Was coc's
//! `server/git/file-history.ts`, `server/git/file-blame.ts` and the
//! `resolveWorkingTreePath` / `toRepoRelative` helpers of
//! `server/git/working-tree-file-content.ts`.
//!
//! - [`resolve_working_tree_path`]: a caller-supplied path against the
//!   workspace root; `None` when it escapes the root or names the root itself.
//! - [`load_file_history`]: `git log --follow` from HEAD, newest first, with
//!   the file's path at each commit so renamed revisions diff against the
//!   right paths.
//! - [`load_file_blame`]: `git blame --porcelain HEAD`, one entry per HEAD
//!   line naming the commit that last changed it.
//! - [`load_renamed_commit_file_patch`]: the full-context patch of a commit
//!   that renamed or copied a file, naming both paths so git pairs them.
//!
//! Paths follow Node's `path` module for one explicit flavour ([`NodePath`]:
//! `path.posix` or `path.win32`), so a golden recorded on one host replays on
//! every other. Git runs through the caller's `exec` (`execGitAsync`: stdout
//! with one trailing line ending removed, failures `git <args> failed: …`).

use crate::language_servers::runtimes::npath::NodePath;
use crate::transcripts::json::Json;

/// The 400 a path outside the workspace, the root itself, or a NUL answers.
pub const OUTSIDE_WORKSPACE: &str = "Path is outside the workspace or invalid";

const RECORD_SEPARATOR: char = '\u{1e}';
const LOG_FORMAT: &str = "--format=%x1e%H%x00%h%x00%an%x00%ae%x00%aI%x00%s";

/// How a load failed: a 400 for the caller, or a plain error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FileReadError {
    /// The request was bad: a path outside the workspace, or a git failure
    /// the route reports as a 400 (`Failed to load file history: …`).
    BadRequest(String),
    /// Anything else, with the message the TypeScript threw.
    Failed(String),
}

impl FileReadError {
    pub fn message(&self) -> &str {
        match self {
            FileReadError::BadRequest(message) | FileReadError::Failed(message) => message,
        }
    }
}

/// Runs `git <args>` in the repository: stdout, or the failure message.
pub type GitExec<'a> = &'a dyn Fn(&[String]) -> Result<String, String>;

// ─────────────────────────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────────────────────────

/// Repository-relative, forward-slash path: the spelling git's pathspecs and
/// tree lookups take. `path.relative(repoRoot, absPath)` with the flavour's
/// separator turned into `/`.
pub fn to_repo_relative(np: NodePath, repo_root: &str, abs_path: &str) -> String {
    let relative = np.relative(repo_root, abs_path);
    if np.win32 {
        relative.replace('\\', "/")
    } else {
        relative
    }
}

/// Resolve a caller-supplied path against the workspace root: an absolute
/// path is normalized, a relative one joined to the root. `None` for a path
/// that escapes the root or names the root itself.
pub fn resolve_working_tree_path(np: NodePath, repo_root: &str, file_path: &str) -> Option<String> {
    let abs_path = if np.is_absolute(file_path) {
        np.normalize(file_path)
    } else {
        np.join(&[repo_root, file_path])
    };
    let relative = np.relative(repo_root, &abs_path);
    if relative.is_empty() || relative.starts_with("..") || np.is_absolute(&relative) {
        None
    } else {
        Some(abs_path)
    }
}

fn repo_relative_path(
    np: NodePath,
    repo_root: &str,
    request_path: &str,
) -> Result<String, FileReadError> {
    match resolve_working_tree_path(np, repo_root, request_path) {
        Some(abs_path) if !request_path.contains('\0') => {
            Ok(to_repo_relative(np, repo_root, &abs_path))
        }
        _ => Err(FileReadError::BadRequest(OUTSIDE_WORKSPACE.into())),
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// History
// ─────────────────────────────────────────────────────────────────────────────

/// One commit that touched the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileHistoryCommit {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub author_email: String,
    pub date: String,
    /// The file's path in this commit.
    pub path: String,
    /// The path before this commit when it renamed or copied the file.
    pub old_path: Option<String>,
    /// Single-letter git status (A, M, D, R, C, ...); empty for a merge
    /// without a file diff.
    pub status: String,
}

impl FileHistoryCommit {
    /// The TypeScript object, keys in its order (`oldPath` was added last).
    pub fn to_json(&self) -> Json {
        let mut entries = vec![
            ("hash".to_owned(), Json::Str(self.hash.clone())),
            ("shortHash".to_owned(), Json::Str(self.short_hash.clone())),
            ("subject".to_owned(), Json::Str(self.subject.clone())),
            ("author".to_owned(), Json::Str(self.author.clone())),
            ("authorEmail".to_owned(), Json::Str(self.author_email.clone())),
            ("date".to_owned(), Json::Str(self.date.clone())),
            ("path".to_owned(), Json::Str(self.path.clone())),
            ("status".to_owned(), Json::Str(self.status.clone())),
        ];
        if let Some(old_path) = &self.old_path {
            entries.push(("oldPath".to_owned(), Json::Str(old_path.clone())));
        }
        Json::Obj(entries)
    }
}

/// One page of a file's history.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileHistoryPage {
    pub commits: Vec<FileHistoryCommit>,
    pub has_more: bool,
}

impl FileHistoryPage {
    pub fn to_json(&self) -> Json {
        Json::Obj(vec![
            (
                "commits".to_owned(),
                Json::Arr(self.commits.iter().map(FileHistoryCommit::to_json).collect()),
            ),
            ("hasMore".to_owned(), Json::Bool(self.has_more)),
        ])
    }
}

/// JavaScript's `WhiteSpace` and `LineTerminator`, which `trim` strips.
fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// Parse `git log --follow --name-status -z` output. `file_path` is the
/// newest spelling; each rename moves the tracked path to its older name, so
/// commits without a file diff (merges) keep the path current at that point.
pub fn parse_file_history(output: &str, file_path: &str) -> Vec<FileHistoryCommit> {
    let mut commits = Vec::new();
    let mut current = file_path.to_owned();
    for record in output.split(RECORD_SEPARATOR).skip(1) {
        let fields: Vec<&str> = record.split('\0').collect();
        let field = |i: usize| fields.get(i).copied().unwrap_or("").to_owned();
        let changes = fields.get(6..).unwrap_or(&[]);
        let change = |i: usize| changes.get(i).copied().unwrap_or("");
        let status: String = js_trim(change(0)).chars().take(1).collect();
        let mut commit = FileHistoryCommit {
            hash: field(0),
            short_hash: field(1),
            author: field(2),
            author_email: field(3),
            date: field(4),
            subject: field(5),
            path: current.clone(),
            old_path: None,
            status,
        };
        if (commit.status == "R" || commit.status == "C")
            && !change(1).is_empty()
            && !change(2).is_empty()
        {
            commit.old_path = Some(change(1).to_owned());
            commit.path = change(2).to_owned();
            current = change(1).to_owned();
        } else if !commit.status.is_empty() && !change(1).is_empty() {
            commit.path = change(1).to_owned();
            current = change(1).to_owned();
        }
        commits.push(commit);
    }
    commits
}

/// A page of the file's history: `limit` commits after the first `skip`,
/// and whether more follow. A repository without commits has none.
pub fn load_file_history(
    exec: GitExec,
    np: NodePath,
    repo_root: &str,
    request_path: &str,
    limit: u32,
    skip: u32,
) -> Result<FileHistoryPage, FileReadError> {
    let file_path = repo_relative_path(np, repo_root, request_path)?;
    let (limit, skip) = (limit as usize, skip as usize);
    let args: Vec<String> = [
        "--literal-pathspecs",
        "log",
        "--follow",
        "-M",
        "--name-status",
        "-z",
        LOG_FORMAT,
        // `--skip` would drop the rename tracking of the skipped commits, so
        // every page reads from HEAD and slices.
        &format!("--max-count={}", skip + limit + 1),
        "HEAD",
        "--",
        &file_path,
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect();
    let output = match exec(&args) {
        Ok(output) => output,
        Err(message)
            if message.contains("bad revision 'HEAD'") || message.contains("unknown revision") =>
        {
            return Ok(FileHistoryPage { commits: Vec::new(), has_more: false });
        }
        Err(message) => {
            return Err(FileReadError::BadRequest(format!(
                "Failed to load file history: {message}"
            )))
        }
    };
    let commits = parse_file_history(&output, &file_path);
    let has_more = commits.len() > skip + limit;
    let commits = commits.into_iter().skip(skip).take(limit).collect();
    Ok(FileHistoryPage { commits, has_more })
}

/// Full-context patch for a commit that renamed or copied a file. Both paths
/// go through the workspace rules (a 400 when either escapes); a git failure
/// is a plain error.
pub fn load_renamed_commit_file_patch(
    exec: GitExec,
    np: NodePath,
    repo_root: &str,
    hash: &str,
    old_path: &str,
    file_path: &str,
) -> Result<String, FileReadError> {
    let old_path = repo_relative_path(np, repo_root, old_path)?;
    let file_path = repo_relative_path(np, repo_root, file_path)?;
    let args: Vec<String> = [
        "--literal-pathspecs",
        "show",
        "--format=",
        "--no-color",
        "--no-ext-diff",
        "-M",
        "--unified=99999",
        hash,
        "--",
        &old_path,
        &file_path,
    ]
    .iter()
    .map(|arg| (*arg).to_owned())
    .collect();
    exec(&args).map_err(FileReadError::Failed)
}

// ─────────────────────────────────────────────────────────────────────────────
// Blame
// ─────────────────────────────────────────────────────────────────────────────

/// One commit a blamed line names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileBlameCommit {
    pub hash: String,
    pub short_hash: String,
    pub subject: String,
    pub author: String,
    pub author_email: String,
    pub date: String,
    /// The file's path in this commit.
    pub path: String,
}

impl FileBlameCommit {
    pub fn to_json(&self) -> Json {
        Json::Obj(vec![
            ("hash".to_owned(), Json::Str(self.hash.clone())),
            ("shortHash".to_owned(), Json::Str(self.short_hash.clone())),
            ("subject".to_owned(), Json::Str(self.subject.clone())),
            ("author".to_owned(), Json::Str(self.author.clone())),
            ("authorEmail".to_owned(), Json::Str(self.author_email.clone())),
            ("date".to_owned(), Json::Str(self.date.clone())),
            ("path".to_owned(), Json::Str(self.path.clone())),
        ])
    }
}

/// One line of the file at HEAD.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileBlameLine {
    pub hash: String,
    /// The line's text without its line ending.
    pub text: String,
}

/// Blame of one file: one line per HEAD line, commits in first-seen order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileBlame {
    pub lines: Vec<FileBlameLine>,
    pub commits: Vec<FileBlameCommit>,
}

impl FileBlame {
    pub fn to_json(&self) -> Json {
        let lines = self
            .lines
            .iter()
            .map(|line| {
                Json::Obj(vec![
                    ("hash".to_owned(), Json::Str(line.hash.clone())),
                    ("text".to_owned(), Json::Str(line.text.clone())),
                ])
            })
            .collect();
        let commits = self.commits.iter().map(|c| (c.hash.clone(), c.to_json())).collect();
        Json::Obj(vec![
            ("lines".to_owned(), Json::Arr(lines)),
            ("commits".to_owned(), Json::Obj(commits)),
        ])
    }
}

/// `/^([0-9a-f]{40}(?:[0-9a-f]{24})?) \d+ \d+/`: the commit hash of a
/// porcelain header line.
pub(crate) fn header_hash(line: &str) -> Option<&str> {
    let bytes = line.as_bytes();
    let hex = bytes.iter().take_while(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')).count();
    let digits = |from: usize| {
        bytes.get(from..).map_or(0, |rest| rest.iter().take_while(|b| b.is_ascii_digit()).count())
    };
    let numbers_after = |len: usize| {
        if bytes.get(len) != Some(&b' ') {
            return false;
        }
        let first = digits(len + 1);
        first > 0 && bytes.get(len + 1 + first) == Some(&b' ') && digits(len + 2 + first) > 0
    };
    [64, 40].into_iter().find(|&len| hex >= len && numbers_after(len)).map(|len| &line[..len])
}

/// `Number(text)`: JavaScript's string-to-number conversion.
fn js_number(text: &str) -> f64 {
    let t = js_trim(text);
    if t.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = t.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |acc, c| {
                acc * f64::from(radix) + f64::from(c.to_digit(radix).unwrap_or(0))
            });
        }
    }
    let (sign, rest) = match t.as_bytes()[0] {
        b'-' => (-1.0, &t[1..]),
        b'+' => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    if rest == "Infinity" {
        return sign * f64::INFINITY;
    }
    let b = rest.as_bytes();
    let mut i = 0;
    let int_digits = b.iter().take_while(|c| c.is_ascii_digit()).count();
    i += int_digits;
    let mut frac_digits = 0;
    if b.get(i) == Some(&b'.') {
        i += 1;
        frac_digits = b[i..].iter().take_while(|c| c.is_ascii_digit()).count();
        i += frac_digits;
    }
    if int_digits + frac_digits == 0 {
        return f64::NAN;
    }
    if matches!(b.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(b.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        let exp_digits = b[i..].iter().take_while(|c| c.is_ascii_digit()).count();
        if exp_digits == 0 {
            return f64::NAN;
        }
        i += exp_digits;
    }
    if i != b.len() {
        return f64::NAN;
    }
    let normalized = if rest.ends_with('.') { format!("{rest}0") } else { rest.to_owned() };
    let normalized =
        if normalized.starts_with('.') { format!("0{normalized}") } else { normalized };
    normalized
        .replace(".e", ".0e")
        .replace(".E", ".0E")
        .parse::<f64>()
        .map_or(f64::NAN, |n| sign * n)
}

/// `new Date(ms).toISOString()`; `Err("Invalid time value")` where JavaScript
/// throws its `RangeError`.
fn iso_string(ms: f64) -> Result<String, String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err("Invalid time value".into());
    }
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let in_day = ms.rem_euclid(86_400_000);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else if year < 0 {
        format!("-{:06}", -year)
    } else {
        format!("+{year:06}")
    };
    Ok(format!(
        "{year}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        in_day / 3_600_000,
        in_day / 60_000 % 60,
        in_day / 1000 % 60,
        in_day % 1000
    ))
}

/// Parse `git blame --porcelain` output. An `author-time` JavaScript's
/// `Date` rejects fails the parse with `Invalid time value`.
pub fn parse_file_blame(output: &str, file_path: &str) -> Result<FileBlame, String> {
    let mut blame = FileBlame::default();
    let mut current: Option<usize> = None;
    for line in output.split('\n') {
        if let Some(text) = line.strip_prefix('\t') {
            if let Some(index) = current {
                let text = text.strip_suffix('\r').unwrap_or(text);
                blame.lines.push(FileBlameLine {
                    hash: blame.commits[index].hash.clone(),
                    text: text.to_owned(),
                });
            }
            continue;
        }
        if let Some(hash) = header_hash(line) {
            let index = match blame.commits.iter().position(|c| c.hash == hash) {
                Some(index) => index,
                None => {
                    blame.commits.push(FileBlameCommit {
                        hash: hash.to_owned(),
                        short_hash: hash[..7].to_owned(),
                        subject: String::new(),
                        author: String::new(),
                        author_email: String::new(),
                        date: String::new(),
                        path: file_path.to_owned(),
                    });
                    blame.commits.len() - 1
                }
            };
            current = Some(index);
            continue;
        }
        let Some(index) = current else { continue };
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        let commit = &mut blame.commits[index];
        match key {
            "summary" => commit.subject = value.to_owned(),
            "author" => commit.author = value.to_owned(),
            "author-mail" => {
                let value = value.strip_prefix('<').unwrap_or(value);
                commit.author_email = value.strip_suffix('>').unwrap_or(value).to_owned();
            }
            "author-time" => commit.date = iso_string(js_number(value) * 1000.0)?,
            "filename" => commit.path = value.to_owned(),
            _ => {}
        }
    }
    Ok(blame)
}

/// Blame of one file at HEAD. No commits yet, or a file HEAD does not have,
/// answers an empty blame.
pub fn load_file_blame(
    exec: GitExec,
    np: NodePath,
    repo_root: &str,
    request_path: &str,
) -> Result<FileBlame, FileReadError> {
    let file_path = repo_relative_path(np, repo_root, request_path)?;
    let args: Vec<String> =
        ["--literal-pathspecs", "blame", "--porcelain", "HEAD", "--", &file_path]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
    let output = match exec(&args) {
        Ok(output) => output,
        Err(message)
            if message.contains("bad revision 'HEAD'")
                || message.contains("unknown revision")
                || message.contains("no such path") =>
        {
            return Ok(FileBlame::default());
        }
        Err(message) => {
            return Err(FileReadError::BadRequest(format!("Failed to load file blame: {message}")))
        }
    };
    parse_file_blame(&output, &file_path).map_err(FileReadError::Failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_matches_date() {
        assert_eq!(iso_string(0.0).unwrap(), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_string(1_704_067_200_000.0).unwrap(), "2024-01-01T00:00:00.000Z");
        assert_eq!(iso_string(-1000.0).unwrap(), "1969-12-31T23:59:59.000Z");
        assert_eq!(iso_string(8.64e15).unwrap(), "+275760-09-13T00:00:00.000Z");
        assert!(iso_string(8.64e15 + 1.0).is_err());
    }

    #[test]
    fn number_like_js() {
        assert_eq!(js_number(" 12 "), 12.0);
        assert_eq!(js_number("1."), 1.0);
        assert_eq!(js_number(".5"), 0.5);
        assert_eq!(js_number("0x10"), 16.0);
        assert!(js_number("1_0").is_nan());
        assert!(js_number("-0x1").is_nan());
        assert!(js_number("inf").is_nan());
        assert_eq!(js_number("-Infinity"), f64::NEG_INFINITY);
    }
}
