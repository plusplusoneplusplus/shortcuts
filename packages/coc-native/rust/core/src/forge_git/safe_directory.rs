//! The global `safe.directory` entry Git for Windows needs before it opens a
//! repository reached through the WSL UNC share — was forge's
//! `git/safe-directory.ts`.
//!
//! Resolving the entry is pure; the default distro (the one input that needs a
//! `wsl.exe` spawn) is resolved by the caller first. Ensuring it reads the
//! global list once and appends with `--add` when missing; an entry that was
//! ensured is cached for the life of the process.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use coc_base::paths::{
    is_linux_absolute_path, parse_wsl_unc_path, to_forward_slashes, trim_trailing_path_separators,
};
use coc_base::workspace;

use crate::git::config::{global_config_add, global_config_get_all};
use crate::git::{GitCommandOptions, GitError};

/// The multi-valued global key Git for Windows checks before opening a repo.
const SAFE_DIRECTORY_KEY: &str = "safe.directory";

fn normalize_linux_path(linux_path: &str) -> String {
    let forward = to_forward_slashes(linux_path);
    let normalized = trim_trailing_path_separators(&forward);
    if normalized.is_empty() {
        "/".to_owned()
    } else {
        normalized.to_owned()
    }
}

fn build_entry(host: &str, distro: &str, linux_path: &str) -> String {
    format!("%(prefix)///{}/{distro}{}", host.to_lowercase(), normalize_linux_path(linux_path))
}

/// `^\\(wsl$|wsl.localhost)\\([^\\]+)(?:\\(.*))?$` (case-insensitive):
/// host as spelled, distro, and the rest (`.` stops at line terminators).
fn match_unc(repo_root: &str) -> Option<(String, String, Option<String>)> {
    let rest = repo_root.strip_prefix("\\\\")?;
    let lower = rest.to_ascii_lowercase();
    let host_len = if lower.starts_with("wsl$\\") {
        4
    } else if lower.starts_with("wsl.localhost\\") {
        13
    } else {
        return None;
    };
    let host = &rest[..host_len];
    let after = &rest[host_len + 1..];
    let (distro, remainder) = match after.find('\\') {
        Some(index) => (&after[..index], Some(&after[index + 1..])),
        None => (after, None),
    };
    if distro.is_empty() {
        return None;
    }
    if remainder.is_some_and(|r| r.contains(['\n', '\r', '\u{2028}', '\u{2029}'])) {
        return None;
    }
    Some((host.to_owned(), distro.to_owned(), remainder.map(str::to_owned)))
}

/// Whether resolving `repo_root`'s entry needs the default WSL distro.
pub fn needs_default_distro(repo_root: &str, win32: bool) -> bool {
    win32 && match_unc(repo_root).is_none() && is_linux_absolute_path(repo_root)
}

/// `resolveGitSafeDirectory`: the entry for a WSL-hosted repository on
/// Windows, `None` everywhere else.
pub fn resolve_entry(repo_root: &str, win32: bool, default_distro: Option<&str>) -> Option<String> {
    if !win32 {
        return None;
    }
    if let Some((host, distro, rest)) = match_unc(repo_root) {
        let linux_path = match rest {
            Some(rest) => format!("/{}", to_forward_slashes(&rest)),
            None => "/".to_owned(),
        };
        return Some(build_entry(&host, &distro, &linux_path));
    }
    if is_linux_absolute_path(repo_root) {
        let distro = default_distro.filter(|d| !d.is_empty())?;
        return Some(build_entry("wsl$", distro, repo_root));
    }
    let unc = parse_wsl_unc_path(repo_root)?;
    Some(build_entry("wsl$", &unc.distro, &unc.linux_path))
}

static ENSURED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
/// Serialises the read-then-append, so concurrent callers append once.
static ENSURING: Mutex<()> = Mutex::new(());

/// [`resolve_entry`] for this machine, asking `wsl.exe` for the default distro
/// when it is needed.
pub async fn entry_for(repo_root: &str) -> Option<String> {
    let win32 = cfg!(windows);
    let distro = if needs_default_distro(repo_root, win32) {
        workspace::default_wsl_distro_async(win32).await
    } else {
        None
    };
    resolve_entry(repo_root, win32, distro.as_deref())
}

/// `clearGitSafeDirectoryCache`.
pub fn clear_cache() {
    ENSURED.lock().unwrap().clear();
}

/// Add `entry` to the global `safe.directory` list unless it is there.
///
/// Every read failure counts as "not configured" (git exits non-zero for an
/// unset key and for a missing global file alike); an append failure is the
/// error, and the entry stays uncached so the next call tries again.
pub fn ensure(entry: Option<&str>) -> Result<(), GitError> {
    let Some(entry) = entry else { return Ok(()) };
    if ENSURED.lock().unwrap().contains(entry) {
        return Ok(());
    }
    let _guard = ENSURING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if ENSURED.lock().unwrap().contains(entry) {
        return Ok(());
    }
    let options = GitCommandOptions::default();
    let configured = global_config_get_all(SAFE_DIRECTORY_KEY, &options)
        .map(|values| values.iter().any(|value| value == entry))
        .unwrap_or(false);
    if !configured {
        global_config_add(SAFE_DIRECTORY_KEY, entry, &options)?;
    }
    ENSURED.lock().unwrap().insert(entry.to_owned());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_entries_like_the_typescript() {
        assert_eq!(resolve_entry(r"\\wsl$\Ubuntu\home\me\repo", false, None), None);
        assert_eq!(
            resolve_entry(r"\\wsl$\Ubuntu\home\me\repo\", true, None).as_deref(),
            Some("%(prefix)///wsl$/Ubuntu/home/me/repo")
        );
        assert_eq!(
            resolve_entry(r"\\WSL.localhost\Debian", true, None).as_deref(),
            Some("%(prefix)///wsl.localhost/Debian/")
        );
        assert_eq!(resolve_entry("/home/me/repo", true, None), None);
        assert_eq!(
            resolve_entry("/home/me/repo/", true, Some("Ubuntu")).as_deref(),
            Some("%(prefix)///wsl$/Ubuntu/home/me/repo")
        );
        assert_eq!(resolve_entry(r"C:\code\repo", true, Some("Ubuntu")), None);
        assert!(needs_default_distro("/home/me", true));
        assert!(!needs_default_distro("/home/me", false));
        assert!(!needs_default_distro(r"\\wsl$\Ubuntu\x", true));
    }

    #[test]
    fn no_entry_is_a_no_op() {
        assert!(ensure(None).is_ok());
    }
}
