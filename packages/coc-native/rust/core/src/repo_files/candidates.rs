//! Git's eligible working-tree paths for tracked content search. Host commands
//! run through the shared Git runner; a checkout inside a WSL distro lists its
//! paths with the distro's own Git, never the host's.

use std::collections::HashSet;
use std::io;
use std::path::{Path, MAIN_SEPARATOR};

use super::RepoFilesError;
use crate::content_search::ContentSearchOptions;
use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::git::{run_git, GitCommandOptions, GitError, GitErrorKind};

const LIST_TIMEOUT_MS: u64 = 15_000;
const LIST_MAX_BYTES: usize = 64 * 1024 * 1024;

fn list_args(include_untracked: bool) -> Vec<String> {
    let mut args = vec!["ls-files", "-z", "--cached"];
    if include_untracked {
        args.extend(["--others", "--exclude-standard"]);
    }
    args.into_iter().map(str::to_owned).collect()
}

fn paths(stdout: &str) -> Vec<String> {
    stdout
        .split('\0')
        .filter(|file| !file.is_empty())
        .map(|file| file.replace(MAIN_SEPARATOR, "/"))
        .collect()
}

/// The paths Git lists in a WSL checkout. Its text is matched here, so one
/// listing is enough.
fn paths_in_wsl(git: &RepoGit, include_untracked: bool) -> Result<Vec<String>, RepoFilesError> {
    let options = ExecOptions {
        timeout_ms: LIST_TIMEOUT_MS,
        max_buffer: Some(LIST_MAX_BYTES),
        ..ExecOptions::exec()
    };
    let listed = git.exec(&list_args(include_untracked), &options);
    listed
        .map(|stdout| paths(&stdout))
        .map_err(|error| RepoFilesError::TrackedUnavailable(error.to_string()))
}

/// Candidates are never cached: Git reads the current index and working tree.
pub fn tracked_content_candidates(
    root: &Path,
    query: &str,
    options: &ContentSearchOptions,
    include_untracked: bool,
) -> Result<Vec<String>, RepoFilesError> {
    let git = RepoGit::open(root.to_string_lossy(), None);
    if git.is_wsl() {
        return paths_in_wsl(&git, include_untracked);
    }
    let limits = GitCommandOptions {
        timeout_ms: LIST_TIMEOUT_MS,
        max_buffer_bytes: LIST_MAX_BYTES,
        ..Default::default()
    };
    // Git folds non-ASCII case only under a UTF-8 locale, which the caller may
    // not have, so case-insensitive queries with non-ASCII text are not narrowed.
    if query.is_empty()
        || query.contains(['\0', '\n', '\r'])
        || include_untracked
        || options.regex
        || (!options.case_sensitive && !query.is_ascii())
    {
        let stdout = run_git(root, &list_args(include_untracked), &limits)
            .map_err(|error| RepoFilesError::TrackedUnavailable(candidate_error(error, &limits)))?;
        return Ok(paths(&stdout));
    }
    // One staged enumeration validates the repository and supplies symlinks.
    // The plain ls-files output is unused when grep selects the regular files.
    let stage_args = ["ls-files".into(), "--stage".into(), "-z".into(), "--cached".into()];
    let mut args = vec!["grep", "-l", "-z"];
    let folded;
    let pattern = if options.case_sensitive {
        args.push("-F");
        query
    } else {
        args.push("-i");
        match unicode_fold_pattern(query) {
            Some(regex) => {
                args.push("-E");
                folded = regex;
                folded.as_str()
            }
            None => {
                args.push("-F");
                query
            }
        }
    };
    args.extend(["--", pattern]);
    // Exit 1 means no matching files, rather than an unavailable search.
    let mut grep_limits =
        GitCommandOptions { timeout_ms: 60_000, success_exit_codes: vec![1], ..limits.clone() };
    let mut args = args.into_iter().map(str::to_owned).collect::<Vec<_>>();
    let exclusions = directory_exclusion_pathspecs(options);
    if !exclusions.is_empty() {
        for variable in [
            "GIT_LITERAL_PATHSPECS",
            "GIT_GLOB_PATHSPECS",
            "GIT_NOGLOB_PATHSPECS",
            "GIT_ICASE_PATHSPECS",
        ] {
            grep_limits.env.push((variable.into(), "0".into()));
        }
        args.extend(exclusions);
    }
    // Only the small index enumeration overlaps grep; there is still one
    // content-reading Git process per search and no shared query state.
    let (stage, stdout) = std::thread::scope(|scope| {
        let grep = scope.spawn(|| run_git(root, &args, &grep_limits));
        let stage = run_git(root, &stage_args, &limits);
        (stage, grep.join().expect("Git candidate worker panicked"))
    });
    let stage = stage
        .map_err(|error| RepoFilesError::TrackedUnavailable(candidate_error(error, &limits)))?;
    let stdout = stdout.map_err(|error| io::Error::other(candidate_error(error, &grep_limits)))?;
    let mut files = paths(&stdout);
    // Git grep skips symlink targets; the native matcher must still see them.
    let mut seen: HashSet<String> = files.iter().cloned().collect();
    for entry in stage.split('\0').filter(|entry| entry.starts_with("120000 ")) {
        if let Some((_, path)) = entry.split_once('\t') {
            let path = path.replace(MAIN_SEPARATOR, "/");
            if seen.insert(path.clone()) {
                files.push(path);
            }
        }
    }
    Ok(files)
}

fn directory_exclusion_pathspecs(options: &ContentSearchOptions) -> Vec<String> {
    // Git pathspecs and native override globs differ. Only translate literal
    // root-relative directory/** rules; keep mixed/negated rules and scoped
    // queries entirely with the native matcher so rule ordering stays intact.
    if options.path.as_deref().is_some_and(|path| !path.is_empty()) {
        return Vec::new();
    }
    let mut pathspecs = Vec::new();
    for glob in &options.exclude {
        let Some(directory) = glob.strip_prefix('/').unwrap_or(glob).strip_suffix("/**") else {
            return Vec::new();
        };
        if !directory.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        }) {
            return Vec::new();
        }
        pathspecs.push(format!(":(top,glob,exclude){directory}/**"));
    }
    pathspecs
}

fn candidate_error(error: GitError, limits: &GitCommandOptions) -> String {
    let detail = match error.kind {
        GitErrorKind::Timeout => format!("timed out after {} ms", limits.timeout_ms),
        GitErrorKind::MaxBuffer | GitErrorKind::BlobTooLarge => {
            format!("output exceeded {} bytes", limits.max_buffer_bytes)
        }
        GitErrorKind::Spawn => "could not start or wait for Git".to_owned(),
        GitErrorKind::Exit(Some(code)) => format!("exit code {code}"),
        GitErrorKind::Exit(None) => "terminated without an exit code".to_owned(),
        GitErrorKind::Cancelled => "cancelled".to_owned(),
        GitErrorKind::Repository => "could not read repository".to_owned(),
    };
    if error.stderr.is_empty() {
        format!("{error}{detail}")
    } else {
        format!("{error} ({detail})")
    }
}

/// ASCII `k` and `s` also match U+212A and U+017F under the matcher's Unicode
/// case folding, which `git grep -i` only does in a UTF-8 locale. Spell those
/// alternatives out as bytes so the result does not depend on the locale.
fn unicode_fold_pattern(query: &str) -> Option<String> {
    if !query.contains(['k', 'K', 's', 'S']) {
        return None;
    }
    let mut pattern = String::new();
    for c in query.chars() {
        match c {
            'k' | 'K' => pattern.push_str("(k|K|\u{212a})"),
            's' | 'S' => pattern.push_str("(s|S|\u{17f})"),
            '\\' | '.' | '[' | ']' | '{' | '}' | '(' | ')' | '*' | '+' | '?' | '^' | '$' | '|' => {
                pattern.push('\\');
                pattern.push(c);
            }
            _ => pattern.push(c),
        }
    }
    Some(pattern)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use coc_base::workspace::{ExecutionContext, Host};

    use super::*;
    use crate::forge_git::transport::{Invocation, Route, Spawner};

    const REPO: &str = r"\\wsl$\Ubuntu\home\tester\repo";

    struct Distro {
        answer: Result<String, GitErrorKind>,
        calls: Mutex<Vec<Invocation>>,
    }

    impl Spawner for Distro {
        fn run(&self, invocation: &Invocation) -> Result<String, GitError> {
            self.calls.lock().unwrap().push(invocation.clone());
            let answer = self.answer.clone();
            answer.map_err(|kind| GitError::from_parts(kind, &invocation.error_args, "no repo"))
        }
    }

    /// What a WSL checkout lists when its distro's Git gives `answer`, and the
    /// command that asked.
    fn list(
        answer: Result<&str, GitErrorKind>,
        include_untracked: bool,
    ) -> (Result<Vec<String>, RepoFilesError>, Invocation) {
        let distro = Distro { answer: answer.map(str::to_owned), calls: Default::default() };
        let context = ExecutionContext::Wsl {
            linux_working_directory: "/home/tester/repo".into(),
            distro: Some("Ubuntu".into()),
            original_working_directory: REPO.into(),
        };
        let route = Route::from_context(context, Some(r"C:\Windows"));
        let host = Host { win32: true, default_distro: Some("Ubuntu".into()) };
        let listed =
            paths_in_wsl(&RepoGit::new(REPO, route, &distro, None, host), include_untracked);
        let mut calls = distro.calls.into_inner().unwrap();
        assert_eq!(calls.len(), 1);
        (listed, calls.remove(0))
    }

    #[test]
    fn a_wsl_checkout_is_listed_by_the_git_of_its_distro() {
        let (listed, call) = list(Ok("ignored/a.txt\0space name.txt\0é🎯.txt\0"), false);
        assert_eq!(listed.unwrap(), ["ignored/a.txt", "space name.txt", "é🎯.txt"]);
        assert!(call.program.ends_with("wsl.exe"));
        let args = "-C /home/tester/repo ls-files -z --cached";
        assert!(call.argv.join(" ").ends_with(args), "{:?}", call.argv);
        assert_eq!((call.options.timeout_ms, call.options.max_buffer_bytes), (15_000, 64 << 20));

        let (listed, call) = list(Ok(""), true);
        assert!(listed.unwrap().is_empty());
        assert!(call.argv.join(" ").ends_with("--cached --others --exclude-standard"));
    }

    #[test]
    fn a_wsl_checkout_that_cannot_be_listed_makes_tracked_search_unavailable() {
        let error = list(Err(GitErrorKind::Exit(Some(128))), false).0.unwrap_err();
        assert!(matches!(error, RepoFilesError::TrackedUnavailable(_)));
        assert!(error.to_string().contains("no repo"), "{error}");
    }

    #[test]
    fn only_equivalent_literal_directory_exclusions_are_pushed_to_git() {
        let mut options = ContentSearchOptions {
            exclude: vec!["src/data/**".into(), "/build-output/**".into()],
            ..Default::default()
        };
        assert_eq!(
            directory_exclusion_pathspecs(&options),
            [":(top,glob,exclude)src/data/**", ":(top,glob,exclude)build-output/**"]
        );
        for glob in [
            "**/data/**",
            "*.txt",
            "!src/data/keep.txt",
            "src/*/**",
            "src/[ab]/**",
            "src/{a,b}/**",
            "./src/data/**",
            "../data/**",
            "src//data/**",
            "src\\data/**",
            "src/data/**/",
            "src/space name/**",
            "src/data",
        ] {
            options.exclude = vec!["src/data/**".into(), glob.into()];
            assert!(directory_exclusion_pathspecs(&options).is_empty(), "{glob}");
        }
        options.exclude = vec!["src/data/**".into()];
        options.path = Some("src".into());
        assert!(directory_exclusion_pathspecs(&options).is_empty());
    }

    #[test]
    fn blank_git_failures_report_the_failure_kind_and_resource_limit() {
        let limits =
            GitCommandOptions { timeout_ms: 60_000, max_buffer_bytes: 1024, ..Default::default() };
        for (kind, detail) in [
            (GitErrorKind::Timeout, "timed out after 60000 ms"),
            (GitErrorKind::MaxBuffer, "output exceeded 1024 bytes"),
            (GitErrorKind::Spawn, "could not start or wait for Git"),
            (GitErrorKind::Exit(Some(2)), "exit code 2"),
            (GitErrorKind::Exit(None), "terminated without an exit code"),
            (GitErrorKind::Cancelled, "cancelled"),
            (GitErrorKind::Repository, "could not read repository"),
        ] {
            let error = GitError::from_parts(kind, &["grep".into()], "");
            assert_eq!(candidate_error(error, &limits), format!("git grep failed: {detail}"));
        }
        let error = GitError::from_parts(
            GitErrorKind::Exit(Some(2)),
            &["grep".into()],
            "fatal: bad pattern",
        );
        assert_eq!(
            candidate_error(error, &limits),
            "git grep failed: fatal: bad pattern (exit code 2)"
        );
    }
}
