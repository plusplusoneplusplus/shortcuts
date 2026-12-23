use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use super::*;
use crate::providers::{
    CancellationToken, Capabilities, CommentThread, Identity, ProviderResult, PullRequest,
    PullRequestAutoMerge, Reviewer, UpdatePullRequestInput,
};

const URL: &str = "https://github.com/example/repo.git";

fn pull(number: i64, auto_merge: Option<PullRequestAutoMerge>) -> PullRequest {
    PullRequest {
        id: Id::Num(number),
        number,
        title: "T".into(),
        description: String::new(),
        author: Identity {
            id: "1".into(),
            display_name: "Me".into(),
            login: None,
            email: None,
            avatar_url: None,
        },
        source_branch: String::new(),
        target_branch: String::new(),
        status: "open".into(),
        is_draft: false,
        created_at: String::new(),
        updated_at: String::new(),
        merged_at: None,
        closed_at: None,
        url: format!("https://github.com/example/repo/pull/{number}"),
        repository_id: String::new(),
        reviewers: Vec::new(),
        labels: Vec::new(),
        head_sha: None,
        base_sha: None,
        mergeability: None,
        auto_merge,
        raw: None,
    }
}

fn shown(enabled: bool, method: Option<&str>) -> ProviderResult<PullRequest> {
    let state = if enabled { "armed" } else { "not-enabled" }.to_owned();
    let merge_method = method.map(str::to_owned);
    let shown = PullRequestAutoMerge {
        enabled,
        state,
        enabled_by: None,
        merge_method,
        blocked_reason: None,
    };
    Ok(pull(42, Some(shown)))
}

/// Answers each call with the next of its list, the last one again and again.
struct Fake {
    open: Vec<PullRequest>,
    create: ProviderResult<PullRequest>,
    auto_merge: Mutex<Vec<ProviderResult<()>>>,
    reads: Mutex<Vec<ProviderResult<PullRequest>>>,
    can_auto_merge: bool,
    calls: Mutex<Vec<String>>,
}

impl Default for Fake {
    fn default() -> Self {
        Fake {
            open: Vec::new(),
            create: Ok(pull(42, None)),
            auto_merge: Mutex::new(vec![Ok(())]),
            reads: Mutex::new(vec![shown(true, None)]),
            can_auto_merge: true,
            calls: Mutex::default(),
        }
    }
}

impl Fake {
    fn called(&self, call: String) {
        self.calls.lock().unwrap().push(call);
    }

    fn next<T: Clone>(list: &Mutex<Vec<T>>) -> T {
        let mut list = list.lock().unwrap();
        if list.len() > 1 {
            list.remove(0)
        } else {
            list[0].clone()
        }
    }
}

impl PullRequestsService for Fake {
    fn capabilities(&self) -> Capabilities {
        Capabilities { set_auto_merge: self.can_auto_merge, ..Capabilities::default() }
    }
    async fn list_pull_requests(
        &self,
        _: &str,
        criteria: Option<&SearchCriteria>,
    ) -> ProviderResult<Vec<PullRequest>> {
        let criteria = criteria.unwrap();
        let (from, to) = (criteria.source_branch.as_deref(), criteria.target_branch.as_deref());
        self.called(format!("list {} into {}", from.unwrap(), to.unwrap()));
        Ok(self.open.clone())
    }
    async fn get_pull_request(&self, _: &str, id: &Id, _: bool) -> ProviderResult<PullRequest> {
        self.called(format!("get {}", id.as_string()));
        Self::next(&self.reads)
    }
    async fn create_pull_request(
        &self,
        _: &str,
        input: &CreatePullRequestInput,
    ) -> ProviderResult<PullRequest> {
        let draft = if input.is_draft == Some(true) { " draft" } else { "" };
        let body = input.description.as_deref().unwrap();
        self.called(format!("create{draft} {}: {body}", input.title));
        self.create.clone()
    }
    async fn set_auto_merge(
        &self,
        _: &str,
        id: &Id,
        enabled: bool,
        method: Option<&str>,
    ) -> ProviderResult<()> {
        self.called(format!("auto-merge {} {enabled} {}", id.as_string(), method.unwrap()));
        Self::next(&self.auto_merge)
    }
    async fn update_pull_request(
        &self,
        _: &str,
        _: &Id,
        _: &UpdatePullRequestInput,
    ) -> ProviderResult<PullRequest> {
        unreachable!()
    }
    async fn get_threads(&self, _: &str, _: &Id) -> ProviderResult<Vec<CommentThread>> {
        unreachable!()
    }
    async fn create_thread(&self, _: &str, _: &Id, _: &str) -> ProviderResult<CommentThread> {
        unreachable!()
    }
    async fn get_reviewers(
        &self,
        _: &str,
        _: &Id,
        _: Option<&CancellationToken>,
    ) -> ProviderResult<Vec<Reviewer>> {
        unreachable!()
    }
    async fn add_reviewers(&self, _: &str, _: &Id, _: &[String]) -> ProviderResult<Vec<Reviewer>> {
        unreachable!()
    }
}

fn submission(input: &str) -> Submission {
    Submission::from_js(&Js::parse(input).unwrap()).unwrap()
}

/// What `open` answers for a branch `topic`, with its calls and how long it waited.
async fn opened(fake: &Fake, input: &str) -> (Result<Js, Refused>, Vec<String>, u64) {
    let published = Published { branch: "topic".into(), base: "main".into() };
    let start = tokio::time::Instant::now();
    let answer = open(fake, "github", &submission(input), &published).await;
    let calls = std::mem::take(&mut *fake.calls.lock().unwrap());
    (answer, calls, start.elapsed().as_millis() as u64)
}

const AUTO: &str = r#"{"title":"T","autoMerge":true,"mergeMethod":"squash"}"#;

fn failing(status: u16, message: &str) -> ProviderError {
    ProviderError::Http { status, message: message.into(), error_kind: "http".into() }
}

#[test]
fn checks_what_it_is_asked_for() {
    let refused = |input: &str| Submission::from_js(&Js::parse(input).unwrap()).unwrap_err();
    assert_eq!(refused(r#"{"title":" "}"#).message, "A pull request title is required.");
    let method = refused(r#"{"title":"T","mergeMethod":"fast"}"#);
    assert_eq!(method.code, "invalid-input");
    assert_eq!(method.message, "Invalid mergeMethod \"fast\"; use merge, squash, or rebase.");
    assert!(submission(r#"{"title":"T","commits":" "}"#).commits.is_none());
    assert!(submission(r#"{"title":"T","commits":[" "]}"#).commits.is_none());
    let list = submission(r#"{"title":"T","commits":"a, b,"}"#).commits;
    assert_eq!(list, Some((vec!["a".into(), "b".into()], "\"a, b,\"".into())));
}

#[tokio::test(start_paused = true)]
async fn opens_a_pull_request_or_finds_the_open_one() {
    let fake = Fake::default();
    let (answer, calls, _) =
        opened(&fake, r#"{"title":" My PR ","body":"Body","draft":true}"#).await;
    assert_eq!(
        answer.unwrap().stringify().unwrap(),
        r#"{"url":"https://github.com/example/repo/pull/42","id":42,"provider":"github","branch":"topic","base":"main","existing":false,"autoMerge":{"requested":false,"enabled":false}}"#
    );
    assert_eq!(calls, ["list topic into main", "create draft My PR: Body"]);

    let fake = Fake { open: vec![pull(9, None)], ..Fake::default() };
    let (answer, calls, _) = opened(&fake, r#"{"title":"T"}"#).await;
    let answer = answer.unwrap();
    assert_eq!((answer.prop("id"), answer.prop("existing")), (Js::Num(9.0), Js::Bool(true)));
    assert_eq!(calls, ["list topic into main"]);
}

#[tokio::test(start_paused = true)]
async fn says_why_the_provider_refused() {
    let create = |error| Fake { create: Err(error), ..Fake::default() };
    let invalid = create(failing(422, "Validation Failed"));
    let refused = opened(&invalid, r#"{"title":"T"}"#).await.0.unwrap_err();
    let message = "Could not create the pull request: Validation Failed";
    assert_eq!(refused, Refused::new("command-failed", message));

    let forbidden = create(failing(403, "Forbidden"));
    let refused = opened(&forbidden, r#"{"title":"T"}"#).await.0.unwrap_err();
    assert_eq!(refused.refusal, Some(("github", "pull-request")));
    let js = refused.to_js().prop("refused");
    assert_eq!(js.prop("code"), Js::str("not-authorized"));
    assert_eq!(js.prop("step"), Js::str("pull-request"));
    assert!(refused.message.contains("Contents and Pull requests set to Read and write"));
}

#[tokio::test(start_paused = true)]
async fn asks_for_auto_merge_again_while_the_refusal_passes() {
    let clean = || ProviderError::auto_merge_refused("in clean status", "clean", true);
    let fake = Fake {
        auto_merge: Mutex::new(vec![Err(clean()), Err(failing(502, "Bad gateway")), Ok(())]),
        reads: Mutex::new(vec![shown(true, Some("squash"))]),
        ..Fake::default()
    };
    let (answer, calls, waited) = opened(&fake, AUTO).await;
    let on = r#"{"requested":true,"enabled":true,"mergeMethod":"squash"}"#;
    assert_eq!(answer.unwrap().prop("autoMerge").stringify().unwrap(), on);
    assert_eq!(calls[2..], [["auto-merge 42 true squash"; 3].as_slice(), &["get 42"]].concat());
    assert_eq!(waited, 6000);

    let fake = Fake { auto_merge: Mutex::new(vec![Err(clean())]), ..Fake::default() };
    let (answer, calls, waited) = opened(&fake, AUTO).await;
    let failed = answer.unwrap().prop("autoMerge");
    assert_eq!(failed.prop("reason"), Js::str("clean"));
    assert!(failed.prop("warning").js_string().contains("in clean status (4 attempts)"));
    assert_eq!((calls.len(), waited), (6, 12_000));

    let lasting = ProviderError::auto_merge_refused("not allowed here", "not-allowed", false);
    let fake = Fake { auto_merge: Mutex::new(vec![Err(lasting)]), ..Fake::default() };
    let (answer, _, waited) = opened(&fake, AUTO).await;
    let failed = answer.unwrap().prop("autoMerge");
    assert_eq!(failed.prop("reason"), Js::str("not-allowed"));
    let warning = "Pull request created, but auto-merge could not be enabled: not allowed here";
    assert_eq!((failed.prop("warning"), waited), (Js::str(warning), 0));

    let fake = Fake { can_auto_merge: false, ..Fake::default() };
    let failed = opened(&fake, AUTO).await.0.unwrap().prop("autoMerge");
    assert_eq!(failed.prop("reason"), Js::str("unsupported"));
}

#[tokio::test(start_paused = true)]
async fn auto_merge_is_on_only_when_the_provider_shows_it() {
    let read = |reads| Fake { reads: Mutex::new(reads), ..Fake::default() };
    let off = read(vec![shown(false, None)]);
    let (answer, calls, waited) = opened(&off, AUTO).await;
    let answer = answer.unwrap().prop("autoMerge");
    assert_eq!(answer.prop("enabled"), Js::Bool(false));
    assert_eq!(answer.prop("reason"), Js::str("not-enabled"));
    assert_eq!((calls.len(), waited), (5, 1500));

    let late = read(vec![shown(false, None), shown(true, Some("merge"))]);
    let answer = opened(&late, AUTO).await.0.unwrap().prop("autoMerge");
    assert_eq!(answer.prop("enabled"), Js::Bool(true));
    let warning = answer.prop("warning").js_string();
    assert!(warning.contains("\"merge\" instead of \"squash\""), "{warning}");

    let failing = read(vec![Err(ProviderError::other("connection lost"))]);
    let answer = opened(&failing, AUTO).await.0.unwrap().prop("autoMerge");
    assert_eq!(answer.prop("reason"), Js::str("unconfirmed"));
    assert!(answer.prop("warning").js_string().ends_with("connection lost"));

    let silent = read(vec![Ok(pull(42, None))]);
    let answer = opened(&silent, AUTO).await.0.unwrap().prop("autoMerge");
    assert_eq!(answer.stringify().unwrap(), r#"{"requested":true,"enabled":true}"#);
}

/// A checkout whose `origin` reads as GitHub and is a folder here.
struct Repo {
    _folder: tempfile::TempDir,
    remote: PathBuf,
    root: PathBuf,
}

fn run(cwd: &Path, args: &[&str]) -> String {
    let output = Command::new("git").args(args).current_dir(cwd).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

impl Repo {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let path = dunce_canonical(folder.path());
        let (remote, root) = (path.join("remote.git"), path.join("repo"));
        run(&path, &["init", "-q", "--bare", "-b", "main", "remote.git"]);
        run(&path, &["init", "-q", "-b", "main", "repo"]);
        let instead = format!("url.{}.insteadOf", remote.to_string_lossy().replace('\\', "/"));
        for (key, value) in [
            ("user.email", "t@example.com"),
            ("user.name", "T"),
            ("commit.gpgsign", "false"),
            ("core.autocrlf", "false"),
            (instead.as_str(), URL),
        ] {
            run(&root, &["config", key, value]);
        }
        run(&root, &["remote", "add", "origin", URL]);
        let repo = Repo { _folder: folder, remote, root };
        repo.commit("file.txt", "base\n", "base");
        repo.git(&["push", "-q", "-u", "origin", "main"]);
        repo
    }

    fn git(&self, args: &[&str]) -> String {
        run(&self.root, args)
    }

    fn commit(&self, file: &str, text: &str, message: &str) -> String {
        std::fs::write(self.root.join(file), text).unwrap();
        self.git(&["add", file]);
        self.git(&["commit", "-q", "-m", message]);
        self.git(&["rev-parse", "HEAD"])
    }

    /// Move the remote's `main`, away from this checkout's.
    fn commit_upstream(&self, file: &str, text: &str) {
        self.git(&["switch", "-q", "-c", "upstream", "origin/main"]);
        self.commit(file, text, "upstream");
        self.git(&["push", "-q", "origin", "upstream:main"]);
        self.git(&["switch", "-q", "main"]);
        self.git(&["branch", "-D", "upstream"]);
    }

    fn checkout(&self) -> Checkout {
        let root = self.root.to_string_lossy().into_owned();
        Checkout { root, safe_directory: None }
    }

    fn publish(&self, input: Js) -> Outcome<Published> {
        let mut input = input;
        input.set("title", Js::str("T"));
        publish(&self.checkout(), &Submission::from_js(&input).unwrap(), "github", &[])
    }

    fn publish_commits(&self, commits: &str) -> Outcome<Published> {
        self.publish(Js::obj(vec![("commits", Js::str(commits))]))
    }

    /// No worktree or branch is left, and the checkout is on `head`.
    fn assert_clean(&self, head: &str) {
        assert_eq!(self.git(&["worktree", "list", "--porcelain"]).matches("worktree ").count(), 1);
        assert_eq!(self.git(&["branch", "--list", "pr/*"]), "");
        assert_eq!(self.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(self.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    }

    fn remote_files(&self, branch: &str) -> String {
        run(&self.remote, &["ls-tree", "--name-only", branch]).replace('\n', " ")
    }
}

/// The folder's real name, without Windows' `\\?\` in front.
fn dunce_canonical(path: &Path) -> PathBuf {
    let real = path.canonicalize().unwrap();
    let text = real.to_string_lossy().into_owned();
    text.strip_prefix(r"\\?\").map_or(real, PathBuf::from)
}

#[test]
fn finds_the_remote_and_its_provider() {
    let repo = Repo::new();
    let origin = repo.checkout().origin().unwrap();
    assert_eq!(origin, Origin { remote_url: URL.into(), provider: "github" });
    repo.git(&["remote", "set-url", "origin", "/srv/git/repo.git"]);
    assert_eq!(repo.checkout().origin().unwrap_err().code, "unknown-remote");
    repo.git(&["remote", "remove", "origin"]);
    let missing = repo.checkout().origin().unwrap_err();
    assert_eq!(missing.code, "unknown-remote");
    assert!(missing.message.ends_with("has no `origin` remote."), "{}", missing.message);
}

#[test]
fn pushes_the_current_branch() {
    let repo = Repo::new();
    let on_base = repo.publish(Js::obj(vec![])).unwrap_err();
    assert_eq!(on_base.code, "on-base-branch");
    repo.git(&["switch", "-q", "-c", "topic"]);
    let sha = repo.commit("a.txt", "a\n", "Add a");
    let published = repo.publish(Js::obj(vec![])).unwrap();
    assert_eq!(published, Published { branch: "topic".into(), base: "main".into() });
    assert_eq!(run(&repo.remote, &["rev-parse", "refs/heads/topic"]), sha);
    // The remote has it already.
    assert_eq!(repo.publish(Js::obj(vec![])).unwrap(), published);
    let release = repo.publish(Js::obj(vec![("base", Js::str(" release "))])).unwrap();
    assert_eq!(release.base, "release");
    repo.git(&["switch", "-q", "--detach"]);
    assert_eq!(repo.publish(Js::obj(vec![])).unwrap_err().code, "detached-head");
}

#[test]
fn replays_commits_onto_the_moved_base() {
    let repo = Repo::new();
    let first = repo.commit("a.txt", "a\n", "Add a");
    let second = repo.commit("b.txt", "b\n", "Add b");
    repo.commit_upstream("b.txt", "b\n");
    std::fs::write(repo.root.join("dirty.txt"), "dirty\n").unwrap();

    // Named newest first; the one already on the base is left out.
    let published = repo.publish_commits(&format!("{second}, {first}")).unwrap();
    assert!(published.branch.ends_with("-add-a"), "{}", published.branch);
    assert_eq!(repo.remote_files(&published.branch), "a.txt b.txt file.txt");
    let ahead = format!("main..{}", published.branch);
    assert_eq!(run(&repo.remote, &["rev-list", "--count", &ahead]), "1");
    assert_eq!(repo.git(&["rev-parse", "HEAD"]), second);
    assert!(repo.root.join("dirty.txt").exists());

    // The name is taken now.
    let again = repo.publish_commits(&format!("{first}~1..{first}")).unwrap();
    assert_eq!(again.branch, format!("{}-2", published.branch));
    let named = Js::obj(vec![("commits", Js::str(&*first)), ("branch", Js::str("mine/x"))]);
    assert_eq!(repo.publish(named).unwrap().branch, "mine/x");
}

#[test]
fn a_conflict_or_an_empty_selection_leaves_nothing_behind() {
    let repo = Repo::new();
    let local = repo.commit("file.txt", "local\n", "Local edit");
    repo.commit_upstream("file.txt", "upstream\n");
    let refused = repo.publish_commits(&local).unwrap_err();
    assert_eq!((refused.code, refused.commit.as_deref()), ("conflict", Some(local.as_str())));
    let expected = format!("Cherry-picking {local} onto origin/main conflicted.");
    assert!(refused.message.starts_with(&expected), "{}", refused.message);
    repo.assert_clean(&local);

    let empty = repo.publish_commits("HEAD..HEAD").unwrap_err();
    let message = "The commit selection \"HEAD..HEAD\" resolved to no commits.";
    assert_eq!(empty, Refused::new("no-commits", message));
    assert_eq!(repo.publish_commits(",").unwrap_err().code, "no-commits");
    assert_eq!(repo.publish_commits("no-such-commit").unwrap_err().code, "command-failed");
}

#[test]
fn a_failed_push_deletes_the_branch() {
    let repo = Repo::new();
    let sha = repo.commit("a.txt", "a\n", "Add a");
    // Fetching works; pushing goes to a folder that is not there.
    let nowhere = repo.root.join("nowhere").to_string_lossy().replace('\\', "/");
    repo.git(&["config", &format!("url.{nowhere}.pushInsteadOf"), URL]);
    let refused = repo.publish_commits(&sha).unwrap_err();
    assert_eq!(refused.code, "command-failed", "{}", refused.message);
    assert!(refused.message.starts_with("git push -u origin pr/"), "{}", refused.message);
    repo.assert_clean(&sha);
}

/// [`publish_from_worktree`] of a branch `pr/x`.
fn from_worktree(repo: &Repo, commits: &[String]) -> Outcome<()> {
    let opened = repo.checkout().open();
    let git = PullRequestGit::new(&opened, Vec::new());
    git.fetch_branch("main").unwrap();
    publish_from_worktree(&git, "github", &[], "pr/x", "main", commits)
}

#[test]
fn an_old_git_replays_them_in_a_worktree() {
    let repo = Repo::new();
    let first = repo.commit("a.txt", "a\n", "Add a");
    let second = repo.commit("b.txt", "b\n", "Add b");
    repo.commit_upstream("b.txt", "b\n");
    from_worktree(&repo, &[first, second.clone()]).unwrap();
    assert_eq!(repo.remote_files("pr/x"), "a.txt b.txt file.txt");
    assert_eq!(run(&repo.remote, &["rev-list", "--count", "main..pr/x"]), "1");
    repo.git(&["branch", "-D", "pr/x"]);
    repo.assert_clean(&second);

    let repo = Repo::new();
    let local = repo.commit("file.txt", "local\n", "Local edit");
    repo.commit_upstream("file.txt", "upstream\n");
    let refused = from_worktree(&repo, std::slice::from_ref(&local)).unwrap_err();
    assert_eq!((refused.code, refused.commit.as_deref()), ("conflict", Some(local.as_str())));
    repo.assert_clean(&local);
}

#[test]
fn a_refused_push_says_what_access_is_needed() {
    let text =
        "git push -u origin topic failed: remote: Permission to example/repo.git denied to me.";
    let probe = git_probe(&RepoGitError::Message(text.into()));
    let refused = Refused::by_remote(&probe, text.into(), "ado", "push");
    assert_eq!((refused.code, refused.refusal), ("not-authorized", Some(("ado", "push"))));
    assert!(refused.message.contains(text) && refused.message.contains("Code (Read & write)"));
}
