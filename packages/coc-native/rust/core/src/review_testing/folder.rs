//! A folder with a change as it was before anyone knew what is wrong with it.
//! It is no Git repository, so that nothing leads a reviewer to the later fix.

use std::path::Path;

use tempfile::TempDir;

use super::history::{run_with, Merged};
use crate::forge_git::repo::RepoGit;

/// The whole code after the change.
pub const CODE: &str = "code";
pub const CHANGE: &str = "change.diff";
/// The repo's rules for reviewers, as they were before the change.
pub const RULES: &str = "REVIEW.md";
pub const FIX: &str = "fix.diff";
pub const FINDINGS: &str = "findings.json";

/// The folder of a review, in `parent`. It is deleted when dropped.
pub fn for_review(git: &RepoGit, change: &Merged, parent: &Path) -> Result<TempDir, String> {
    let folder = new(parent)?;
    let at = |name: &str| folder.path().join(name).to_string_lossy().into_owned();
    let index = [("GIT_INDEX_FILE", at("index")), ("GIT_LFS_SKIP_SMUDGE", "1".to_owned())];
    run_with(git, &["read-tree", &change.commit], &index)?;
    let prefix = format!("--prefix={}/", at(CODE));
    run_with(git, &["checkout-index", "--all", "--quiet", &prefix], &index)?;
    std::fs::remove_file(at("index")).map_err(|error| error.to_string())?;
    write(folder.path(), CHANGE, &diff(git, change)?)?;
    let has_rules = run_with(git, &["ls-tree", "--name-only", &change.base, "--", RULES], &[])?;
    if !has_rules.is_empty() {
        let rules = run_with(git, &["show", &format!("{}:{RULES}", change.base)], &[])?;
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
