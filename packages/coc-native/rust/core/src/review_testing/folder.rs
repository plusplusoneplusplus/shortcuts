//! A folder with a change as it was before anyone knew what is wrong with it.
//! It is no Git repository, so that nothing leads a reviewer to the later fix.

use std::path::Path;

use tempfile::TempDir;

use super::history::{run_with, Bug, Merged};
use crate::forge_git::repo::RepoGit;

/// The whole code after the change.
pub const CODE: &str = "code";
pub const CHANGE: &str = "change.diff";
/// The repo's rules for reviewers, as they were before the change.
pub const RULES: &str = "REVIEW.md";
pub const FIX: &str = "fix.diff";
pub const FINDINGS: &str = "findings.json";

/// The folder of a review, in `parent`. `rules` are added to the repo's own. It
/// is deleted when dropped.
pub fn for_review(
    git: &RepoGit,
    change: &Merged,
    rules: &[String],
    parent: &Path,
) -> Result<TempDir, String> {
    let folder = new(parent)?;
    let at = |name: &str| folder.path().join(name).to_string_lossy().into_owned();
    let index = [("GIT_INDEX_FILE", at("index")), ("GIT_LFS_SKIP_SMUDGE", "1".to_owned())];
    run_with(git, &["read-tree", &change.commit], &index)?;
    let prefix = format!("--prefix={}/", at(CODE));
    run_with(git, &["checkout-index", "--all", "--quiet", &prefix], &index)?;
    std::fs::remove_file(at("index")).map_err(|error| error.to_string())?;
    write(folder.path(), CHANGE, &diff(git, change)?)?;
    let rules = with_rules(&rules_at(git, &change.base)?, rules);
    if !rules.is_empty() {
        write(folder.path(), RULES, &rules)?;
    }
    Ok(folder)
}

/// The folder of the question whether `findings` name the bug that `fix` fixed.
pub fn for_check(
    git: &RepoGit,
    change: &Merged,
    fix: &Merged,
    findings: &str,
    parent: &Path,
) -> Result<TempDir, String> {
    let folder = new(parent)?;
    write(folder.path(), CHANGE, &diff(git, change)?)?;
    write(folder.path(), FIX, &diff(git, fix)?)?;
    write(folder.path(), FINDINGS, findings)?;
    Ok(folder)
}

/// The folder of the question which rules would have led to missed `bugs`: a
/// folder for each, and the repo's present rules.
pub fn for_rules(git: &RepoGit, bugs: &[Bug], parent: &Path) -> Result<TempDir, String> {
    let folder = new(parent)?;
    for (at, bug) in bugs.iter().enumerate() {
        let missed = folder.path().join((at + 1).to_string());
        std::fs::create_dir(&missed).map_err(|error| error.to_string())?;
        write(&missed, CHANGE, &diff(git, &bug.cause)?)?;
        write(&missed, FIX, &diff(git, &bug.fix)?)?;
    }
    write(folder.path(), RULES, &rules_at(git, &default_branch(git)?)?)?;
    Ok(folder)
}

/// A commit on the default branch that adds `rules` to the repo's own. No
/// branch has it, and the checkout stays as it is.
pub fn commit_rules(
    git: &RepoGit,
    rules: &[String],
    title: &str,
    parent: &Path,
) -> Result<String, String> {
    let folder = new(parent)?;
    let at = |name: &str| folder.path().join(name).to_string_lossy().into_owned();
    let base = default_branch(git)?;
    write(folder.path(), RULES, &with_rules(&rules_at(git, &base)?, rules))?;
    let index = [("GIT_INDEX_FILE", at("index"))];
    let blob = run_with(git, &["hash-object", "-w", "--no-filters", &at(RULES)], &[])?;
    run_with(git, &["read-tree", &base], &index)?;
    let entry = format!("100644,{},{RULES}", blob.trim());
    run_with(git, &["update-index", "--add", "--cacheinfo", &entry], &index)?;
    let tree = run_with(git, &["write-tree"], &index)?;
    let commit = run_with(git, &["commit-tree", tree.trim(), "-p", &base, "-m", title], &[])?;
    Ok(commit.trim().to_owned())
}

fn default_branch(git: &RepoGit) -> Result<String, String> {
    let branch = git.default_branch().map_err(|error| error.to_string())?;
    branch.map(|branch| branch.name).ok_or_else(|| "The repo has no default branch".to_owned())
}

/// The repo's rules at `commit`, or nothing.
fn rules_at(git: &RepoGit, commit: &str) -> Result<String, String> {
    if run_with(git, &["ls-tree", "--name-only", commit, "--", RULES], &[])?.is_empty() {
        return Ok(String::new());
    }
    run_with(git, &["show", &format!("{commit}:{RULES}")], &[])
}

/// `text` with `rules` as a list at its end.
fn with_rules(text: &str, rules: &[String]) -> String {
    if rules.is_empty() {
        return text.to_owned();
    }
    let text = text.trim_end();
    let has_list = text.lines().last().is_some_and(|line| line.starts_with("- "));
    let start = match text {
        "" => "# Review rules\n\n".to_owned(),
        _ if has_list => format!("{text}\n"),
        _ => format!("{text}\n\n"),
    };
    let list: String = rules.iter().map(|rule| format!("- {rule}\n")).collect();
    start + &list
}

fn new(parent: &Path) -> Result<TempDir, String> {
    let made = std::fs::create_dir_all(parent).and_then(|()| TempDir::with_prefix_in("r", parent));
    made.map_err(|error| format!("Could not make a folder for the review: {error}"))
}

fn write(folder: &Path, name: &str, text: &str) -> Result<(), String> {
    std::fs::write(folder.join(name), text).map_err(|error| format!("{name}: {error}"))
}

fn diff(git: &RepoGit, change: &Merged) -> Result<String, String> {
    run_with(
        git,
        &["diff", "--no-color", "--no-ext-diff", "-M", &change.base, &change.commit, "--"],
        &[],
    )
}

#[cfg(test)]
mod tests {
    use super::with_rules;

    #[test]
    fn rules_go_to_the_end() {
        let rules = ["A".to_owned(), "B".to_owned()];
        assert_eq!(with_rules("", &rules), "# Review rules\n\n- A\n- B\n");
        assert_eq!(with_rules("# R\n\nBe kind.\n", &rules), "# R\n\nBe kind.\n\n- A\n- B\n");
        assert_eq!(with_rules("- One\n", &rules), "- One\n- A\n- B\n");
        assert_eq!(with_rules("- One\n", &[]), "- One\n");
    }
}
