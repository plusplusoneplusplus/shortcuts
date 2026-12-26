//! The git operations of the notes sync mirror, and every rule for reading
//! git's answers.
//!
//! Replaces `SyncGitRepository` in `packages/coc/src/server/sync/sync-git.ts`.
//! Each operation is the same sequence of commands it ran there, through a
//! [`SyncGitRunner`]: a [`MirrorRunner`] (`execGitAsync`'s route, the
//! repository's `safe.directory` entry, 120 s and 10 MiB per command), or a
//! scripted one in tests. A failure is its `git <args> failed: <stderr>`
//! text, which callers still read (`refusing to merge unrelated histories`).
//! Logging stays with the caller: operations that logged return what
//! happened instead.

use std::path::Path;

use super::lock::running_gits;
use super::mirror::is_ignored;
use super::reconcile::{LOCAL_CONFLICT_LABEL, REMOTE_CONFLICT_LABEL};
use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::forge_git::{check_git_argument, check_transport};
use crate::git::commit::file_bytes_at_commit;
use crate::transcripts::turns::{is_js_space, js_trim};

/// Milliseconds one sync command gets: `clone`, `fetch`, `pull` and `push`
/// talk to a remote the user chose.
pub const COMMAND_TIMEOUT_MS: u64 = 120_000;

/// Bytes of output kept for a command whose answer is text.
pub const TEXT_MAX_BUFFER: usize = 10 * 1024 * 1024;

/// Runs git in the mirror.
pub trait SyncGitRunner {
    /// `git <args>`: stdout with one trailing line ending removed, or the
    /// failure's message.
    fn run(&mut self, args: &[String]) -> Result<String, String>;
    /// A file's bytes at `rev`; `None` when the path is not a blob there.
    fn file_bytes(&mut self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, String>;
}

/// Git in the mirror a [`RepoGit`] addresses, on `execGitAsync`'s route and
/// with the sync budget per command.
pub struct MirrorRunner<'a> {
    repo: &'a RepoGit<'a>,
    options: ExecOptions,
}

impl<'a> MirrorRunner<'a> {
    /// Every git it starts is entered beside the mirror while it runs, so
    /// the next sync knows whether one outlived a killed CoC
    /// (`lock::settle_earlier_gits`).
    pub fn new(repo: &'a RepoGit<'a>) -> Self {
        let options = ExecOptions {
            timeout_ms: COMMAND_TIMEOUT_MS,
            max_buffer: Some(TEXT_MAX_BUFFER),
            running: Some(running_gits(Path::new(repo.repo_root()))),
            ..ExecOptions::exec()
        };
        MirrorRunner { repo, options }
    }
}

impl SyncGitRunner for MirrorRunner<'_> {
    fn run(&mut self, args: &[String]) -> Result<String, String> {
        self.repo.exec(args, &self.options).map_err(|e| e.to_string())
    }

    fn file_bytes(&mut self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
        file_bytes_at_commit(Path::new(self.repo.repo_root()), rev, path).map_err(|e| e.to_string())
    }
}

/// `git diff --raw -z` lines: `:<mode> <mode> <old> <new> <status>`, then
/// the path. An all-zero old blob is no blob.
fn parse_raw_changes(raw: &str) -> Result<Vec<(String, Option<String>)>, String> {
    let mut fields = raw.split('\0').filter(|field| !field.is_empty());
    let mut changes = Vec::new();
    while let Some(meta) = fields.next() {
        let path = fields.next().ok_or_else(|| format!("git diff --raw: no path after {meta}"))?;
        let old = meta
            .trim_start_matches(':')
            .split(' ')
            .nth(2)
            .ok_or_else(|| format!("git diff --raw: unreadable line {meta}"))?;
        let old = (!old.bytes().all(|b| b == b'0')).then(|| old.to_owned());
        changes.push((path.to_owned(), old));
    }
    Ok(changes)
}

fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

/// What `ensureRemote` did to `origin`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteChange {
    Unchanged,
    /// The URL drifted and was reset (logged "Updated sync repo remote URL").
    Updated,
    /// There was no `origin`; it was added.
    Added,
}

impl RemoteChange {
    pub fn as_str(self) -> &'static str {
        match self {
            RemoteChange::Unchanged => "unchanged",
            RemoteChange::Updated => "updated",
            RemoteChange::Added => "added",
        }
    }
}

/// The first `\s`-separated field of `ls-remote` output
/// (`line.split(/\s+/)[0]?.trim()`).
fn first_field(line: &str) -> &str {
    let end = line.find(is_js_space).unwrap_or(line.len());
    &line[..end]
}

/// `/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m` over `ls-remote --symref` output.
pub fn parse_default_branch(out: &str) -> Option<String> {
    let is_terminator = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let mut starts = vec![0];
    for (i, c) in out.char_indices() {
        if is_terminator(c) {
            starts.push(i + c.len_utf8());
        }
    }
    let spaces = |s: &str| s.find(|c: char| !is_js_space(c)).unwrap_or(s.len());
    for start in starts {
        let Some(rest) = out[start..].strip_prefix("ref:") else {
            continue;
        };
        let n = spaces(rest);
        if n == 0 {
            continue;
        }
        let Some(rest) = rest[n..].strip_prefix("refs/heads/") else {
            continue;
        };
        let name_len = rest.find(is_js_space).unwrap_or(rest.len());
        if name_len == 0 {
            continue;
        }
        let (name, rest) = rest.split_at(name_len);
        let n = spaces(rest);
        if n == 0 {
            continue;
        }
        let Some(rest) = rest[n..].strip_prefix("HEAD") else {
            continue;
        };
        if rest.is_empty() || rest.starts_with(is_terminator) {
            return Some(name.to_owned());
        }
    }
    None
}

/// Paths `git status --porcelain` marks conflicted (UU/AA/DU/UD).
pub fn parse_conflicted_files(status_output: &str) -> Vec<String> {
    status_output
        .split('\n')
        .filter(|line| ["UU", "AA", "DU", "UD"].iter().any(|p| line.starts_with(p)))
        .map(|line| {
            let rest: String = line.chars().skip(3).collect();
            unquote_path(js_trim(&rest))
        })
        .collect()
}

/// A path as git prints it: names with a space, a quote, a control character
/// or a non-ASCII letter come C-quoted (`"My \303\251t\303\251.md"`).
fn unquote_path(printed: &str) -> String {
    let Some(quoted) = printed.strip_prefix('"').and_then(|rest| rest.strip_suffix('"')) else {
        return printed.to_owned();
    };
    let mut bytes = Vec::with_capacity(quoted.len());
    let mut rest = quoted.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        rest = tail;
        if byte != b'\\' {
            bytes.push(byte);
            continue;
        }
        let digits = rest.iter().take(3).take_while(|b| (b'0'..=b'7').contains(*b)).count();
        if digits == 3 {
            let value = rest[..3].iter().fold(0u32, |acc, b| acc * 8 + u32::from(b - b'0'));
            bytes.push(value as u8);
            rest = &rest[3..];
            continue;
        }
        let Some((&escaped, tail)) = rest.split_first() else {
            break;
        };
        rest = tail;
        bytes.push(match escaped {
            b'a' => 0x07,
            b'b' => 0x08,
            b't' => b'\t',
            b'n' => b'\n',
            b'v' => 0x0b,
            b'f' => 0x0c,
            b'r' => b'\r',
            other => other,
        });
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Git's empty tree: what a mirror with no commit is compared from.
pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// The mirror's git operations over a runner.
pub struct SyncGit<'a, R: SyncGitRunner> {
    pub runner: &'a mut R,
}

impl<'a, R: SyncGitRunner> SyncGit<'a, R> {
    pub fn new(runner: &'a mut R) -> Self {
        SyncGit { runner }
    }

    fn run(&mut self, items: &[&str]) -> Result<String, String> {
        self.runner.run(&args(items))
    }

    /// A worktree whose every ref resolves to an object the repo holds.
    pub fn is_usable(&mut self) -> bool {
        self.run(&["rev-parse", "--is-inside-work-tree"]).is_ok()
            && self.run(&["for-each-ref"]).is_ok()
    }

    /// Point `origin` at `remote`: reset a drifted URL, or add a missing remote.
    pub fn ensure_remote(&mut self, remote: &str) -> Result<RemoteChange, String> {
        check_git_argument("The notes remote URL", remote)?;
        check_transport("The notes remote URL", remote)?;
        // A failed `set-url` falls through to `remote add`, as the old
        // single `try` did.
        let kept = match self.run(&["remote", "get-url", "origin"]) {
            Ok(current) if current == remote => return Ok(RemoteChange::Unchanged),
            Ok(_) => self.run(&["remote", "set-url", "origin", remote]).is_ok(),
            Err(_) => false,
        };
        if kept {
            return Ok(RemoteChange::Updated);
        }
        self.run(&["remote", "add", "origin", remote])?;
        Ok(RemoteChange::Added)
    }

    /// Clone `remote` into the (empty) mirror directory.
    pub fn clone_remote(&mut self, remote: &str) -> Result<(), String> {
        check_git_argument("The notes remote URL", remote)?;
        check_transport("The notes remote URL", remote)?;
        self.run(&["clone", remote, "."]).map(|_| ())
    }

    /// Whether the remote has any commit; unreachable reads as `false`.
    pub fn has_remote_commits(&mut self) -> bool {
        self.run(&["ls-remote", "origin", "HEAD"]).is_ok_and(|line| !first_field(&line).is_empty())
    }

    /// Whether the remote's HEAD differs from the mirror's.
    pub fn has_remote_changes(&mut self) -> bool {
        let Ok(line) = self.run(&["ls-remote", "origin", "HEAD"]) else {
            return false;
        };
        let remote_head = first_field(&line).to_owned();
        if remote_head.is_empty() {
            return false;
        }
        match self.run(&["rev-parse", "HEAD"]) {
            Ok(local_head) => remote_head != local_head,
            Err(_) => true,
        }
    }

    /// Stage everything but the ignored names; whether anything is staged.
    pub fn stage_all(&mut self, ignore: &[String]) -> Result<bool, String> {
        let mut add = args(&["add", "-A", "--", "."]);
        add.extend(ignore.iter().map(|name| format!(":(exclude){name}")));
        self.runner.run(&add)?;
        Ok(self.run(&["diff", "--cached", "--quiet"]).is_err())
    }

    pub fn commit(&mut self, message: &str) -> Result<(), String> {
        self.run(&["commit", "-m", message]).map(|_| ())
    }

    /// Pull `origin/HEAD`. `Ok(true)` when the merge left conflicts (read
    /// off the index), `Ok(false)` when it landed or there was nothing to
    /// pull; any other failure is returned.
    pub fn pull(&mut self) -> Result<bool, String> {
        if self.run(&["ls-remote", "--heads", "origin"]).is_err() {
            return Ok(false);
        }
        let Err(message) = self.run(&["pull", "--no-rebase", "origin", "HEAD"]) else {
            return Ok(false);
        };
        if self.has_unmerged_paths() {
            return Ok(true);
        }
        if message.contains("couldn't find remote ref")
            || message.contains("no tracking information")
        {
            return Ok(false);
        }
        Err(message)
    }

    fn has_unmerged_paths(&mut self) -> bool {
        self.run(&["ls-files", "--unmerged"]).is_ok_and(|out| !out.is_empty())
    }

    /// Every path whose blob differs between `from` (a commit or a tree)
    /// and `to`, with its blob in `from`: `None` when it was not there.
    /// Renames count as a deletion and an addition.
    pub fn changed_since(
        &mut self,
        from: &str,
        to: &str,
    ) -> Result<Vec<(String, Option<String>)>, String> {
        let raw = self.run(&["diff", "--raw", "-z", "--no-renames", "--no-abbrev", from, to])?;
        parse_raw_changes(&raw)
    }

    /// The blob id `git add` would store for `file` (a path in the mirror)
    /// as the note at `path`: with that path's attributes, line-ending
    /// conversion and clean filters.
    pub fn clean_id(&mut self, path: &str, file: &str) -> Result<String, String> {
        self.run(&["hash-object", &format!("--path={path}"), "--", file])
    }

    /// Whether the mirror holds the commit `rev`.
    pub fn has_commit(&mut self, rev: &str) -> bool {
        self.run(&["cat-file", "-e", &format!("{rev}^{{commit}}")]).is_ok()
    }

    /// Put the mirror back at `rev`, working tree and all; a merge left open
    /// ends with it.
    pub fn reset_hard(&mut self, rev: &str) -> Result<(), String> {
        self.run(&["reset", "--hard", "-q", rev]).map(|_| ())
    }

    /// `git merge-file`: merge into `ours` what changed from `base` to
    /// `theirs`, with conflict markers where both changed the same lines.
    /// The paths are relative to the mirror. A merge with conflicts fails;
    /// `ours` then holds the markers.
    pub fn merge_file(&mut self, ours: &str, base: &str, theirs: &str) -> Result<(), String> {
        // The plain marker style whatever the user's `merge.conflictStyle`:
        // the conflict resolution reads only `<<<<<<<`, `=======`, `>>>>>>>`.
        let mut items = vec![
            "-c",
            "merge.conflictStyle=merge",
            "merge-file",
            "-L",
            LOCAL_CONFLICT_LABEL,
            "-L",
            "base",
            "-L",
            REMOTE_CONFLICT_LABEL,
        ];
        items.extend([ours, base, theirs]);
        self.run(&items).map(|_| ())
    }

    pub fn push(&mut self) -> Result<(), String> {
        self.run(&["push", "-u", "origin", "HEAD"]).map(|_| ())
    }

    pub fn push_tag(&mut self, tag: &str) -> Result<(), String> {
        self.run(&["push", "origin", &format!("refs/tags/{tag}")]).map(|_| ())
    }

    pub fn tag(&mut self, name: &str, rev: &str) -> Result<(), String> {
        self.run(&["tag", name, rev]).map(|_| ())
    }

    pub fn head_sha(&mut self) -> Result<String, String> {
        self.run(&["rev-parse", "HEAD"])
    }

    /// Fetch `origin/HEAD` and return the fetched tip.
    pub fn fetch_head_sha(&mut self) -> Result<String, String> {
        self.run(&["fetch", "origin", "HEAD"])?;
        self.run(&["rev-parse", "FETCH_HEAD"])
    }

    /// A commit's whole tree as bytes, in `ls-tree` order, without any path
    /// that has an ignored segment. A listed path that is not a blob (a
    /// gitlink) fails: reconcile would read a missing note as a deletion.
    pub fn read_tree(
        &mut self,
        rev: &str,
        ignore: &[String],
    ) -> Result<Vec<(String, Vec<u8>)>, String> {
        let listing = self.run(&["ls-tree", "-r", "--name-only", "-z", rev])?;
        let mut tree = Vec::new();
        for file_path in listing.split('\0') {
            if file_path.is_empty() || file_path.split('/').any(|seg| is_ignored(ignore, seg)) {
                continue;
            }
            match self.runner.file_bytes(rev, file_path)? {
                Some(bytes) => tree.push((file_path.to_owned(), bytes)),
                None => return Err(format!("git show {rev}:{file_path} failed: not a file")),
            }
        }
        Ok(tree)
    }

    /// The branch the remote's HEAD points at; `None` when unreadable.
    pub fn default_branch(&mut self) -> Option<String> {
        let out = self.run(&["ls-remote", "--symref", "origin", "HEAD"]).ok()?;
        parse_default_branch(&out)
    }

    pub fn set_head_to_branch(&mut self, branch: &str) -> Result<(), String> {
        self.run(&["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")]).map(|_| ())
    }

    pub fn reset_mixed(&mut self, rev: &str) -> Result<(), String> {
        self.run(&["reset", "--mixed", rev]).map(|_| ())
    }

    pub fn conflicted_files(&mut self) -> Result<Vec<String>, String> {
        Ok(parse_conflicted_files(&self.run(&["status", "--porcelain"])?))
    }

    pub fn add(&mut self, file: &str) -> Result<(), String> {
        self.run(&["add", file]).map(|_| ())
    }

    /// Take the remote side of a conflicted path and stage it.
    pub fn checkout_theirs(&mut self, file: &str) -> Result<(), String> {
        self.run(&["checkout", "--theirs", file])?;
        self.add(file)
    }
}

/// One operation by name, as the addon dispatches it.
#[derive(Debug, Clone, PartialEq)]
pub enum SyncGitRequest {
    IsUsable,
    EnsureRemote { remote: String },
    Clone { remote: String },
    HasRemoteCommits,
    HasRemoteChanges,
    StageAll { ignore: Vec<String> },
    Commit { message: String },
    Pull,
    Push,
    PushTag { tag: String },
    Tag { name: String, rev: String },
    HeadSha,
    FetchHeadSha,
    ReadTree { rev: String, ignore: Vec<String> },
    DefaultBranch,
    SetHeadToBranch { branch: String },
    ResetMixed { rev: String },
    ConflictedFiles,
    Add { file: String },
    CheckoutTheirs { file: String },
}

/// What an operation answered.
#[derive(Debug, Clone, PartialEq)]
pub enum SyncGitResponse {
    Done,
    Flag(bool),
    Text(Option<String>),
    Remote(RemoteChange),
    Files(Vec<String>),
    Tree(Vec<(String, Vec<u8>)>),
}

/// Run one request.
pub fn run_request<R: SyncGitRunner>(
    runner: &mut R,
    request: &SyncGitRequest,
) -> Result<SyncGitResponse, String> {
    use SyncGitRequest as Q;
    use SyncGitResponse as A;
    let mut git = SyncGit::new(runner);
    Ok(match request {
        Q::IsUsable => A::Flag(git.is_usable()),
        Q::EnsureRemote { remote } => A::Remote(git.ensure_remote(remote)?),
        Q::Clone { remote } => git.clone_remote(remote).map(|_| A::Done)?,
        Q::HasRemoteCommits => A::Flag(git.has_remote_commits()),
        Q::HasRemoteChanges => A::Flag(git.has_remote_changes()),
        Q::StageAll { ignore } => A::Flag(git.stage_all(ignore)?),
        Q::Commit { message } => git.commit(message).map(|_| A::Done)?,
        Q::Pull => A::Flag(git.pull()?),
        Q::Push => git.push().map(|_| A::Done)?,
        Q::PushTag { tag } => git.push_tag(tag).map(|_| A::Done)?,
        Q::Tag { name, rev } => git.tag(name, rev).map(|_| A::Done)?,
        Q::HeadSha => A::Text(Some(git.head_sha()?)),
        Q::FetchHeadSha => A::Text(Some(git.fetch_head_sha()?)),
        Q::ReadTree { rev, ignore } => A::Tree(git.read_tree(rev, ignore)?),
        Q::DefaultBranch => A::Text(git.default_branch()),
        Q::SetHeadToBranch { branch } => git.set_head_to_branch(branch).map(|_| A::Done)?,
        Q::ResetMixed { rev } => git.reset_mixed(rev).map(|_| A::Done)?,
        Q::ConflictedFiles => A::Files(git.conflicted_files()?),
        Q::Add { file } => git.add(file).map(|_| A::Done)?,
        Q::CheckoutTheirs { file } => git.checkout_theirs(file).map(|_| A::Done)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_changes_carry_the_old_blob() {
        let old = "1".repeat(40);
        let raw = format!(
            ":100644 100644 {old} {new} M\0a b.md\0:000000 100644 {zero} {new} A\0new.md\0\
             :100644 000000 {old} {zero} D\0gone/x.md\0",
            new = "2".repeat(40),
            zero = "0".repeat(40),
        );
        assert_eq!(
            parse_raw_changes(&raw).unwrap(),
            [
                ("a b.md".to_owned(), Some(old.clone())),
                ("new.md".to_owned(), None),
                ("gone/x.md".to_owned(), Some(old)),
            ]
        );
        assert!(parse_raw_changes(":100644 100644 x").is_err());
    }

    #[test]
    fn conflicted_names_are_unquoted() {
        let status = "UU \"My note.md\"\nAA \"d\\303\\251j\\303\\240 \\\"vu\\\".md\"\nUU plain.md";
        assert_eq!(
            parse_conflicted_files(status),
            ["My note.md", "d\u{e9}j\u{e0} \"vu\".md", "plain.md"]
        );
    }
}
