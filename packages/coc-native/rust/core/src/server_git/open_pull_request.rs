//! Opening a pull request: was coc's `create-pull-request-service.ts`. The
//! caller finds the remote ([`Checkout::origin`]), signs in, pushes a branch
//! ([`publish`], Git only) and has the provider open it ([`open`]).
//!
//! Without `commits` the current branch is pushed. With them, the commits are
//! replayed onto the remote's base on a new branch, and the checkout, its
//! branch and its uncommitted work stay as they are. Whatever fails before the
//! push is cleaned up; the branch stays once it is pushed.

use std::time::Duration;

use super::create_pr::{
    auto_merge_failure, branch_base_name, detect_pull_request_provider, error_text,
    is_auth_refusal, is_transient_auto_merge_failure, not_authorized_message,
};
use crate::forge_git::pull_request::{InMemoryPick, PullRequestGit};
use crate::forge_git::repo::{RepoGit, RepoGitError, RepoResult};
use crate::forge_git::safe_directory;
use crate::forge_utils::js_trim;
use crate::preferences::Val;
use crate::providers::{
    CreatePullRequestInput, Id, ProviderError, PullRequestsService, SearchCriteria,
};
use crate::ralph::json::Js;

/// Waits between auto-merge attempts after a passing refusal.
const RETRY_DELAYS: [Duration; 3] =
    [Duration::from_secs(2), Duration::from_secs(4), Duration::from_secs(6)];
/// Wait before the pull request is read once more when auto-merge shows off.
const READ_BACK_DELAY: Duration = Duration::from_millis(1500);

/// Why no pull request was opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refused {
    pub code: &'static str,
    pub message: String,
    /// The commit whose cherry-pick conflicted.
    pub commit: Option<String>,
    /// For `not-authorized`: the provider, and what the host refused.
    pub refusal: Option<(&'static str, &'static str)>,
}

impl Refused {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), commit: None, refusal: None }
    }

    /// `{ refused: { code, message, commit?, provider?, step? } }`.
    pub fn to_js(&self) -> Js {
        let mut refused = Js::obj(vec![
            ("code", Js::str(self.code)),
            ("message", Js::str(self.message.as_str())),
        ]);
        if let Some(commit) = &self.commit {
            refused.set("commit", Js::str(commit.as_str()));
        }
        if let Some((provider, step)) = self.refusal {
            refused.set("provider", Js::str(provider));
            refused.set("step", Js::str(step));
        }
        Js::obj(vec![("refused", refused)])
    }

    /// `text` as `not-authorized` when the remote refused the credentials.
    fn by_remote(probe: &Val, text: String, provider: &'static str, step: &'static str) -> Self {
        if !is_auth_refusal(probe) {
            return Self::new("command-failed", text);
        }
        let message = not_authorized_message(provider, &text);
        Self { refusal: Some((provider, step)), ..Self::new("not-authorized", message) }
    }
}

type Outcome<T> = Result<T, Refused>;

/// What to open.
#[derive(Clone, Debug, Default)]
pub struct Submission {
    title: String,
    body: String,
    base: Option<String>,
    draft: bool,
    auto_merge: bool,
    merge_method: String,
    /// Commits to replay, and the selection as the caller wrote it.
    commits: Option<(Vec<String>, String)>,
    branch: Option<String>,
}

impl Submission {
    /// From `{ title, body?, base?, draft?, autoMerge?, mergeMethod?, commits?, branch? }`.
    pub fn from_js(input: &Js) -> Outcome<Self> {
        let text = |key: &str| match input.prop(key) {
            Js::Str(text) => text,
            _ => String::new(),
        };
        let filled = |key: &str| Some(js_trim(&text(key)).to_owned()).filter(|t| !t.is_empty());
        let on = |key: &str| input.prop(key) == Js::Bool(true);
        let invalid = |message: String| Refused::new("invalid-input", message);
        let title =
            filled("title").ok_or_else(|| invalid("A pull request title is required.".into()))?;
        let method = input.prop("mergeMethod");
        let merge_method = match &method {
            Js::Undef | Js::Null => "merge".to_owned(),
            Js::Str(name) if ["merge", "squash", "rebase"].contains(&name.as_str()) => name.clone(),
            other => {
                let name = other.stringify().unwrap_or_default();
                return Err(invalid(format!(
                    "Invalid mergeMethod {name}; use merge, squash, or rebase."
                )));
            }
        };
        let spec = input.prop("commits");
        let tokens: Vec<String> = match &spec {
            Js::Str(list) => list.split(',').map(str::to_owned).collect(),
            Js::Arr(items) => items.iter().map(Js::js_string).collect(),
            _ => Vec::new(),
        };
        let tokens: Vec<String> =
            tokens.iter().map(|t| js_trim(t).to_owned()).filter(|t| !t.is_empty()).collect();
        // A list of nothing but commas is still a selection, of no commits.
        let chosen = match &spec {
            Js::Str(list) => !js_trim(list).is_empty(),
            _ => !tokens.is_empty(),
        };
        Ok(Self {
            title,
            body: text("body"),
            base: filled("base"),
            draft: on("draft"),
            auto_merge: on("autoMerge"),
            merge_method,
            commits: chosen.then(|| (tokens, spec.stringify().unwrap_or_default())),
            branch: filled("branch"),
        })
    }
}

/// The remote a pull request goes to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    pub remote_url: String,
    /// `github` or `ado`.
    pub provider: &'static str,
}

/// The repository a pull request is opened from.
#[derive(Clone, Debug, Default)]
pub struct Checkout {
    pub root: String,
    /// Its [`safe_directory::entry_for`].
    pub safe_directory: Option<String>,
}

impl Checkout {
    fn open(&self) -> RepoGit<'static> {
        RepoGit::open(self.root.as_str(), self.safe_directory.clone())
    }

    /// `git config --get remote.origin.url`.
    pub fn remote_url(&self) -> RepoResult<String> {
        PullRequestGit::new(&self.open(), Vec::new()).remote_url()
    }

    pub fn origin(&self) -> Outcome<Origin> {
        let unknown = |message: String| Refused::new("unknown-remote", message);
        let remote_url = self.remote_url().map_err(|_| {
            unknown(format!("The repository at {} has no `origin` remote.", self.root))
        })?;
        let provider = detect_pull_request_provider(&remote_url).map_err(unknown)?;
        Ok(Origin { remote_url, provider })
    }
}

/// A branch on the remote, ready for a pull request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Published {
    pub branch: String,
    pub base: String,
}

fn git<T>(result: RepoResult<T>) -> Outcome<T> {
    result.map_err(|error| Refused::new("command-failed", error_text(&git_probe(&error))))
}

fn git_probe(error: &RepoGitError) -> Val {
    Val::Obj(vec![("message".to_owned(), Val::Str(error.to_string()))])
}

fn conflict(what: &str, base: &str, commit: Option<&str>) -> Refused {
    let message = format!(
        "{what} onto origin/{base} conflicted. The run was aborted and cleaned up; fix or rebase \
         the source commits yourself, then try again."
    );
    Refused { commit: commit.map(str::to_owned), ..Refused::new("conflict", message) }
}

fn push(repo: &PullRequestGit, provider: &'static str, branch: &str) -> Outcome<()> {
    repo.push_branch(branch).map(drop).map_err(|error| {
        let probe = git_probe(&error);
        Refused::by_remote(&probe, error_text(&probe), provider, "push")
    })
}

/// Push the branch the pull request is opened from. `network_env` signs Git
/// in. Runs Git to its end on this thread, clean-up included.
pub fn publish(
    checkout: &Checkout,
    submission: &Submission,
    provider: &'static str,
    network_env: &[(String, String)],
) -> Outcome<Published> {
    let repo = checkout.open();
    let repo = PullRequestGit::new(&repo, network_env.to_vec());
    let base = submission.base.clone().unwrap_or_else(|| repo.default_branch());
    let branch = match &submission.commits {
        None => publish_current(&repo, provider, &base)?,
        Some((tokens, spec)) => {
            let commits = resolve_commits(&repo, tokens, spec)?;
            git(repo.fetch_branch(&base))?;
            let branch = new_branch(&repo, submission.branch.as_deref(), &commits[0])?;
            // Git 2.40+ replays the commits in the object database: no checkout
            // of the whole repo, and nothing to clean up on a conflict.
            match git(repo.pick_commits_in_memory(&base, &commits))? {
                InMemoryPick::Conflict(sha) => {
                    return Err(conflict(&format!("Cherry-picking {sha}"), &base, Some(&sha)));
                }
                InMemoryPick::Picked(tip) => {
                    git(repo.create_branch(&branch, &tip))?;
                    if let Err(refused) = push(&repo, provider, &branch) {
                        let _ = repo.delete_branch(&branch);
                        return Err(refused);
                    }
                }
                InMemoryPick::Unsupported => {
                    publish_from_worktree(&repo, provider, network_env, &branch, &base, &commits)?;
                }
            }
            branch
        }
    };
    Ok(Published { branch, base })
}

fn publish_current(repo: &PullRequestGit, provider: &'static str, base: &str) -> Outcome<String> {
    let branch = git(repo.current_branch())?;
    if branch.is_empty() || branch == "HEAD" {
        let message = "HEAD is detached; check out a branch or pass `commits`.";
        return Err(Refused::new("detached-head", message));
    }
    if branch == base {
        let quoted = Js::str(base).stringify().unwrap_or_default();
        return Err(Refused::new(
            "on-base-branch",
            format!(
                "The current branch is the base branch {quoted}. Pass `commits` to open a PR from \
                 specific commits instead."
            ),
        ));
    }
    let local = git(repo.head_sha())?;
    if git(repo.remote_branch_sha(&branch))? != local {
        push(repo, provider, &branch)?;
    }
    Ok(branch)
}

/// The commits `tokens` name, oldest first; never empty.
fn resolve_commits(repo: &PullRequestGit, tokens: &[String], spec: &str) -> Outcome<Vec<String>> {
    let commits = match tokens {
        [range] if range.contains("..") => git(repo.commits_in_range(range))?,
        tokens => {
            let shas = tokens.iter().map(|token| git(repo.resolve_commit(token)));
            let shas = shas.collect::<Outcome<Vec<_>>>()?;
            match shas.len() {
                0 | 1 => shas,
                _ => git(repo.order_commits(&shas))?,
            }
        }
    };
    if commits.is_empty() {
        let message = format!("The commit selection {spec} resolved to no commits.");
        return Err(Refused::new("no-commits", message));
    }
    Ok(commits)
}

/// `named`, else a name from the `first` commit, with a number when it is taken.
fn new_branch(repo: &PullRequestGit, named: Option<&str>, first: &str) -> Outcome<String> {
    let name = match named {
        Some(name) => name.to_owned(),
        None => {
            let short = git(repo.short_sha(first))?;
            branch_base_name(&short, &git(repo.commit_subject(first))?)
        }
    };
    let taken = |branch: &str| {
        repo.ref_exists(&format!("refs/heads/{branch}"))
            || repo.ref_exists(&format!("refs/remotes/origin/{branch}"))
    };
    let mut branch = name.clone();
    let mut next = 2;
    while taken(&branch) {
        branch = format!("{name}-{next}");
        next += 1;
    }
    Ok(branch)
}

/// Replay `commits` in a temporary worktree, for what
/// [`PullRequestGit::pick_commits_in_memory`] does not support.
fn publish_from_worktree(
    repo: &PullRequestGit,
    provider: &'static str,
    network_env: &[(String, String)],
    branch: &str,
    base: &str,
    commits: &[String],
) -> Outcome<()> {
    let temporary = tempfile::Builder::new().prefix("coc-pr-").tempdir();
    let temporary = temporary.map_err(|error| {
        Refused::new("command-failed", format!("Could not make a temporary folder: {error}"))
    })?;
    let folder = temporary.path().join("worktree");
    let folder = git(repo.add_worktree(branch, &folder.to_string_lossy(), base))?;
    // A distro's worktree has a share path, which names its distro.
    let safe_directory = safe_directory::resolve_entry(&folder, cfg!(windows), None);
    let worktree = RepoGit::open(folder.as_str(), safe_directory);
    let worktree = PullRequestGit::new(&worktree, network_env.to_vec());
    let pushed =
        pick_and_rebase(&worktree, base, commits).and_then(|()| push(&worktree, provider, branch));
    let _ = repo.remove_worktree(&folder);
    if pushed.is_err() {
        let _ = repo.delete_branch(branch);
    }
    pushed
}

fn pick_and_rebase(worktree: &PullRequestGit, base: &str, commits: &[String]) -> Outcome<()> {
    for sha in commits {
        if worktree.cherry_pick(sha).is_ok() {
            continue;
        }
        // A pick with nothing to add leaves CHERRY_PICK_HEAD and a clean tree.
        if worktree.ref_exists("CHERRY_PICK_HEAD") && git(worktree.status())?.is_empty() {
            git(worktree.skip_cherry_pick())?;
            continue;
        }
        let _ = worktree.abort_cherry_pick();
        return Err(conflict(&format!("Cherry-picking {sha}"), base, Some(sha)));
    }
    git(worktree.fetch_branch(base))?;
    if worktree.rebase(base).is_err() {
        let _ = worktree.abort_rebase();
        return Err(conflict("Rebasing", base, None));
    }
    Ok(())
}

/// Open the pull request of a published branch, or find the open one, and turn
/// auto-merge on when asked. Answers coc's `CreatePullRequestResult`.
pub async fn open<S: PullRequestsService>(
    service: &S,
    provider: &'static str,
    submission: &Submission,
    published: &Published,
) -> Outcome<Js> {
    let refused = |what: &str, error: ProviderError| {
        let probe = provider_probe(&error);
        let text = format!("Could not {what}: {}", error_text(&probe));
        Refused::by_remote(&probe, text, provider, "pull-request")
    };
    let (branch, base) = (&published.branch, &published.base);
    let criteria = SearchCriteria {
        status: Some("open".into()),
        scope: Some("all".into()),
        source_branch: Some(branch.clone()),
        target_branch: Some(base.clone()),
        top: Some(1),
        ..SearchCriteria::default()
    };
    let found = service.list_pull_requests("", Some(&criteria)).await;
    let found = found.map_err(|error| refused("find the open pull request", error))?;
    let existing = !found.is_empty();
    let pull = match found.into_iter().next() {
        Some(pull) => pull,
        None => {
            let input = CreatePullRequestInput {
                title: submission.title.clone(),
                description: Some(submission.body.clone()),
                source_branch: branch.clone(),
                target_branch: base.clone(),
                is_draft: Some(submission.draft),
                reviewer_ids: None,
                labels: None,
            };
            let created = service.create_pull_request("", &input).await;
            created.map_err(|error| refused("create the pull request", error))?
        }
    };
    let auto_merge = if submission.auto_merge {
        enable_auto_merge(service, &Id::Num(pull.number), &submission.merge_method).await
    } else {
        Js::obj(vec![("requested", Js::Bool(false)), ("enabled", Js::Bool(false))])
    };
    Ok(Js::obj(vec![
        ("url", Js::Str(pull.url)),
        ("id", Js::Num(pull.number as f64)),
        ("provider", Js::str(provider)),
        ("branch", Js::str(branch.as_str())),
        ("base", Js::str(base.as_str())),
        ("existing", Js::Bool(existing)),
        ("autoMerge", auto_merge),
    ]))
}

/// The fields of the error Node's wrappers throw for `error` that the rules in
/// [`super::create_pr`] read.
fn provider_probe(error: &ProviderError) -> Val {
    let text = |value: &str| Val::Str(value.to_owned());
    let mut probe = vec![("message", text(&error.message()))];
    match error {
        ProviderError::Http { status, error_kind, .. } => {
            probe.push(("status", Val::Num(f64::from(*status))));
            probe.push(("errorKind", text(error_kind)));
        }
        ProviderError::AutoMergeRefused { reason, transient, .. } => {
            probe.push(("name", text("AutoMergeRefusedError")));
            probe.push(("reason", text(reason)));
            probe.push(("transient", Val::Bool(*transient)));
        }
        _ => {}
    }
    Val::Obj(probe.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

fn not_enabled(reason: &str, warning: impl Into<String>) -> Js {
    Js::obj(vec![
        ("requested", Js::Bool(true)),
        ("enabled", Js::Bool(false)),
        ("reason", Js::str(reason)),
        ("warning", Js::str(warning)),
    ])
}

async fn enable_auto_merge<S: PullRequestsService>(service: &S, id: &Id, method: &str) -> Js {
    if !service.capabilities().set_auto_merge {
        let warning = "This provider does not support auto-merge; it was not enabled.";
        return not_enabled("unsupported", warning);
    }
    // Right after a pull request opens, GitHub may refuse while it has not seen
    // its checks yet (it looks "clean") or not finished its merge state.
    let mut delays = RETRY_DELAYS.into_iter();
    let mut attempts = 1;
    while let Err(error) = service.set_auto_merge("", id, true, Some(method)).await {
        let probe = provider_probe(&error);
        let delay = delays.next().filter(|_| is_transient_auto_merge_failure(&probe));
        let Some(delay) = delay else {
            let failure = auto_merge_failure(&probe, attempts).stringify();
            return Js::parse(&failure).unwrap_or_default();
        };
        attempts += 1;
        tokio::time::sleep(delay).await;
    }
    read_back(service, id, method).await
}

/// Auto-merge is reported on only when the provider shows it on.
async fn read_back<S: PullRequestsService>(service: &S, id: &Id, method: &str) -> Js {
    let mut state = None;
    for read in 0..2 {
        if read > 0 {
            tokio::time::sleep(READ_BACK_DELAY).await;
        }
        state = match service.get_pull_request("", id, false).await {
            Ok(pull) => pull.auto_merge,
            Err(error) => {
                let text = error_text(&provider_probe(&error));
                return not_enabled(
                    "unconfirmed",
                    format!(
                        "Auto-merge was requested and the provider accepted it, but reading the \
                         pull request back failed, so it is not confirmed on: {text}"
                    ),
                );
            }
        };
        // A provider that reports no auto-merge state: trust the accepted call.
        if state.as_ref().is_none_or(|state| state.enabled) {
            break;
        }
    }
    if state.as_ref().is_some_and(|state| !state.enabled) {
        return not_enabled(
            "not-enabled",
            "The provider accepted the auto-merge request, but the pull request still shows \
             auto-merge off.",
        );
    }
    let mut on = Js::obj(vec![("requested", Js::Bool(true)), ("enabled", Js::Bool(true))]);
    let reported = state.and_then(|state| state.merge_method).filter(|name| !name.is_empty());
    if let Some(reported) = reported {
        on.set("mergeMethod", Js::str(reported.as_str()));
        if reported != method {
            on.set(
                "warning",
                Js::Str(format!(
                    "Auto-merge is on, but with merge method \"{reported}\" instead of \"{method}\"."
                )),
            );
        }
    }
    on
}

#[cfg(test)]
#[path = "open_pull_request_tests.rs"]
mod tests;
