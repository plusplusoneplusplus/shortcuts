//! Pure sandbox release and work-preservation decisions.

use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub enum ReleaseAction {
    Park,
    Remove,
    RefuseUncommittedWork,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LifecycleRoute {
    Ready,
    RestoreParked,
    ReviveRemoved,
    RecoverMissingReady,
    NotFound,
    InvalidState,
    NotReady,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Worktree {
    pub dir: String,
    pub branch: Option<String>,
}

pub fn base_ref_error(value: &[u16]) -> Option<&'static str> {
    if value.len() > 255 {
        return Some("baseRef must be at most 255 characters");
    }
    if value.first() == Some(&u16::from(b'-')) {
        return Some("baseRef must not start with \"-\"");
    }
    if value.iter().any(|&unit| unit <= 0x20 || unit == 0x7f) {
        return Some("baseRef must not contain whitespace or control characters");
    }
    if value.windows(2).any(|pair| pair == [u16::from(b'.'), u16::from(b'.')]) {
        return Some("baseRef must not contain \"..\"");
    }
    None
}

pub fn parse_worktrees(output: &str) -> Vec<Worktree> {
    output
        .replace("\r\n", "\n")
        .split("\n\n")
        .filter_map(|block| {
            let lines: Vec<_> = block.split('\n').collect();
            if lines.contains(&"bare") {
                return None;
            }
            let dir = lines.iter().find_map(|line| line.strip_prefix("worktree "))?;
            if dir.is_empty() {
                return None;
            }
            let branch = lines
                .iter()
                .find_map(|line| line.strip_prefix("branch refs/heads/"))
                .filter(|branch| !branch.is_empty())
                .map(str::to_owned);
            Some(Worktree { dir: dir.to_owned(), branch })
        })
        .collect()
}

pub fn worktree_has_uncommitted_changes(
    output: &str,
    worktree_path: &str,
    worktree_paths: &[String],
) -> bool {
    let current = normalized_path(Path::new(worktree_path));
    let other_paths: Vec<_> = worktree_paths
        .iter()
        .map(|path| normalized_path(Path::new(path)))
        .filter(|path| path != &current)
        .collect();

    // `git status --porcelain -z`: records end in NUL, names are never quoted,
    // and a rename carries its old name as a record of its own.
    let mut records = output.split('\0').filter(|record| !record.is_empty());
    while let Some(record) = records.next() {
        if record.bytes().take(2).any(|column| matches!(column, b'R' | b'C')) {
            records.next();
        }
        let Some(untracked) = record.strip_prefix("?? ") else {
            return true;
        };
        let untracked = untracked.strip_suffix('/').unwrap_or(untracked);
        let nested = normalized_path(&current.join(untracked));
        if !other_paths.iter().any(|other| other.starts_with(&nested)) {
            return true;
        }
    }
    false
}

fn normalized_path(path: &Path) -> PathBuf {
    let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                normalized.push(component.as_os_str());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                normalized.pop();
            }
            std::path::Component::Normal(_) => normalized.push(component.as_os_str()),
        }
    }
    normalized
}

pub fn lifecycle_route(operation: &str, status: &str, root_exists: bool) -> LifecycleRoute {
    match operation {
        "ensure-ready" => match status {
            "ready" if root_exists => LifecycleRoute::Ready,
            "ready" => LifecycleRoute::RecoverMissingReady,
            "parked" => LifecycleRoute::RestoreParked,
            "removed" => LifecycleRoute::ReviveRemoved,
            "" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::NotReady,
        },
        "restore" => match status {
            "ready" => LifecycleRoute::Ready,
            "parked" => LifecycleRoute::RestoreParked,
            "" | "removed" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::InvalidState,
        },
        "revive" => match status {
            "ready" => LifecycleRoute::Ready,
            "removed" => LifecycleRoute::ReviveRemoved,
            "" => LifecycleRoute::NotFound,
            _ => LifecycleRoute::InvalidState,
        },
        _ => LifecycleRoute::InvalidState,
    }
}

pub fn worktree_holds_work(
    uncommitted: bool,
    unpushed_commits: f64,
    unmerged_commits: f64,
) -> bool {
    uncommitted || unpushed_commits > 0.0 || unmerged_commits > 0.0
}

pub fn release_action(
    status: &str,
    park_mode: &str,
    has_unsaved_work: bool,
    force: bool,
    has_uncommitted_work: bool,
) -> ReleaseAction {
    if status == "ready" && (park_mode == "always" || (park_mode == "if-work" && has_unsaved_work))
    {
        ReleaseAction::Park
    } else if !force && has_uncommitted_work {
        ReleaseAction::RefuseUncommittedWork
    } else {
        ReleaseAction::Remove
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_base_refs_in_utf16_units_and_preserves_error_precedence() {
        let validate = |value: &str| base_ref_error(&value.encode_utf16().collect::<Vec<_>>());
        assert_eq!(validate("main"), None);
        assert_eq!(validate(&format!("{}a", "😀".repeat(127))), None);
        assert_eq!(validate(&"😀".repeat(128)), Some("baseRef must be at most 255 characters"));
        assert_eq!(validate("-a .."), Some("baseRef must not start with \"-\""));
        assert_eq!(
            validate("a \u{7f}.."),
            Some("baseRef must not contain whitespace or control characters")
        );
        assert_eq!(validate("a..b"), Some("baseRef must not contain \"..\""));
        assert_eq!(base_ref_error(&[0xd800]), None);
    }

    #[test]
    fn parses_worktree_porcelain_without_bare_entries() {
        let output = "worktree /bare.git\r\nbare\r\n\r\nworktree /one\r\nHEAD abc\r\nbranch refs/heads/topic\r\n\r\nworktree /two\r\ndetached\r\n\r\nworktree \r\n\r\n";
        assert_eq!(
            parse_worktrees(output),
            vec![
                Worktree { dir: "/one".into(), branch: Some("topic".into()) },
                Worktree { dir: "/two".into(), branch: None },
            ]
        );
    }

    #[test]
    fn ignores_only_untracked_directories_containing_another_worktree() {
        let root = tempfile::tempdir().unwrap();
        let current = root.path().join("app");
        let nested = current.join("nested");
        let elsewhere = root.path().join("elsewhere");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(&elsewhere).unwrap();
        let current = current.to_string_lossy().into_owned();
        let nested = nested.to_string_lossy().into_owned();
        let elsewhere = elsewhere.to_string_lossy().into_owned();
        let worktrees = vec![current.clone(), nested];

        assert!(!worktree_has_uncommitted_changes("?? nested/\0", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes("?? other/\0", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes(" M README.md\0", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes("R  a\0old\0", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes("R  a\0?? nested/\0", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes("?? a\"b\nc\0?? nested/\0", &current, &worktrees));
        assert!(!worktree_has_uncommitted_changes("", &current, &worktrees));
        assert!(worktree_has_uncommitted_changes(
            "?? nested/\0",
            &current,
            &[current.clone(), elsewhere]
        ));
    }

    fn git_in(dir: &Path, args: &[&str]) -> String {
        let output =
            std::process::Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    #[test]
    fn real_checkout_with_an_awkward_nested_worktree_name() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path().join("app");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q"]);
        git_in(&repo, &["config", "user.email", "t@example.com"]);
        git_in(&repo, &["config", "user.name", "t"]);
        std::fs::write(repo.join("README.md"), "hi\n").unwrap();
        git_in(&repo, &["add", "."]);
        git_in(&repo, &["commit", "-q", "-m", "init"]);
        let nested = repo.join("Mit Übersicht ä");
        git_in(&repo, &["worktree", "add", "-q", "-b", "side", nested.to_str().unwrap()]);
        let repo_path = repo.to_string_lossy().into_owned();
        let worktrees = vec![repo_path.clone(), nested.to_string_lossy().into_owned()];
        let status = || git_in(&repo, &["status", "--porcelain", "-z", "--untracked-files=all"]);

        assert!(!worktree_has_uncommitted_changes(&status(), &repo_path, &worktrees));
        std::fs::write(repo.join("Übersicht ä.md"), "new\n").unwrap();
        assert!(worktree_has_uncommitted_changes(&status(), &repo_path, &worktrees));
    }

    #[test]
    fn worktree_holds_any_uncommitted_or_unmerged_work() {
        assert!(worktree_holds_work(true, 0.0, 0.0));
        assert!(worktree_holds_work(false, 1.0, 0.0));
        assert!(worktree_holds_work(false, 0.0, 1.0));
        assert!(!worktree_holds_work(false, 0.0, 0.0));
    }

    #[test]
    fn release_action_preserves_existing_park_and_refusal_rules() {
        assert_eq!(release_action("ready", "always", false, false, false), ReleaseAction::Park);
        assert_eq!(release_action("ready", "if-work", true, false, false), ReleaseAction::Park);
        assert_eq!(
            release_action("ready", "if-work", false, false, true),
            ReleaseAction::RefuseUncommittedWork
        );
        assert_eq!(release_action("failed", "always", true, true, true), ReleaseAction::Remove);
        assert_eq!(release_action("parked", "never", true, false, false), ReleaseAction::Remove);
    }

    #[test]
    fn lifecycle_route_handles_ready_restore_and_revival_states() {
        assert_eq!(lifecycle_route("ensure-ready", "ready", true), LifecycleRoute::Ready);
        assert_eq!(
            lifecycle_route("ensure-ready", "ready", false),
            LifecycleRoute::RecoverMissingReady
        );
        assert_eq!(lifecycle_route("ensure-ready", "parked", false), LifecycleRoute::RestoreParked);
        assert_eq!(
            lifecycle_route("ensure-ready", "removed", false),
            LifecycleRoute::ReviveRemoved
        );
        assert_eq!(lifecycle_route("ensure-ready", "preparing", true), LifecycleRoute::NotReady);
        assert_eq!(lifecycle_route("ensure-ready", "", false), LifecycleRoute::NotFound);

        assert_eq!(lifecycle_route("restore", "ready", false), LifecycleRoute::Ready);
        assert_eq!(lifecycle_route("restore", "parked", false), LifecycleRoute::RestoreParked);
        assert_eq!(lifecycle_route("restore", "removed", false), LifecycleRoute::NotFound);
        assert_eq!(lifecycle_route("restore", "failed", false), LifecycleRoute::InvalidState);

        assert_eq!(lifecycle_route("revive", "ready", false), LifecycleRoute::Ready);
        assert_eq!(lifecycle_route("revive", "removed", false), LifecycleRoute::ReviveRemoved);
        assert_eq!(lifecycle_route("revive", "", false), LifecycleRoute::NotFound);
        assert_eq!(lifecycle_route("revive", "parked", false), LifecycleRoute::InvalidState);
    }
}
