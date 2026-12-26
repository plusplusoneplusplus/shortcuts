//! Puts a part's own commits onto a newer base in its sandbox, and pushes them
//! over its branch: the [`Step::Move`](super::Step::Move) of linked pull
//! requests.
//!
//! The rebase runs beside the branch, on a detached HEAD, so the branch keeps
//! the original commits until the push has succeeded. The push names the exact
//! commit it replaces, so it can never drop a commit someone else pushed.
//!
//! Host operations, as the sandbox engine's: `git(args, cwd, options)` answers
//! git's output, `credentialHeader(host, url)` the remote's sign-in.

use crate::forge_git::parse_symref_default_branch;
use crate::llm_tools::{Host, ToolError};
use crate::ralph::json::Js;
use crate::sandbox_repo_url::parse;
use crate::sandboxes::network_options;

/// The commits to move. Its thread must be idle until the call returns.
#[derive(Clone, Copy, Debug)]
pub struct Move<'a> {
    /// The part's checkout, on `branch`.
    pub cwd: &'a str,
    /// The repo's URL, which picks the account to sign in with.
    pub repo_url: &'a str,
    pub branch: &'a str,
    /// The remote branch to put the commits on.
    pub onto: &'a str,
    /// The commit the part's own commits follow.
    pub own_from: &'a str,
}

/// How a move went. Every answer but `Done` leaves the branch as it was, here
/// and on the remote.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Moved {
    /// The part's own commits now follow `own_from`. After a call whose answer
    /// was lost this can be an older tip of `onto`; then the part moves again.
    Done { own_from: String, head: String },
    /// Its thread has to do the move, because these files conflict.
    Conflict { files: Vec<String> },
    /// Its thread has to do the move, because a rebase would drop its merges.
    HasMerges,
    /// Its thread has to do the move: the branch was rewritten, so which
    /// commits are its own is no longer known.
    Rewritten,
    /// Its thread left changes that are not committed.
    Uncommitted,
    /// The remote branch has commits the sandbox lacks.
    PushedByOthers,
}

type Done<T> = Result<T, ToolError>;

/// What an unfinished move left for the next call, kept per worktree: the
/// branch's commit before it, the commit moved onto, and the moved commits.
const FROM: &str = "refs/worktree/coc-move/from";
const ONTO: &str = "refs/worktree/coc-move/onto";
const HEAD: &str = "refs/worktree/coc-move/head";

/// Settings of the user's that would change what a rebase does.
const PLAIN_REBASE: [&str; 6] = [
    "-c",
    "rebase.autoStash=false",
    "-c",
    "rebase.autoSquash=false",
    "-c",
    "rebase.updateRefs=false",
];

/// The default branch of the repo at `repo_url`, asked from the folder `cwd`.
pub async fn default_branch(repo_url: &str, cwd: &str, host: &impl Host) -> Done<String> {
    let repo = parse(repo_url).map_err(ToolError::new)?;
    let git = Git { host, cwd, network: network_options(&repo, host).await? };
    let head = git.remote(&["ls-remote", "--symref", &repo.url, "HEAD"]).await?;
    parse_symref_default_branch(&head)
        .ok_or_else(|| ToolError::new(format!("{repo_url} has no default branch")))
}

pub async fn move_commits(part: Move<'_>, host: &impl Host) -> Done<Moved> {
    let Move { cwd, repo_url, branch, onto, own_from } = part;
    if branch == onto {
        return Err(ToolError::new(format!("Can't move {branch} onto itself")));
    }
    let repo = parse(repo_url).map_err(ToolError::new)?;
    let git = Git { host, cwd, network: network_options(&repo, host).await? };
    let remote = git.fetch(branch).await?;
    if let Some(moved) = finish_last(&git, branch, remote.as_deref()).await? {
        return Ok(moved);
    }

    let on = git.run(&["symbolic-ref", "--short", "-q", "HEAD"]).await.unwrap_or_default();
    if on != branch {
        return Err(ToolError::new(format!("The sandbox is not on {branch}")));
    }
    if !git.run(&["status", "--porcelain", "--untracked-files=no"]).await?.is_empty() {
        return Ok(Moved::Uncommitted);
    }
    let from = git.commit("HEAD").await?;
    if let Some(remote) = &remote {
        if !git.contains(&from, remote).await? {
            return Ok(Moved::PushedByOthers);
        }
    }
    let onto_commit = git
        .fetch(onto)
        .await?
        .ok_or_else(|| ToolError::new(format!("The remote has no branch {onto}")))?;
    let own_from = git.commit(own_from).await?;
    // Also when its thread did the move, or an earlier answer was lost.
    if git.contains(&from, &onto_commit).await? {
        let own_from = onto_commit;
        return Ok(Moved::Done { own_from, head: from });
    }
    if !git.contains(&from, &own_from).await? {
        return Ok(Moved::Rewritten);
    }
    if !git.run(&["rev-list", "--merges", &format!("{own_from}..{from}")]).await?.is_empty() {
        return Ok(Moved::HasMerges);
    }

    git.run(&["update-ref", FROM, &from]).await?;
    git.run(&["update-ref", ONTO, &onto_commit]).await?;
    let mut rebase = PLAIN_REBASE.to_vec();
    rebase.extend(["rebase", "--onto", &onto_commit, &own_from, &from]);
    if let Err(error) = git.run(&rebase).await {
        let files = git.run(&["diff", "--name-only", "--diff-filter=U", "-z"]).await;
        put_back(&git, branch).await?;
        forget(&git).await?;
        let files: Vec<_> = files
            .unwrap_or_default()
            .split('\0')
            .filter(|f| !f.is_empty())
            .map(str::to_owned)
            .collect();
        return if files.is_empty() { Err(error) } else { Ok(Moved::Conflict { files }) };
    }
    let head = git.commit("HEAD").await?;
    git.run(&["update-ref", HEAD, &head]).await?;

    // A branch that was never pushed has nothing on the remote to replace.
    if let Some(remote) = &remote {
        let target = format!("refs/heads/{branch}");
        let lease = format!("--force-with-lease={target}:{remote}");
        let push = git.remote(&["push", &lease, "origin", &format!("{head}:{target}")]).await;
        if let Err(error) = push {
            // The push can have landed although its answer was lost.
            let now = match git.fetch(branch).await {
                Ok(now) => now,
                Err(_) => {
                    // Unknown: the next call finds out from what is kept here.
                    put_back(&git, branch).await?;
                    return Err(error);
                }
            };
            if now.as_ref() != Some(&head) {
                put_back(&git, branch).await?;
                forget(&git).await?;
                let replaced = now.as_ref() != Some(remote);
                return if replaced { Ok(Moved::PushedByOthers) } else { Err(error) };
            }
        }
    }
    git.run(&["checkout", "-q", "-B", branch]).await?;
    forget(&git).await?;
    Ok(Moved::Done { own_from: onto_commit, head })
}

/// Cleans up after a call that was cut off or could not tell whether its push
/// landed. `Some` when that settles this call too.
async fn finish_last<H: Host>(
    git: &Git<'_, H>,
    branch: &str,
    remote: Option<&str>,
) -> Done<Option<Moved>> {
    let Some(from) = git.find(FROM).await else { return Ok(None) };
    put_back(git, branch).await?;
    let (onto, head) = (git.find(ONTO).await, git.find(HEAD).await);
    let landed = head.as_deref().filter(|head| Some(*head) == remote);
    let moved = match (onto, landed) {
        (Some(own_from), Some(head)) => {
            let tip = git.commit("HEAD").await?;
            if tip == from {
                git.run(&["reset", "-q", "--keep", head]).await?;
                Some(Moved::Done { own_from, head: head.to_owned() })
            } else if git.contains(&tip, head).await? {
                Some(Moved::Done { own_from, head: tip })
            } else {
                Some(Moved::PushedByOthers)
            }
        }
        _ => None,
    };
    forget(git).await?;
    Ok(moved)
}

/// Back on the branch, which still has the original commits.
async fn put_back<H: Host>(git: &Git<'_, H>, branch: &str) -> Done<()> {
    if git.run(&["symbolic-ref", "-q", "HEAD"]).await.is_err() {
        // Fails when the rebase had not started or was done.
        let _ = git.run(&["rebase", "--abort"]).await;
        git.run(&["checkout", "-q", branch, "--"]).await?;
    }
    Ok(())
}

async fn forget<H: Host>(git: &Git<'_, H>) -> Done<()> {
    // `from` goes last: without it the others are never read.
    for name in [HEAD, ONTO, FROM] {
        git.run(&["update-ref", "-d", name]).await?;
    }
    Ok(())
}

struct Git<'a, H> {
    host: &'a H,
    cwd: &'a str,
    /// Options of the commands that reach the remote.
    network: Js,
}

impl<H: Host> Git<'_, H> {
    async fn run(&self, args: &[&str]) -> Done<String> {
        self.call(args, Js::Undef).await
    }

    async fn remote(&self, args: &[&str]) -> Done<String> {
        self.call(args, self.network.clone()).await
    }

    async fn call(&self, args: &[&str], options: Js) -> Done<String> {
        let args = Js::Arr(args.iter().copied().map(Js::str).collect());
        let output = self.host.call("git", vec![args, Js::str(self.cwd), options]).await?;
        Ok(output.js_string().trim().to_owned())
    }

    async fn find(&self, name: &str) -> Option<String> {
        self.commit(name).await.ok()
    }

    async fn commit(&self, name: &str) -> Done<String> {
        self.run(&["rev-parse", "--verify", "--quiet", &format!("{name}^{{commit}}")]).await
    }

    /// Whether `commit` is `ancestor` or has it in its history.
    async fn contains(&self, commit: &str, ancestor: &str) -> Done<bool> {
        let missing = self.run(&["rev-list", "-n", "1", ancestor, &format!("^{commit}")]).await?;
        Ok(missing.is_empty())
    }

    /// The remote branch's commit, fetched; `None` when there is no such branch.
    async fn fetch(&self, branch: &str) -> Done<Option<String>> {
        let name = format!("refs/heads/{branch}");
        if self.remote(&["ls-remote", "origin", &name]).await?.is_empty() {
            return Ok(None);
        }
        let tracking = format!("refs/remotes/origin/{branch}");
        self.remote(&["fetch", "-q", "--no-tags", "origin", &format!("+{name}:{tracking}")])
            .await?;
        self.commit(&tracking).await.map(Some)
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::Mutex;

    use super::*;
    use crate::llm_tools::HostFuture;

    fn git(cwd: &Path, args: &[&str]) -> Result<String, String> {
        let output = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false"])
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        let text = |bytes| String::from_utf8_lossy(bytes).trim().to_owned();
        if output.status.success() {
            Ok(text(&output.stdout))
        } else {
            Err(text(&output.stderr))
        }
    }

    const REPO_URL: &str = "https://github.com/acme/app";

    type Hook = Box<dyn FnMut(&[&str]) -> Option<Result<String, String>> + Send>;

    /// Runs git for real, after `hook`, which can act first or answer instead.
    struct TestHost(Mutex<Hook>);

    impl Host for TestHost {
        fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
            if op == "credentialHeader" {
                assert_eq!(args[1], Js::str(REPO_URL));
                return Box::pin(std::future::ready(Ok(Js::str("Authorization: made-up"))));
            }
            assert_eq!(op, "git");
            let Js::Arr(list) = &args[0] else { panic!("git takes a list") };
            let list: Vec<String> = list.iter().map(Js::js_string).collect();
            let list: Vec<&str> = list.iter().map(String::as_str).collect();
            // What reaches the remote is signed in, and nothing else is.
            let signed_in = args[2].prop("env").prop("GIT_CONFIG_VALUE_0");
            let expected = match list[0] {
                "ls-remote" | "fetch" | "push" => Js::str("Authorization: made-up"),
                _ => Js::Undef,
            };
            assert_eq!(signed_in, expected, "{list:?}");
            let answer = (self.0.lock().unwrap())(&list);
            let answer = answer.unwrap_or_else(|| git(Path::new(&args[1].js_string()), &list));
            Box::pin(std::future::ready(answer.map(Js::Str).map_err(ToolError::new)))
        }
    }

    /// A remote where `below` is a part on main and `part` one on `below`, the
    /// sandbox `work` on `part`, and `other`, someone else's clone.
    struct Fixture {
        _dir: tempfile::TempDir,
        work: PathBuf,
        other: PathBuf,
        own_from: String,
        head: String,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            git(root, &["init", "-q", "--bare", "-b", "main", "remote.git"]).unwrap();
            for name in ["work", "other"] {
                git(root, &["clone", "-q", "remote.git", name]).unwrap();
            }
            let (work, other) = (root.join("work"), root.join("other"));
            git(&work, &["checkout", "-q", "-B", "main"]).unwrap();
            commit(&work, "shared", "one\n");
            git(&work, &["checkout", "-q", "-b", "below"]).unwrap();
            let own_from = commit(&work, "below", "1\n");
            git(&work, &["checkout", "-q", "-b", "part"]).unwrap();
            commit(&work, "part", "a\n");
            let head = commit(&work, "part", "a\nb\n");
            git(&work, &["push", "-q", "origin", "main", "below", "part"]).unwrap();
            git(&other, &["fetch", "-q"]).unwrap();
            Fixture { _dir: dir, work, other, own_from, head }
        }

        /// Someone's commit on a remote branch.
        fn push(&self, branch: &str, file: &str, text: &str) -> String {
            push(&self.other, branch, file, text)
        }

        async fn run_with(
            &self,
            hook: impl FnMut(&[&str]) -> Option<Result<String, String>> + Send + 'static,
        ) -> Done<Moved> {
            let part = Move {
                cwd: self.work.to_str().unwrap(),
                repo_url: REPO_URL,
                branch: "part",
                onto: "below",
                own_from: &self.own_from,
            };
            move_commits(part, &TestHost(Mutex::new(Box::new(hook)))).await
        }

        async fn run(&self) -> Done<Moved> {
            self.run_with(|_| None).await
        }

        fn remote(&self, branch: &str) -> String {
            let line = git(&self.work, &["ls-remote", "origin", &format!("refs/heads/{branch}")]);
            line.unwrap().split_whitespace().next().unwrap_or_default().to_owned()
        }

        /// On its branch with the original commits, clean, nothing left over.
        fn assert_untouched(&self) {
            assert_eq!(git(&self.work, &["symbolic-ref", "--short", "HEAD"]).unwrap(), "part");
            assert_eq!(git(&self.work, &["rev-parse", "HEAD"]).unwrap(), self.head);
            assert_eq!(git(&self.work, &["status", "--porcelain"]).unwrap(), "");
            assert_eq!(self.kept(), "");
        }

        /// The commits moved onto `onto`, here and on the remote.
        fn assert_moved(&self, moved: &Moved, onto: &str) {
            let head = git(&self.work, &["rev-parse", "HEAD"]).unwrap();
            assert_eq!(*moved, Moved::Done { own_from: onto.into(), head: head.clone() });
            assert_eq!(git(&self.work, &["symbolic-ref", "--short", "HEAD"]).unwrap(), "part");
            assert_eq!(git(&self.work, &["status", "--porcelain"]).unwrap(), "");
            assert_eq!(self.remote("part"), head);
            let count = git(&self.work, &["rev-list", "--count", &format!("{onto}..HEAD")]);
            assert_eq!(count.unwrap(), "2");
            assert_eq!(std::fs::read_to_string(self.work.join("part")).unwrap(), "a\nb\n");
            assert_eq!(self.kept(), "");
        }

        fn kept(&self) -> String {
            git(&self.work, &["for-each-ref", "refs/worktree"]).unwrap()
        }
    }

    fn commit(repo: &Path, file: &str, text: &str) -> String {
        std::fs::write(repo.join(file), text).unwrap();
        git(repo, &["add", file]).unwrap();
        git(repo, &["commit", "-q", "-m", &format!("{file}: {text:?}")]).unwrap();
        git(repo, &["rev-parse", "HEAD"]).unwrap()
    }

    fn push(repo: &Path, branch: &str, file: &str, text: &str) -> String {
        git(repo, &["fetch", "-q", "origin"]).unwrap();
        git(repo, &["checkout", "-q", "--detach", &format!("origin/{branch}")]).unwrap();
        let sha = commit(repo, file, text);
        git(repo, &["push", "-q", "origin", &format!("HEAD:refs/heads/{branch}")]).unwrap();
        sha
    }

    #[tokio::test]
    async fn moves_the_parts_own_commits_onto_the_new_base() {
        let f = Fixture::new();
        let below = f.push("below", "below", "2\n");
        f.assert_moved(&f.run().await.unwrap(), &below);
        assert_eq!(std::fs::read_to_string(f.work.join("below")).unwrap(), "2\n");
    }

    #[tokio::test]
    async fn leaves_the_lower_parts_commits_behind_after_a_squash_merge() {
        let f = Fixture::new();
        // The lower part lands on main as one new commit, with a later fix.
        f.push("main", "below", "1 fixed\n");
        let main = f.push("main", "shared", "two\n");
        let part = Move {
            cwd: f.work.to_str().unwrap(),
            repo_url: REPO_URL,
            branch: "part",
            onto: "main",
            own_from: &f.own_from,
        };
        let moved = move_commits(part, &TestHost(Mutex::new(Box::new(|_| None)))).await.unwrap();
        f.assert_moved(&moved, &main);
        assert_eq!(std::fs::read_to_string(f.work.join("below")).unwrap(), "1 fixed\n");
    }

    #[tokio::test]
    async fn a_part_in_place_is_not_touched() {
        let f = Fixture::new();
        let done = Moved::Done { own_from: f.own_from.clone(), head: f.head.clone() };
        assert_eq!(f.run().await.unwrap(), done);
        f.assert_untouched();
        assert_eq!(f.remote("part"), f.head);
    }

    #[tokio::test]
    async fn a_branch_never_pushed_moves_only_here() {
        let f = Fixture::new();
        git(&f.work, &["push", "-q", "origin", ":part"]).unwrap();
        let below = f.push("below", "below", "2\n");
        let head = |moved| match moved {
            Moved::Done { own_from, head } if own_from == below => head,
            other => panic!("{other:?}"),
        };
        let head = head(f.run().await.unwrap());
        assert_eq!(git(&f.work, &["rev-parse", "part"]).unwrap(), head);
        assert_eq!(f.remote("part"), "");
    }

    #[tokio::test]
    async fn a_conflict_in_the_middle_keeps_the_original_commits() {
        let f = Fixture::new();
        // The first commit applies; the second meets a different line.
        f.push("below", "below", "2\n");
        std::fs::write(f.work.join("below"), "mine\n").unwrap();
        git(&f.work, &["commit", "-q", "-a", "-m", "Change below too"]).unwrap();
        git(&f.work, &["push", "-q", "origin", "part"]).unwrap();
        let f = Fixture { head: git(&f.work, &["rev-parse", "HEAD"]).unwrap(), ..f };
        assert_eq!(f.run().await.unwrap(), Moved::Conflict { files: vec!["below".into()] });
        f.assert_untouched();
        assert_eq!(f.remote("part"), f.head);
    }

    #[tokio::test]
    async fn never_overwrites_commits_someone_else_pushed() {
        let f = Fixture::new();
        f.push("below", "below", "2\n");
        let theirs = f.push("part", "theirs", "x\n");
        assert_eq!(f.run().await.unwrap(), Moved::PushedByOthers);
        f.assert_untouched();
        assert_eq!(f.remote("part"), theirs);
    }

    #[tokio::test]
    async fn the_lease_refuses_a_push_that_came_after_the_remote_was_read() {
        let f = Fixture::new();
        f.push("below", "below", "2\n");
        let other = f.other.clone();
        let moved = f.run_with(move |args| {
            if args[0] == "push" {
                push(&other, "part", "theirs", "x\n");
                // A fetch meanwhile must not renew the lease.
                git(&other.with_file_name("work"), &["fetch", "-q", "origin"]).unwrap();
            }
            None
        });
        assert_eq!(moved.await.unwrap(), Moved::PushedByOthers);
        f.assert_untouched();
        assert_eq!(git(&f.other, &["rev-parse", "HEAD"]).unwrap(), f.remote("part"));
    }

    #[tokio::test]
    async fn a_failed_push_puts_the_original_commits_back() {
        let f = Fixture::new();
        let below = f.push("below", "below", "2\n");
        let failing = |args: &[&str]| (args[0] == "push").then(|| Err("no network".into()));
        assert_eq!(f.run_with(failing).await.unwrap_err().message, "no network");
        f.assert_untouched();
        assert_eq!(f.remote("part"), f.head);
        f.assert_moved(&f.run().await.unwrap(), &below);
    }

    /// Pushes, then loses the answer and every one after it.
    fn cut_off_after_push(work: PathBuf, network_only: bool) -> Hook {
        let mut pushed = false;
        Box::new(move |args| {
            if args[0] == "push" {
                pushed = true;
                git(&work, args).unwrap();
            }
            let network = ["push", "ls-remote", "fetch"].contains(&args[0]);
            (pushed && (network || !network_only)).then(|| Err("cut off".into()))
        })
    }

    #[tokio::test]
    async fn a_push_whose_answer_was_lost_counts_as_done() {
        for network_only in [true, false] {
            let f = Fixture::new();
            let below = f.push("below", "below", "2\n");
            let cut = f.run_with(cut_off_after_push(f.work.clone(), network_only)).await;
            assert_eq!(cut.unwrap_err().message, "cut off");
            // Even when the base has moved on since.
            f.push("below", "below", "3\n");
            f.assert_moved(&f.run().await.unwrap(), &below);
        }
    }

    #[tokio::test]
    async fn a_move_cut_off_in_a_conflict_starts_over() {
        let f = Fixture::new();
        f.push("below", "part", "other\n");
        let mut stopped = false;
        let cut = f.run_with(move |args| {
            let answer = stopped.then(|| Err("cut off".into()));
            stopped |= args.contains(&"rebase");
            answer
        });
        assert_eq!(cut.await.unwrap_err().message, "cut off");
        assert!(git(&f.work, &["symbolic-ref", "-q", "HEAD"]).is_err());
        assert_eq!(f.run().await.unwrap(), Moved::Conflict { files: vec!["part".into()] });
        f.assert_untouched();
    }

    #[tokio::test]
    async fn leaves_merges_and_uncommitted_changes_to_the_thread() {
        let f = Fixture::new();
        f.push("below", "below", "2\n");
        std::fs::write(f.work.join("part"), "draft\n").unwrap();
        assert_eq!(f.run().await.unwrap(), Moved::Uncommitted);
        assert_eq!(std::fs::read_to_string(f.work.join("part")).unwrap(), "draft\n");
        git(&f.work, &["checkout", "-q", "--", "part"]).unwrap();

        f.push("main", "shared", "two\n");
        git(&f.work, &["fetch", "-q"]).unwrap();
        git(&f.work, &["merge", "-q", "--no-edit", "origin/main"]).unwrap();
        let f = Fixture { head: git(&f.work, &["rev-parse", "HEAD"]).unwrap(), ..f };
        assert_eq!(f.run().await.unwrap(), Moved::HasMerges);
        f.assert_untouched();
    }

    #[tokio::test]
    async fn refuses_what_it_cannot_judge() {
        let f = Fixture::new();
        let error = |part: Move<'static>| async move {
            let host = TestHost(Mutex::new(Box::new(|_| None)));
            move_commits(part, &host).await.unwrap_err().message
        };
        let cwd: &'static str = f.work.to_str().unwrap().to_owned().leak();
        let part = Move { cwd, repo_url: REPO_URL, branch: "part", onto: "main", own_from: "main" };
        assert_eq!(error(Move { onto: "part", ..part }).await, "Can't move part onto itself");
        assert_eq!(error(Move { branch: "below", ..part }).await, "The sandbox is not on below");
        assert_eq!(error(Move { onto: "gone", ..part }).await, "The remote has no branch gone");
        f.assert_untouched();
    }

    #[tokio::test]
    async fn knows_when_the_thread_did_the_move() {
        let f = Fixture::new();
        // The lower part was rewritten, so its old commits are gone.
        git(&f.other, &["checkout", "-q", "--detach", "origin/main"]).unwrap();
        let below = commit(&f.other, "below", "2\n");
        git(&f.other, &["push", "-q", "-f", "origin", "HEAD:refs/heads/below"]).unwrap();
        git(&f.work, &["fetch", "-q"]).unwrap();
        git(&f.work, &["rebase", "-q", "--onto", "origin/below", &f.own_from]).unwrap();
        // Its rebase is not pushed yet, so the two branches differ.
        assert_eq!(f.run().await.unwrap(), Moved::PushedByOthers);
        git(&f.work, &["push", "-q", "-f", "origin", "part"]).unwrap();
        f.assert_moved(&f.run().await.unwrap(), &below);

        // The base moved on again: nothing tells the part's own commits now.
        git(&f.other, &["checkout", "-q", "--detach", "origin/main"]).unwrap();
        commit(&f.other, "below", "3\n");
        git(&f.other, &["push", "-q", "-f", "origin", "HEAD:refs/heads/below"]).unwrap();
        assert_eq!(f.run().await.unwrap(), Moved::Rewritten);
    }
}
