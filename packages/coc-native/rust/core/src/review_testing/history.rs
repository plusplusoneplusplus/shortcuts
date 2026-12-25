//! The merged pull requests of a repo and the bugs they caused, read from Git
//! alone, so that it works for any host.
//!
//! A pull request is one commit of the default branch's first-parent line whose
//! message names it, as GitHub and Azure DevOps write it. The lines a fix
//! removed are blamed on the commit before it; the pull request that wrote most
//! of them is the likely cause. That is a guess, so the user confirms it.

use std::collections::{HashMap, HashSet};

use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::git_file_history::header_hash;
use serde::{Deserialize, Serialize};

/// How many commits of the default branch are looked at, newest first.
pub const MAX_COMMITS: usize = 3000;
/// The part of a fix's lines that one pull request must have written.
const MIN_SHARE: f64 = 0.6;
/// A larger change can't be reviewed in one go; imports and moves look like this.
const MAX_CHANGED_LINES: u32 = 3000;
/// A fix that rewrites more than this points at everything it touches.
const MAX_FIXED_LINES: usize = 400;
const TIMEOUT_MS: u64 = 120_000;

/// A merged pull request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    pub number: u32,
    pub title: String,
    /// The commit that put it on the default branch.
    pub commit: String,
    /// The commit before it there: `base..commit` is its change.
    pub base: String,
    /// ISO 8601.
    pub merged_at: String,
}

/// A bug that a pull request brought in and a later one fixed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Bug {
    pub cause: Merged,
    pub fix: Merged,
    /// How much of what the fix removed the cause had written, from 0 to 1.
    pub share: f64,
}

pub struct History<'a> {
    git: &'a RepoGit<'a>,
    /// Newest first.
    pub merged: Vec<Merged>,
}

impl<'a> History<'a> {
    pub fn read(git: &'a RepoGit<'a>) -> Result<Self, String> {
        let shallow = run(git, &["rev-parse", "--is-shallow-repository"])?;
        if shallow.trim() == "true" {
            return Err("This clone holds only part of the repo's history. Run `git fetch --unshallow` in it first.".into());
        }
        let branch = git.default_branch().map_err(|error| error.to_string())?;
        let branch = branch.ok_or("The repo has no main or master branch")?;
        let count = format!("--max-count={MAX_COMMITS}");
        let format = "--format=%x1e%H%x00%P%x00%cI%x00%s%x00%b";
        let log = run(git, &["log", "--first-parent", &count, format, &branch.name, "--"])?;
        Ok(Self { git, merged: log.split('\u{1e}').filter_map(merged).collect() })
    }

    /// The pull requests whose title says that they fix something, newest first.
    pub fn fixes(&self) -> Vec<&Merged> {
        self.merged.iter().filter(|merged| is_fix(&merged.title)).collect()
    }

    pub fn by_commit(&self, commit: &str) -> Option<&Merged> {
        self.merged.iter().find(|merged| merged.commit == commit)
    }

    /// The bug that `fix` repaired; `None` when no one pull request stands out.
    pub fn trace(&self, fix: &Merged) -> Result<Option<Bug>, String> {
        let diff = run(
            self.git,
            &[
                "diff",
                "--no-color",
                "--no-ext-diff",
                "--no-renames",
                "--src-prefix=a/",
                "--dst-prefix=b/",
                "--unified=0",
                &fix.base,
                &fix.commit,
                "--",
            ],
        )?;
        let removed = removed_lines(&diff);
        let total: usize = removed.iter().map(|(_, lines)| lines.len()).sum();
        if total == 0 || total > MAX_FIXED_LINES {
            return Ok(None);
        }
        let mut written: HashMap<String, usize> = HashMap::new();
        for (path, lines) in &removed {
            let ranges = ranges(lines);
            let mut args =
                vec!["--literal-pathspecs", "blame", "--porcelain", "-w", "--first-parent"];
            args.extend(ranges.iter().map(String::as_str));
            args.extend([&fix.base, "--", path]);
            for line in run(self.git, &args)?.lines() {
                if let Some(hash) = header_hash(line) {
                    *written.entry(hash.to_owned()).or_default() += 1;
                }
            }
        }
        let most = written.into_iter().max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(&a.0)));
        let Some((commit, lines)) = most else { return Ok(None) };
        let share = lines as f64 / total as f64;
        let Some(cause) = self.by_commit(&commit).filter(|_| share >= MIN_SHARE) else {
            return Ok(None);
        };
        let changed = self.changed_lines(cause)?;
        let reviewable = changed <= MAX_CHANGED_LINES;
        Ok(reviewable.then(|| Bug { cause: cause.clone(), fix: fix.clone(), share }))
    }

    fn changed_lines(&self, merged: &Merged) -> Result<u32, String> {
        let stat = run(
            self.git,
            &[
                "diff",
                "--numstat",
                "--no-renames",
                "--no-ext-diff",
                &merged.base,
                &merged.commit,
                "--",
            ],
        )?;
        Ok(stat
            .lines()
            .map(numstat)
            .filter(|(_, path)| is_code(path))
            .map(|(lines, _)| lines)
            .sum())
    }

    /// One pull request without a known bug for each of `causes`, about as
    /// large as it: none of its files was in a later fix. Fewer when the repo
    /// doesn't have as many.
    pub fn clean_ones(&self, causes: &[Merged]) -> Result<Vec<Merged>, String> {
        let count = format!("--max-count={MAX_COMMITS}");
        // The newest pull request on the branch.
        let Some(tip) = self.merged.first() else { return Ok(Vec::new()) };
        let log = run(
            self.git,
            &[
                "log",
                "--first-parent",
                "-m",
                "--no-renames",
                "--no-ext-diff",
                "--numstat",
                &count,
                "--format=%x1e%H",
                &tip.commit,
                "--",
            ],
        )?;
        let mut sizes: HashMap<&str, u32> = HashMap::new();
        let mut fixed_later: HashSet<&str> = HashSet::new();
        let mut clean: Vec<(&Merged, u32)> = Vec::new();
        let causing: HashSet<&str> = causes.iter().map(|cause| cause.commit.as_str()).collect();
        // Newest first, so what is in `fixed_later` was fixed after `record`.
        for record in log.split('\u{1e}').skip(1) {
            let mut lines = record.lines();
            let Some(merged) = lines.next().and_then(|commit| self.by_commit(commit)) else {
                continue;
            };
            let changes: Vec<(u32, &str)> =
                lines.map(numstat).filter(|(_, path)| is_code(path)).collect();
            let size = changes.iter().map(|(lines, _)| lines).sum();
            sizes.insert(&merged.commit, size);
            let fix = is_fix(&merged.title);
            let untouched = changes.iter().all(|(_, path)| !fixed_later.contains(path));
            let fits = (1..=MAX_CHANGED_LINES).contains(&size);
            if !fix && untouched && fits && !causing.contains(merged.commit.as_str()) {
                clean.push((merged, size));
            }
            if fix {
                fixed_later.extend(changes.iter().map(|(_, path)| *path));
            }
        }
        let mut picked = Vec::new();
        for cause in causes {
            let size = sizes.get(cause.commit.as_str()).copied().unwrap_or(0);
            // The oldest of the closest: bugs in it had the most time to show.
            let closest = (0..clean.len()).rev().min_by_key(|at| clean[*at].1.abs_diff(size));
            let Some(at) = closest else { break };
            picked.push(clean.remove(at).0.clone());
        }
        Ok(picked)
    }
}

fn run(git: &RepoGit, args: &[&str]) -> Result<String, String> {
    run_with(git, args, &[])
}

pub(super) fn run_with(
    git: &RepoGit,
    args: &[&str],
    env: &[(&str, String)],
) -> Result<String, String> {
    let args = ["-c", "core.quotePath=false"].iter().chain(args);
    let args: Vec<String> = args.map(|arg| (*arg).to_owned()).collect();
    let env = env.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect();
    let options = ExecOptions { timeout_ms: TIMEOUT_MS, env, ..ExecOptions::exec() };
    git.exec(&args, &options).map_err(|error| error.to_string())
}

/// One record of the log; `None` for a commit that names no pull request.
fn merged(record: &str) -> Option<Merged> {
    let mut fields = record.splitn(5, '\0');
    let (commit, parents, at) = (fields.next()?, fields.next()?, fields.next()?);
    let (subject, body) = (fields.next()?, fields.next()?);
    let (number, title) = named(subject, body)?;
    Some(Merged {
        number,
        title: title.to_owned(),
        commit: commit.to_owned(),
        base: parents.split(' ').next().filter(|base| !base.is_empty())?.to_owned(),
        merged_at: at.to_owned(),
    })
}

/// The pull request that a merge message names, and its title.
fn named<'t>(subject: &'t str, body: &'t str) -> Option<(u32, &'t str)> {
    if let Some(rest) = subject.strip_prefix("Merge pull request #") {
        let number = rest.split(' ').next()?.parse().ok()?;
        let title = body.lines().find(|line| !line.trim().is_empty());
        return Some((number, title.unwrap_or(subject).trim()));
    }
    if let Some((number, title)) =
        subject.strip_prefix("Merged PR ").and_then(|rest| rest.split_once(':'))
    {
        return Some((number.parse().ok()?, title.trim()));
    }
    let (title, number) = subject.trim_end().strip_suffix(')')?.rsplit_once("(#")?;
    Some((number.parse().ok()?, title.trim()))
}

fn is_fix(title: &str) -> bool {
    let title = title.to_lowercase();
    let mut words = title.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty());
    if words.clone().next() == Some("revert") {
        return false;
    }
    words.any(|word| {
        matches!(
            word,
            "fix" | "fixes" | "fixed" | "bug" | "bugfix" | "hotfix" | "regression" | "crash"
        )
    })
}

/// Whether a reviewer could find a bug there: not tests, texts, settings or
/// what a tool writes.
fn is_code(path: &str) -> bool {
    const CODE: &str =
        "c cc cpp cs css cxx dart ex exs go h hpp html java js jsx kt kts lua m mjs \
        cjs mm php pl ps1 py r rb rs scala scss sh sql swift ts tsx vue svelte zig proto";
    const NOT_OURS: [&str; 9] =
        ["test", "tests", "__tests__", "spec", "e2e", "fixtures", "gen", "generated", "vendor"];
    let mut folders: Vec<&str> = path.split('/').collect();
    let name = folders.pop().unwrap_or_default().to_lowercase();
    let mut parts = name.split(['.', '_', '-']);
    let extension = name.rsplit('.').next().unwrap_or_default();
    CODE.split_ascii_whitespace().any(|known| known == extension)
        && !folders.iter().any(|folder| NOT_OURS.contains(&folder.to_lowercase().as_str()))
        && !parts.any(|part| matches!(part, "test" | "tests" | "spec" | "generated" | "min"))
}

/// `3\t1\tpath`: how many lines changed. A binary file has none.
fn numstat(line: &str) -> (u32, &str) {
    let mut fields = line.splitn(3, '\t');
    let mut count = || fields.next().and_then(|field| field.parse().ok()).unwrap_or(0u32);
    let lines = count().saturating_add(count());
    (lines, fields.next().unwrap_or_default())
}

/// The lines of code a diff without context removes, by file, in the numbers of
/// the old file. Blank lines and comments say nothing about who wrote a bug.
fn removed_lines(diff: &str) -> Vec<(String, Vec<u32>)> {
    let mut files: Vec<(String, Vec<u32>)> = Vec::new();
    let mut path = None;
    // What is left of the current hunk: a removed line may look like a header.
    let (mut old, mut old_left, mut new_left) = (0, 0, 0);
    for line in diff.lines() {
        if old_left > 0 && line.starts_with('-') {
            if let Some(path) = path.filter(|_| says_something(&line[1..])) {
                match files.last_mut().filter(|(last, _)| last == path) {
                    Some((_, lines)) => lines.push(old),
                    None => files.push((String::from(path), vec![old])),
                }
            }
            (old, old_left) = (old + 1, old_left - 1);
        } else if new_left > 0 && line.starts_with('+') {
            new_left -= 1;
        } else if let Some(name) = line.strip_prefix("--- ") {
            // Git quotes a name with special characters; `/dev/null` is a new file.
            path = name.strip_prefix("a/").map(|name| name.trim_end_matches('\t'));
            path = path.filter(|path| is_code(path));
        } else if let Some(hunk) = line.strip_prefix("@@ -") {
            let mut sides = hunk.split(' ');
            let mut side = || sides.next().map(|side| side.trim_start_matches('+')).map(range);
            (old, old_left) = side().unwrap_or_default();
            new_left = side().unwrap_or_default().1;
        }
    }
    files
}

/// `12,3`: from where, and how many. One when it doesn't say.
fn range(side: &str) -> (u32, u32) {
    let (from, count) = side.split_once(',').unwrap_or((side, "1"));
    (from.parse().unwrap_or(0), count.parse().unwrap_or(0))
}

fn says_something(line: &str) -> bool {
    let line = line.trim();
    line.chars().any(char::is_alphanumeric)
        && !["//", "/*", "* ", "# ", "<!--"].iter().any(|comment| line.starts_with(comment))
}

/// `-L` arguments for sorted line numbers.
fn ranges(lines: &[u32]) -> Vec<String> {
    let mut runs: Vec<(u32, u32)> = Vec::new();
    for &line in lines {
        match runs.last_mut().filter(|(_, last)| last + 1 == line) {
            Some((_, last)) => *last = line,
            None => runs.push((line, line)),
        }
    }
    runs.into_iter().map(|(from, to)| format!("-L{from},{to}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_merge_message_names_its_pull_request() {
        assert_eq!(named("Add retry (#12)", ""), Some((12, "Add retry")));
        assert_eq!(named("Fix (again) (#7) (#13)", ""), Some((13, "Fix (again) (#7)")));
        assert_eq!(
            named("Merge pull request #9 from me/branch", "\nAdd retry\n\nMore"),
            Some((9, "Add retry"))
        );
        assert_eq!(named("Merged PR 31: Add retry", ""), Some((31, "Add retry")));
        for other in ["Add retry", "Add retry (#x)", "Merge branch 'main'", "See #12"] {
            assert_eq!(named(other, ""), None, "{other}");
        }
    }

    #[test]
    fn a_fix_says_so_in_its_title() {
        for title in ["Fix the crash", "fix(api): retry", "Two bug fixes", "Hotfix: login"] {
            assert!(is_fix(title), "{title}");
        }
        for title in ["Add a prefix", "Revert \"Fix the crash\"", "Debug output", "Fixture for x"] {
            assert!(!is_fix(title), "{title}");
        }
    }

    #[test]
    fn only_code_counts() {
        for path in ["src/a.ts", "main.rs", "lib/contest.py"] {
            assert!(is_code(path), "{path}");
        }
        for path in [
            "test/a.ts",
            "src/a.test.ts",
            "a_test.go",
            "README.md",
            "package-lock.json",
            "src/gen/x_pb.ts",
            ".github/workflows/ci.yml",
            "dist/app.min.js",
        ] {
            assert!(!is_code(path), "{path}");
        }
    }

    #[test]
    fn removed_lines_are_read_by_the_size_of_their_hunk() {
        let diff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -3,4 +3 @@ fn\n-one();\n--- a/not-a-file.ts\n-\n-// note\n+--- a/nor-this.ts\n@@ -20 +18,0 @@\n-two();\n\\ No newline at end of file\ndiff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-text\n+more\n";
        let removed = removed_lines(diff);
        assert_eq!(removed, [("a.ts".to_owned(), vec![3, 4, 20])]);
        assert_eq!(ranges(&removed[0].1), ["-L3,4", "-L20,20"]);
    }
}
