//! What a move between servers needs of a sandbox: its repos and ignored files
//! packed on the source and put in the sandbox made for them on the target.
//! The rules of each repo are [`checkout`]'s.
//!
//! A move ends with the ordinary `release` that keeps what the sandbox holds, so
//! even files left behind stay on the source ([`Engine::close_moved`]). Where
//! they are too big for that, the source keeps its folder.

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::*;
use crate::sandboxes::local_files::LocalFile;
use crate::thread_moves::checkout::{self, Packed, Target};

const LOCAL_FILES: &str = "local-files";
pub(super) const MOVED: &str = "This thread was moved to another computer. Go on with it there";

/// One repo of a sandbox that moves.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MovingRepo {
    pub name: String,
    pub url: String,
    pub packed: Packed,
    /// Commits the target may have already.
    pub borders: Vec<String>,
}

impl<H: Host + Send + Sync + 'static> Engine<H> {
    /// The ignored files that would move with the sandbox.
    pub async fn local_files(&self, id: &str) -> Done<Vec<LocalFile>> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let record = inner.ready(id).await?;
        self.with_local_files(&record, |root, trees, git| local_files::list(root, trees, git)).await
    }

    /// Records the repos of the sandbox as they are now, for the move `of`.
    pub async fn record_move(&self, id: &str, of: &str) -> Done<Vec<MovingRepo>> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let record = inner.ready(id).await?;
        let (root, host) = (text(&record, "rootPath"), CheckoutHost(&**inner));
        let mut moving = Vec::new();
        for repo in repos(&record) {
            let trees = inner.worktrees_of(&record, &repo).await?;
            let own = &trees[0];
            let _lock = inner.lock_clone(&record, &repo).await?;
            let packed = inspected(checkout::snapshot(of, &root, &trees, &host).await)?;
            let borders = checkout::borders(of, own, &host).await?;
            let (name, url) = (text(&repo, "name"), text(&repo, "url"));
            moving.push(MovingRepo { name, url, packed, borders });
        }
        Ok(moving)
    }

    /// On the target: which of the borders it has, by repo.
    pub async fn known_commits(&self, id: &str, repos: &[MovingRepo]) -> Done<Vec<Vec<String>>> {
        let inner = &self.0;
        let record = inner.ready(id).await?;
        let host = CheckoutHost(&**inner);
        let mut known = Vec::new();
        for moving in repos {
            let own = text(&repo_of(&record, moving)?, "path");
            known.push(checkout::known(&moving.borders, &own, &host).await?);
        }
        Ok(known)
    }

    /// Writes what [`Engine::record_move`] recorded and the target lacks, and
    /// the ignored files except `leave_out`, to the new folder `into`. Answers
    /// the sandbox's record.
    pub async fn pack_move(
        &self,
        id: &str,
        of: &str,
        known: &[Vec<String>],
        leave_out: &[String],
        into: &str,
    ) -> Done<Js> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let record = inner.ready(id).await?;
        let repos = repos(&record);
        if known.len() != repos.len() {
            return Err(refuse(409, "The sandbox's repos changed during the move"));
        }
        make_dirs(into)?;
        for (index, (repo, known)) in repos.iter().zip(known).enumerate() {
            let _lock = inner.lock_clone(&record, repo).await?;
            let (own, file) = (text(repo, "path"), bundle(into, index));
            checkout::bundle(of, &own, known, &file, &CheckoutHost(&**inner)).await?;
        }
        let (leave_out, files) = (leave_out.to_vec(), join(into, &[LOCAL_FILES]));
        self.with_local_files(&record, move |root, trees, git| {
            local_files::pack(root, trees, git, &leave_out, &files)
        })
        .await?;
        Ok(record)
    }

    /// The record of the sandbox, which must be ready.
    pub async fn sandbox(&self, id: &str) -> Done<Js> {
        self.0.ready(id).await
    }

    /// On the target: puts what [`Engine::pack_move`] wrote to `from` in the
    /// sandbox made for it, and checks it. The sandbox goes on with the branch
    /// the source had, and its chats are told where they were (`moved_from`).
    pub async fn unpack_move(
        &self,
        id: &str,
        of: &str,
        branch: &str,
        moving: &[MovingRepo],
        moved_from: Js,
        from: &str,
    ) -> Done<Js> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let record = inner.ready(id).await?;
        let (root, host) = (text(&record, "rootPath"), CheckoutHost(&**inner));
        let made = text(&record, "branch");
        if moving.len() != repos(&record).len() {
            return Err(refuse(409, "The new sandbox has other repos than the thread"));
        }
        for (index, moving) in moving.iter().enumerate() {
            let repo = repo_of(&record, moving)?;
            let own = text(&repo, "path");
            let parsed = parse(&moving.url).map_err(|error| refuse(400, error))?;
            let network = network_options(&parsed, &inner.host).await?;
            let _lock = inner.lock_clone(&record, &repo).await?;
            let to = Target { root: &root, own: &own, branch: Some(&made), network: &network };
            let file = bundle(from, index);
            inspected(checkout::unpack(of, to, &file, &moving.packed, &host).await)?;
            // Made for a sandbox that had no work yet.
            if made != branch && !moving.packed.branches.iter().any(|known| known.name == made) {
                let _ = inner.git(&["branch", "-D", &made], &own).await;
            }
        }
        let files = join(from, &[LOCAL_FILES]);
        blocking(move || local_files::unpack(&files, &root)).await??;
        let now = Js::Str(inner.now().await?);
        let record = record.spread(vec![
            ("branch", Js::str(branch)),
            ("movedFrom", moved_from),
            ("updatedAt", now),
        ]);
        inner.save(&record).await?;
        Ok(record)
    }

    /// On the source, once the target runs: puts the sandbox away with all it
    /// holds. It is not brought back, as its chats go on elsewhere. Its branch
    /// gets another name, so that the thread can come back with its own. A
    /// sandbox with files too big to put away stays in its folder until the
    /// user removes them or the sandbox.
    pub async fn close_moved(&self, id: &str) -> Done<Js> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let record = inner.record(id).await?.ok_or_else(|| not_found(id))?;
        let record = record.spread(vec![("moved", Js::Bool(true))]);
        inner.save(&record).await?;
        let options = Js::obj(vec![("park", Js::str("always"))]);
        let record = match status(&record).as_str() {
            "parked" | "removed" => inner.record(id).await?.ok_or_else(|| not_found(id))?,
            "ready" if !self.files_fit(&record).await? => record.clone(),
            _ => self.release(id, &ReleaseOptions::read(&options)).await?,
        };
        let (branch, kept) = (text(&record, "branch"), format!("coc-moved/{id}"));
        if branch == kept {
            return Ok(record);
        }
        for repo in repos(&record) {
            let clone = worktrees::clone_of(&record, &repo)?;
            let _lock = inner.clone_locks.lock(&clone).await;
            let named = format!("refs/heads/{branch}");
            if exists(&clone) && inner.git(&["show-ref", "--verify", &named], &clone).await.is_ok()
            {
                inner.git(&["branch", "-m", &branch, &kept], &clone).await?;
            }
        }
        let record = record.spread(vec![("branch", Js::Str(kept))]);
        inner.save(&record).await?;
        Ok(record)
    }

    /// Drops what the move `of` keeps in the sandbox's shared clones. On either
    /// side, at its end.
    pub async fn forget_move(&self, id: &str, of: &str) -> Done<()> {
        let inner = &self.0;
        let _lock = inner.sandbox_locks.lock(id).await;
        let Some(record) = inner.record(id).await? else { return Ok(()) };
        for repo in repos(&record) {
            // The clone itself: the sandbox may be closed by now.
            let clone = worktrees::clone_of(&record, &repo)?;
            if exists(&clone) {
                let _lock = inner.clone_locks.lock(&clone).await;
                checkout::forget(of, &clone, &CheckoutHost(&**inner)).await?;
            }
        }
        Ok(())
    }

    async fn files_fit(&self, record: &Js) -> Done<bool> {
        let files =
            self.with_local_files(record, |root, trees, git| local_files::list(root, trees, git));
        Ok(local_files::fits(&files.await?))
    }

    async fn with_local_files<T: Send + 'static>(
        &self,
        record: &Js,
        work: impl FnOnce(&str, &[local_files::Tree], local_files::RunGit) -> Result<T, String>
            + Send
            + 'static,
    ) -> Done<T> {
        let inner = self.0.clone();
        let mut trees = Vec::new();
        for repo in repos(record) {
            let snapshot = !read_only(&repo);
            for dir in inner.worktrees_of(record, &repo).await? {
                trees.push(local_files::Tree { dir, snapshot });
            }
        }
        let root = text(record, "rootPath");
        let runtime = tokio::runtime::Handle::current();
        let work = move || {
            let git = |args: &[&str], cwd: &str| {
                runtime.block_on(inner.git(args, cwd)).map_err(|error| error.message)
            };
            work(&root, &trees, &git)
        };
        // A refusal to read or write one of the person's files is theirs to solve.
        blocking(work).await?.map_err(|error| refuse(409, error))
    }
}

impl<H: Host + Send + Sync> Inner<H> {
    async fn ready(&self, id: &str) -> Done<Js> {
        let record = self.record(id).await?.ok_or_else(|| not_found(id))?;
        // Git's own files there would have to be read by the distribution.
        if wsl::Distro::of(&text(&record, "rootPath")).is_some() {
            return Err(refuse(
                409,
                "A thread in a WSL sandbox can't be moved to another computer",
            ));
        }
        match status(&record) == "ready" && !self.pending.has(id) {
            true => Ok(record),
            false => Err(refuse(409, "The sandbox is not ready")),
        }
    }

    async fn lock_clone(&self, record: &Js, repo: &Js) -> Done<KeyGuard> {
        Ok(self.clone_locks.lock(&worktrees::clone_of(record, repo)?).await)
    }

    /// The repo's own checkout first, then those its chats added.
    async fn worktrees_of(&self, record: &Js, repo: &Js) -> Done<Vec<String>> {
        let args = Js::obj(vec![("record", record.clone()), ("repo", repo.clone())]);
        let listed = inspected(worktrees::list(&args, &CheckoutHost(self)).await)?;
        let own = rules::real_path(&text(repo, "path"));
        let dirs = items(&listed).iter().map(|tree| text(tree, "dir"));
        let (mut dirs, added): (Vec<_>, Vec<_>) =
            dirs.partition(|dir| rules::real_path(dir) == own);
        if dirs.is_empty() {
            return Err(refuse(409, format!("{} has no checkout", text(repo, "name"))));
        }
        dirs.extend(added);
        Ok(dirs)
    }
}

fn bundle(folder: &str, index: usize) -> String {
    Path::new(folder).join(format!("{index}.bundle")).to_string_lossy().into_owned()
}

fn repo_of(record: &Js, moving: &MovingRepo) -> Done<Js> {
    let same = |repo: &Js| {
        text(repo, "name") == moving.name && same_repo_url(&text(repo, "url"), &moving.url)
    };
    let repo = repos(record).into_iter().find(same);
    repo.ok_or_else(|| refuse(409, format!("The new sandbox lacks the repo {}", moving.name)))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::process::Command;

    use super::*;

    const URL: &str = "https://github.com/acme/app";

    /// A computer: a shared clone and one ready sandbox, with its records.
    pub(crate) struct Computer {
        pub engine: Engine<TestHost>,
        pub dir: std::path::PathBuf,
        pub id: &'static str,
    }

    #[derive(Default)]
    pub(crate) struct TestHost(Mutex<HashMap<String, Js>>);

    impl Host for TestHost {
        fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
            let answer = match op {
                "record" => {
                    Ok(lock(&self.0).get(&args[0].js_string()).cloned().unwrap_or(Js::Undef))
                }
                "putRecord" => {
                    lock(&self.0).insert(text(&args[0], "id"), args[0].clone());
                    Ok(Js::Undef)
                }
                "now" => Ok(Js::str("2026-01-01T00:00:00.000Z")),
                "isBusy" | "isAutoBusy" => Ok(Js::Bool(false)),
                "git" => {
                    let list = string_list(&args[0]);
                    let options = args.get(2).cloned().unwrap_or(Js::Undef);
                    let env = match options.prop("env") {
                        Js::Obj(env) => {
                            env.iter().map(|(k, v)| (k.clone(), v.js_string())).collect()
                        }
                        _ => Vec::new(),
                    };
                    let list: Vec<&str> = list.iter().map(String::as_str).collect();
                    run(Path::new(&args[1].js_string()), &list, &env)
                        .map(Js::Str)
                        .map_err(ToolError::new)
                }
                _ => Ok(Js::Undef),
            };
            Box::pin(std::future::ready(answer))
        }
    }

    pub(crate) fn run(
        cwd: &Path,
        args: &[&str],
        env: &[(String, String)],
    ) -> Result<String, String> {
        let output = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false"])
            .args(args)
            .envs(env.iter().cloned())
            .current_dir(cwd)
            .output()
            .unwrap();
        let text = |bytes| String::from_utf8_lossy(bytes).into_owned();
        match output.status.success() {
            true => Ok(text(&output.stdout)),
            false => Err(text(&output.stderr)),
        }
    }

    pub(crate) fn git(cwd: &Path, args: &[&str]) -> String {
        let said = run(cwd, args, &[]).unwrap_or_else(|error| panic!("{args:?}: {error}"));
        said.trim().to_owned()
    }

    /// A remote whose main ignores `.env` files.
    pub(crate) fn remote(dir: &Path) {
        git(dir, &["init", "-q", "-b", "main", "remote"]);
        let remote = dir.join("remote");
        fs::write(remote.join(".gitignore"), ".env\n").unwrap();
        fs::write(remote.join("a.txt"), "one\n").unwrap();
        git(&remote, &["add", "-A"]);
        git(&remote, &["commit", "-q", "-m", "first"]);
    }

    impl Computer {
        pub async fn new(dir: &Path, name: &str, id: &'static str, branch: &str) -> Self {
            let home = dir.join(name);
            fs::create_dir_all(home.join("repos")).unwrap();
            let location = home.to_string_lossy().into_owned();
            let clone = rules::clone_path(&location, URL).unwrap();
            fs::create_dir_all(Path::new(&clone).parent().unwrap()).unwrap();
            let remote = dir.join("remote").to_string_lossy().into_owned();
            git(dir, &["clone", "-q", "--bare", &remote, &clone]);
            let clone = Path::new(&clone);
            git(clone, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
            git(clone, &["fetch", "-q"]);
            let app = home.join(id).join("app").to_string_lossy().into_owned();
            git(clone, &["worktree", "add", "-q", "-b", branch, &app, "origin/main"]);
            let repo = Js::obj(vec![
                ("name", Js::str("app")),
                ("url", Js::str(URL)),
                ("path", Js::str(&app)),
            ]);
            let record = Js::obj(vec![
                ("id", Js::str(id)),
                ("status", Js::str("ready")),
                ("workspaceId", Js::Str(format!("sandbox-{id}"))),
                ("rootPath", Js::Str(home.join(id).to_string_lossy().into_owned())),
                ("branch", Js::str(branch)),
                ("repos", Js::Arr(vec![repo])),
            ]);
            let engine =
                Engine::new(home.join("data").to_string_lossy().into(), TestHost::default());
            engine.0.save(&record).await.unwrap();
            Computer { engine, dir: home, id }
        }

        pub fn app(&self) -> std::path::PathBuf {
            self.dir.join(self.id).join("app")
        }

        fn read(&self, file: &str) -> String {
            fs::read_to_string(self.app().join(file)).unwrap()
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_sandbox_arrives_and_the_source_keeps_everything() {
        let dir = tempfile::tempdir().unwrap();
        remote(dir.path());
        let from = Computer::new(dir.path(), "from", "sb1", "coc/task").await;
        let to = Computer::new(dir.path(), "to", "sb2", "coc/made").await;
        fs::write(from.app().join("b.txt"), "committed\n").unwrap();
        git(&from.app(), &["add", "-A"]);
        git(&from.app(), &["commit", "-q", "-m", "work"]);
        fs::write(from.app().join("a.txt"), "changed\n").unwrap();
        fs::write(from.app().join(".env"), "KEY=1").unwrap();
        fs::write(from.dir.join("sb1").join("left.txt"), "stays").unwrap();

        let listed = from.engine.local_files("sb1").await.unwrap();
        let paths: Vec<&str> = listed.iter().map(|file| &*file.path).collect();
        assert_eq!(paths, ["app/.env", "left.txt"]);

        let packed = dir.path().join("packed").to_string_lossy().into_owned();
        let moving = from.engine.record_move("sb1", "m1").await.unwrap();
        let known = to.engine.known_commits("sb2", &moving).await.unwrap();
        assert_eq!(known[0].len(), 1);
        let leave_out = ["left.txt".to_owned()];
        from.engine.pack_move("sb1", "m1", &known, &leave_out, &packed).await.unwrap();
        // An answer that got lost makes the source ask again.
        for _ in 0..2 {
            let unpacked =
                to.engine.unpack_move("sb2", "m1", "coc/task", &moving, Js::Null, &packed).await;
            assert_eq!(text(&unpacked.unwrap(), "branch"), "coc/task");
        }
        assert_eq!(git(&to.app(), &["branch", "--show-current"]), "coc/task");
        assert_eq!(git(&to.app(), &["branch", "--list", "coc/made"]), "");
        assert_eq!(git(&to.app(), &["status", "--porcelain"]), "M a.txt");
        assert_eq!(
            (to.read("a.txt"), to.read("b.txt")),
            ("changed\n".into(), "committed\n".into())
        );
        assert_eq!(to.read(".env"), "KEY=1");
        assert!(!to.dir.join("sb2").join("left.txt").exists());

        for (computer, id) in [(&from, "sb1"), (&to, "sb2")] {
            computer.engine.forget_move(id, "m1").await.unwrap();
            assert_eq!(git(&computer.app(), &["for-each-ref", "refs/coc-move/"]), "");
        }
        assert_eq!(git(&from.app(), &["status", "--porcelain"]), "M a.txt");

        // What is too big to put away keeps the folder.
        let big = from.dir.join("sb1").join("big");
        fs::write(&big, vec![b'x'; 6 * 1024 * 1024]).unwrap();
        for _ in 0..2 {
            let kept = from.engine.close_moved("sb1").await.unwrap();
            assert_eq!((&*status(&kept), &*text(&kept, "branch")), ("ready", "coc-moved/sb1"));
        }
        assert_eq!(from.read("a.txt"), "changed\n");
        assert_eq!(git(&from.app(), &["branch", "--show-current"]), "coc-moved/sb1");
        fs::remove_file(&big).unwrap();

        // Closing keeps the file that was left behind, and the changes.
        for _ in 0..2 {
            assert_eq!(status(&from.engine.close_moved("sb1").await.unwrap()), "parked");
        }
        assert!(!from.app().exists());
        let kept = local_files::saved_paths(&from.engine.0.data_dir, "sb1").unwrap();
        assert!(kept.iter().any(|path| path == "left.txt"), "{kept:?}");
        let clone = rules::clone_path(&from.dir.to_string_lossy(), URL).unwrap();
        assert_eq!(git(Path::new(&clone), &["show", "coc-moved/sb1:a.txt"]), "changed");
        assert_eq!(git(Path::new(&clone), &["branch", "--list", "coc/task"]), "");
        let restore = Js::obj(vec![("id", Js::str("sb1"))]);
        let refused = from.engine.call("restore", restore).await.unwrap_err();
        assert_eq!(refused.message, MOVED);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_sandbox_that_is_not_ready_or_has_other_repos_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        remote(dir.path());
        let from = Computer::new(dir.path(), "from", "sb1", "coc/task").await;
        let mut moving = from.engine.record_move("sb1", "m1").await.unwrap();
        moving[0].url = "https://github.com/acme/other".into();
        let refused = from.engine.known_commits("sb1", &moving).await.unwrap_err();
        assert_eq!(refused.status, Some(409));
        assert_eq!(from.engine.local_files("sb9").await.unwrap_err().status, Some(404));

        let record = from.engine.0.record("sb1").await.unwrap().unwrap();
        let parked = record.spread(vec![("status", Js::str("parked"))]);
        from.engine.0.save(&parked).await.unwrap();
        assert_eq!(from.engine.record_move("sb1", "m1").await.unwrap_err().status, Some(409));
    }
}
