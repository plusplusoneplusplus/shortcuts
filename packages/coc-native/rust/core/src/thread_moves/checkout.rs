//! The commits and uncommitted changes of one repo in a sandbox, packed as a
//! Git bundle and put back in a sandbox on another server.
//!
//! Packing leaves the source as it was: the changes are committed with an index
//! of their own, on refs that [`forget`] removes, so no branch, index or file
//! of the sandbox changes. What was staged stays staged on the other side, and
//! the rest comes back as uncommitted changes.
//!
//! A sandbox's checkouts are worktrees of a clone it shares with others, so
//! only the branches it had checked out, and the stashes made on them, are its
//! own. A stash made on no branch stays behind.
//!
//! In order: [`snapshot`] and [`borders`] on the source, [`known`] on the
//! target, [`bundle`] on the source, [`unpack`] on the target, and [`forget`]
//! on both. Each can be repeated. The caller keeps the sandbox still and holds
//! the lock of its shared clone.
//!
//! Host operations, as the sandbox engine's: `git(args, cwd, options)` answers
//! git's output.

use std::fs;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

use crate::forge_git::repo::submodule_update_args;
use crate::llm_tools::{Host, ToolError};
use crate::ralph::json::Js;
use crate::sandbox_manager::{is_inside, real_path};

/// What the target needs besides the bundle.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Packed {
    pub branches: Vec<Branch>,
    /// The repo's own checkout first, then those its chats added.
    pub trees: Vec<Tree>,
    /// Oldest first.
    pub stashes: Vec<Stash>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    pub commit: String,
    /// The remote and the ref there that it tracks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream: Option<(String, String)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tree {
    /// Relative to the sandbox's folder, with `/`.
    pub path: String,
    /// `None` when HEAD is detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub head: String,
    /// A commit of what is staged.
    pub staged: String,
    /// A commit of the files as they are, untracked ones too.
    pub files: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Stash {
    pub commit: String,
    pub message: String,
}

type Done<T> = Result<T, ToolError>;

/// The state files of Git operations that wait to be finished.
const UNFINISHED: [(&str, &str); 6] = [
    ("MERGE_HEAD", "merge"),
    ("rebase-merge", "rebase"),
    ("rebase-apply", "rebase"),
    ("CHERRY_PICK_HEAD", "cherry-pick"),
    ("REVERT_HEAD", "revert"),
    ("BISECT_LOG", "bisect"),
];

const MOVED_HEAD: &str = "checkout: moving from ";

#[rustfmt::skip]
const COMMIT: [&str; 7] = [
    "-c", "user.name=CoC", "-c", "user.email=coc@localhost", "commit-tree", "-m", "coc: move",
];

/// Records the repo in the sandbox at `root` as it is now, on refs of the move
/// `id`. `trees` are the folders of its worktrees there, its own checkout first.
pub async fn snapshot(id: &str, root: &str, trees: &[String], host: &impl Host) -> Done<Packed> {
    let own = trees.first().ok_or_else(|| ToolError::new("The sandbox has no checkout"))?;
    let git = Git { host, cwd: own };
    let folders: Vec<String> = trees.iter().map(|tree| real_path(tree)).collect();
    forget(id, own, host).await?;

    let mut packed = Packed { branches: Vec::new(), trees: Vec::new(), stashes: Vec::new() };
    let mut names = Vec::new();
    for dir in trees {
        let tree = Git { host, cwd: dir };
        packed.trees.push(tree.record(root, &folders).await?);
        names.extend(tree.visited().await?);
    }
    names.extend(packed.trees.iter().filter_map(|tree| tree.branch.clone()));

    let format =
        "--format=%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)";
    let listed = git.run(&["for-each-ref", format, "refs/heads/"]).await?;
    for line in listed.lines() {
        let mut parts = line.split('\0').map(str::to_owned);
        let mut part = || parts.next().unwrap_or_default();
        let (name, commit, remote, target) = (part(), part(), part(), part());
        let name = name.trim_start_matches("refs/heads/").to_owned();
        if names.contains(&name) {
            let upstream = (!remote.is_empty() && !target.is_empty()).then_some((remote, target));
            packed.branches.push(Branch { name, commit, upstream });
        }
    }
    // A checkout whose branch has no commit yet has no HEAD, which failed above.
    let stashes = git.run(&["stash", "list", "--format=%H%x00%gs"]).await?;
    for line in stashes.lines().rev() {
        let Some((commit, message)) = line.split_once('\0') else { continue };
        let on = message.strip_prefix("WIP on ").or_else(|| message.strip_prefix("On "));
        let on = on.and_then(|on| on.split_once(": "));
        if on.is_some_and(|(branch, _)| names.iter().any(|name| name == branch)) {
            let (commit, message) = (commit.to_owned(), message.to_owned());
            packed.stashes.push(Stash { commit, message });
        }
    }
    for (index, commit) in packed.commits().into_iter().enumerate() {
        git.run(&["update-ref", &format!("{}{index}", refs(id)), commit]).await?;
    }
    Ok(packed)
}

/// The commits the packed ones build on, as far as a remote has them. The
/// target needs only what comes after the ones it has.
pub async fn borders(id: &str, cwd: &str, host: &impl Host) -> Done<Vec<String>> {
    let git = Git { host, cwd };
    let commits = git.kept(id).await?;
    let mut list = vec!["rev-list", "--boundary"];
    list.extend(commits.iter().map(|(_, commit)| commit.as_str()));
    list.extend(["--not", "--remotes", "--"]);
    let listed = git.run(&list).await?;
    let mut borders: Vec<String> =
        listed.lines().filter_map(|line| line.strip_prefix('-')).map(str::to_owned).collect();
    // One that a remote has already is not in that list.
    borders.extend(commits.into_iter().map(|(_, commit)| commit));
    borders.sort();
    borders.dedup();
    Ok(borders)
}

/// Those of `commits` that the clone at `cwd` has with all their history.
pub async fn known(commits: &[String], cwd: &str, host: &impl Host) -> Done<Vec<String>> {
    let git = Git { host, cwd };
    let mut known = Vec::new();
    for commit in commits {
        check_commit(commit)?;
        // What an earlier try brought here is sent again, so there is always
        // something to send. Fails for a commit that is not there.
        let moves = "--exclude=refs/coc-move/*";
        let missing = ["rev-list", "-n", "1", commit, "--not", moves, "--all", "--"];
        let missing = git.run(&missing).await;
        if missing.is_ok_and(|missing| missing.is_empty()) {
            known.push(commit.clone());
        }
    }
    Ok(known)
}

/// Writes what the target lacks to `file`, given the commits it said it knows.
pub async fn bundle(
    id: &str,
    cwd: &str,
    known: &[String],
    file: &str,
    host: &impl Host,
) -> Done<()> {
    let git = Git { host, cwd };
    let kept = git.kept(id).await?;
    let mut args = vec!["bundle", "create", "--quiet", file];
    // Git leaves out a ref whose commit is known, and refuses to write none.
    // There is always one: the snapshot of a checkout is a new commit.
    args.extend(kept.iter().map(|(name, _)| name.as_str()));
    args.push("--not");
    for commit in known {
        check_commit(commit)?;
        args.push(commit);
    }
    git.run(&args).await.map(drop)
}

/// The sandbox a packed repo goes into. Whatever it held of the repo is
/// replaced; ignored files stay.
#[derive(Clone, Copy, Debug)]
pub struct Target<'a> {
    pub root: &'a str,
    /// The repo's own checkout, and the branch made for it.
    pub own: &'a str,
    pub branch: Option<&'a str>,
    /// The options of git commands that reach the remote.
    pub network: &'a Js,
}

/// Puts the packed repo into the target, and checks that everything arrived.
pub async fn unpack(
    id: &str,
    to: Target<'_>,
    file: &str,
    packed: &Packed,
    host: &impl Host,
) -> Done<()> {
    let Target { root, own, branch, network } = to;
    packed.check()?;
    let git = Git { host, cwd: own };
    let refs = format!("{}*", refs(id));
    let fetch = ["fetch", "-q", "--no-tags", "--no-write-fetch-head", file];
    git.run(&[&fetch[..], &[&format!("+{refs}:{refs}")]].concat()).await?;

    git.check_branches(packed, root, branch).await?;
    git.run(&["checkout", "-q", "--force", "--detach"]).await?;
    for Branch { name, commit, upstream } in &packed.branches {
        git.run(&["update-ref", &format!("refs/heads/{name}"), commit]).await?;
        if let Some((remote, target)) = upstream {
            git.run(&["config", &format!("branch.{name}.remote"), remote]).await?;
            git.run(&["config", &format!("branch.{name}.merge"), target]).await?;
        }
    }
    let listed = git.run(&["stash", "list", "--format=%H"]).await?;
    for Stash { commit, message } in &packed.stashes {
        if !listed.lines().any(|line| line == commit) {
            git.run(&["stash", "store", "-q", "-m", message, commit]).await?;
        }
    }

    let mut dirs = Vec::new();
    for (index, tree) in packed.trees.iter().enumerate() {
        let dir = match index {
            0 => own.to_owned(),
            _ => Path::new(root).join(&tree.path).to_string_lossy().into_owned(),
        };
        if !Path::new(&dir).join(".git").exists() {
            let add = ["worktree", "add", "-q", "--force", "--detach", "--no-checkout"];
            git.run(&[&add[..], &[&dir, &tree.head]].concat()).await?;
        }
        Git { host, cwd: &dir }.restore(tree, &packed.branches, network).await?;
        dirs.push(dir);
    }
    // Last, because a checkout can hold another one.
    for (tree, dir) in packed.trees.iter().zip(&dirs) {
        Git { host, cwd: dir }.check(tree).await?;
    }
    Ok(())
}

/// Removes the move's refs from the clone.
pub async fn forget(id: &str, cwd: &str, host: &impl Host) -> Done<()> {
    let git = Git { host, cwd };
    for (name, _) in git.kept(id).await? {
        git.run(&["update-ref", "-d", &name]).await?;
    }
    Ok(())
}

fn refs(id: &str) -> String {
    format!("refs/coc-move/{id}/")
}

fn check_commit(commit: &str) -> Done<()> {
    if commit.len() >= 40 && commit.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(());
    }
    Err(ToolError::new("Invalid commit id"))
}

impl Packed {
    fn commits(&self) -> Vec<&str> {
        let trees = self.trees.iter().flat_map(|tree| [&tree.head, &tree.staged, &tree.files]);
        let branches = self.branches.iter().map(|branch| &branch.commit);
        let stashes = self.stashes.iter().map(|stash| &stash.commit);
        let mut commits: Vec<&str> =
            trees.chain(branches).chain(stashes).map(String::as_str).collect();
        commits.sort_unstable();
        commits.dedup();
        commits
    }

    /// It came from another server: nothing in it may name a place outside the
    /// sandbox, or read as an option.
    fn check(&self) -> Done<()> {
        self.commits().into_iter().try_for_each(check_commit)?;
        let inside = |tree: &Tree| {
            Path::new(&tree.path).components().all(|part| matches!(part, Component::Normal(_)))
        };
        if self.trees.is_empty() || !self.trees.iter().all(inside) {
            return Err(ToolError::new("Invalid checkout path"));
        }
        Ok(())
    }
}

struct Git<'a, H> {
    host: &'a H,
    cwd: &'a str,
}

impl<H: Host> Git<'_, H> {
    async fn run(&self, args: &[&str]) -> Done<String> {
        self.call(args, Js::Undef).await
    }

    async fn call(&self, args: &[&str], options: Js) -> Done<String> {
        let args = Js::Arr(args.iter().copied().map(Js::str).collect());
        let output = self.host.call("git", vec![args, Js::str(self.cwd), options]).await?;
        Ok(output.js_string().trim().to_owned())
    }

    /// The move's refs and their commits.
    async fn kept(&self, id: &str) -> Done<Vec<(String, String)>> {
        let format = "--format=%(refname) %(objectname)";
        let listed = self.run(&["for-each-ref", format, &refs(id)]).await?;
        let pairs = listed.lines().filter_map(|line| line.split_once(' '));
        Ok(pairs.map(|(name, commit)| (name.to_owned(), commit.to_owned())).collect())
    }

    /// A file of this worktree's Git folder.
    async fn file(&self, name: &str) -> Done<String> {
        self.run(&["rev-parse", "--path-format=absolute", "--git-path", name]).await
    }

    async fn tree_of(&self, commit: &str) -> Done<String> {
        self.run(&["rev-parse", "--verify", "--quiet", &format!("{commit}^{{tree}}")]).await
    }

    /// Runs git commands one after the other on a copy of the index, and
    /// answers what each says.
    async fn beside_index(&self, commands: &[&[&str]]) -> Done<Vec<String>> {
        let index = self.file("index").await?;
        let copy = format!("{index}.coc-move");
        fs::copy(&index, &copy).map_err(|error| {
            ToolError::new(format!("The index of {} can't be read: {error}", self.cwd))
        })?;
        let env = Js::obj(vec![("GIT_INDEX_FILE", Js::str(&copy))]);
        let mut said = Vec::new();
        let mut result = Ok(());
        for command in commands {
            match self.call(command, Js::obj(vec![("env", env.clone())])).await {
                Ok(output) => said.push(output),
                Err(error) => {
                    result = Err(error);
                    break;
                }
            }
        }
        let _ = fs::remove_file(&copy);
        result.map(|()| said)
    }

    /// The branch HEAD is on, and its commit.
    async fn head(&self) -> Done<(Option<String>, String)> {
        let on = self.run(&["rev-parse", "--symbolic-full-name", "HEAD"]).await?;
        let commit = self.run(&["rev-parse", "--verify", "HEAD^{commit}"]).await?;
        Ok((on.strip_prefix("refs/heads/").map(str::to_owned), commit))
    }

    /// The branches that were checked out here.
    async fn visited(&self) -> Done<Vec<String>> {
        let log = self.run(&["reflog", "show", "--format=%gs", "HEAD", "--"]).await?;
        let moves = log.lines().filter_map(|line| line.strip_prefix(MOVED_HEAD));
        let names = moves.filter_map(|line| line.split_once(" to "));
        Ok(names.flat_map(|(from, to)| [from.to_owned(), to.to_owned()]).collect())
    }

    async fn record(&self, root: &str, folders: &[String]) -> Done<Tree> {
        let folder = real_path(self.cwd);
        let root = real_path(root);
        let path = Path::new(&folder).strip_prefix(&root).ok();
        let path = path.map(|path| path.to_string_lossy().replace('\\', "/"));
        let path = path
            .filter(|path| !path.is_empty())
            .ok_or_else(|| ToolError::new("A checkout is outside the sandbox's folder"))?;
        for (file, what) in UNFINISHED {
            if Path::new(&self.file(file).await?).exists() {
                let message = format!("{path} is in the middle of a {what}. Finish or abort it");
                return Err(ToolError::new(message));
            }
        }
        self.check_submodules(&path).await?;

        let (branch, head) = self.head().await?;
        let said = self.beside_index(&[&["write-tree"], &["add", "-A"], &["write-tree"]]).await?;
        let staged = self.commit(&said[0], &head).await?;
        let files = self.commit(&said[2], &staged).await?;

        // Git records a repository inside the checkout by its commit alone.
        let changed = ["diff-tree", "-r", "-z", "--no-renames", &staged, &files];
        let changed = self.run(&changed).await?;
        let mut changed = changed.split('\0');
        while let (Some(entry), Some(name)) = (changed.next(), changed.next()) {
            let inner = real_path(&Path::new(self.cwd).join(name).to_string_lossy());
            if entry.starts_with(":000000 160000 ") && !folders.contains(&inner) {
                let message = format!("{path}/{name} is a Git repository of its own. Move it out");
                return Err(ToolError::new(message));
            }
        }
        Ok(Tree { path, branch, head, staged, files })
    }

    async fn commit(&self, tree: &str, parent: &str) -> Done<String> {
        self.run(&[&COMMIT[..], &["-p", parent, tree]].concat()).await
    }

    /// The target checks submodules out from their remotes, so everything in
    /// them must be there.
    async fn check_submodules(&self, path: &str) -> Done<()> {
        let list = ["submodule", "--quiet", "foreach", "--recursive", "echo \"$displaypath\""];
        for name in self.run(&list).await?.lines() {
            let dir = Path::new(self.cwd).join(name).to_string_lossy().into_owned();
            let git = Git { host: self.host, cwd: &dir };
            let unsaved = !git.run(&["status", "--porcelain"]).await?.is_empty();
            let unpushed = ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"];
            if unsaved || !git.run(&unpushed).await?.is_empty() {
                let what = if unsaved {
                    "changes that are not committed"
                } else {
                    "commits that are not pushed"
                };
                let message = format!("The submodule {path}/{name} has {what}");
                return Err(ToolError::new(message));
            }
        }
        Ok(())
    }

    /// Refuses a branch that is in use outside the sandbox, or whose commits
    /// here the packed one lacks. `own` is the branch made for this sandbox.
    async fn check_branches(&self, packed: &Packed, root: &str, own: Option<&str>) -> Done<()> {
        let format = "--format=%(refname)%00%(objectname)%00%(worktreepath)";
        let listed = self.run(&["for-each-ref", format, "refs/heads/"]).await?;
        for line in listed.lines() {
            let mut parts = line.split('\0');
            let mut part = || parts.next().unwrap_or_default();
            let (name, commit, dir) = (part(), part(), part());
            let name = name.trim_start_matches("refs/heads/");
            let Some(branch) = packed.branches.iter().find(|branch| branch.name == name) else {
                continue;
            };
            if !dir.is_empty() && !is_inside(&real_path(dir), &real_path(root)) {
                let message = format!("Another sandbox on that computer uses the branch {name}");
                return Err(ToolError::new(message));
            }
            let lost = ["rev-list", "-n", "1", commit, "--not", &branch.commit, "--"];
            if own != Some(name) && !self.run(&lost).await?.is_empty() {
                let message =
                    format!("The branch {name} on that computer has commits this one lacks");
                return Err(ToolError::new(message));
            }
        }
        Ok(())
    }

    async fn restore(&self, tree: &Tree, branches: &[Branch], network: &Js) -> Done<()> {
        // Its log tells a later move which branches are the sandbox's.
        for branch in branches {
            let name = format!("refs/heads/{}", branch.name);
            let to = tree.branch.as_deref().unwrap_or(&tree.head);
            let message = format!("{MOVED_HEAD}{} to {to}", branch.name);
            self.run(&["symbolic-ref", "-m", &message, "HEAD", &name]).await?;
        }
        match &tree.branch {
            Some(branch) => {
                self.run(&["symbolic-ref", "HEAD", &format!("refs/heads/{branch}")]).await?
            }
            None => self.run(&["update-ref", "--no-deref", "HEAD", &tree.head]).await?,
        };
        self.run(&["read-tree", "--reset", "-u", &tree.files]).await?;
        self.run(&["clean", "-fdq"]).await?;
        if let Some(args) = submodule_update_args(self.cwd) {
            let args: Vec<&str> = args.iter().map(String::as_str).collect();
            self.call(&args, network.clone()).await?;
        }
        self.run(&["read-tree", "-m", &tree.staged]).await.map(drop)
    }

    /// Whether the checkout is what was packed.
    async fn check(&self, tree: &Tree) -> Done<()> {
        let files = ["read-tree", "--reset", &tree.files];
        let said =
            self.beside_index(&[&["write-tree"], &files, &["add", "-u"], &["write-tree"]]).await?;
        let same = self.head().await? == (tree.branch.clone(), tree.head.clone())
            && said[0] == self.tree_of(&tree.staged).await?
            && said[3] == self.tree_of(&tree.files).await?;
        if same {
            return Ok(());
        }
        Err(ToolError::new(format!("{} did not arrive as it was", tree.path)))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::process::Command;

    use super::*;
    use crate::llm_tools::HostFuture;

    fn try_git(cwd: &Path, args: &[&str], env: &[(String, String)]) -> Result<String, String> {
        let output = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
            .args(["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false"])
            .args(["-c", "protocol.file.allow=always"])
            .args(args)
            .envs(env.iter().cloned())
            .current_dir(cwd)
            .output()
            .unwrap();
        let text = |bytes| String::from_utf8_lossy(bytes).trim_end().to_owned();
        if output.status.success() {
            Ok(text(&output.stdout))
        } else {
            Err(text(&output.stderr))
        }
    }

    fn git(cwd: &Path, args: &[&str]) -> String {
        try_git(cwd, args, &[]).unwrap_or_else(|error| panic!("{args:?}: {error}"))
    }

    struct TestHost;

    impl Host for TestHost {
        fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
            assert_eq!(op, "git");
            let Js::Arr(list) = &args[0] else { panic!("git takes a list") };
            let list: Vec<String> = list.iter().map(Js::js_string).collect();
            let list: Vec<&str> = list.iter().map(String::as_str).collect();
            let env = match args[2].prop("env") {
                Js::Obj(env) => env.iter().map(|(key, to)| (key.clone(), to.js_string())).collect(),
                _ => Vec::new(),
            };
            let answer = try_git(Path::new(&args[1].js_string()), &list, &env);
            Box::pin(std::future::ready(answer.map(Js::Str).map_err(ToolError::new)))
        }
    }

    /// A remote with one commit on main.
    struct Fixture {
        dir: tempfile::TempDir,
    }

    /// A computer with its shared clone and one sandbox on the branch `task`.
    struct Computer {
        clone: PathBuf,
        root: PathBuf,
        app: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            git(dir.path(), &["init", "-q", "--bare", "-b", "main", "remote.git"]);
            git(dir.path(), &["clone", "-q", "remote.git", "seed"]);
            let f = Fixture { dir };
            git(&f.seed(), &["checkout", "-q", "-B", "main"]);
            f.push("kept.txt", "one\n");
            f
        }

        fn seed(&self) -> PathBuf {
            self.dir.path().join("seed")
        }

        fn push(&self, file: &str, text: &str) {
            commit(&self.seed(), file, text);
            git(&self.seed(), &["push", "-q", "origin", "main"]);
        }

        fn computer(&self, name: &str) -> Computer {
            let home = self.dir.path().join(name);
            let (clone, root) = (home.join("clone.git"), home.join("sandbox"));
            std::fs::create_dir_all(&root).unwrap();
            git(&home, &["clone", "-q", "--bare", "../remote.git", "clone.git"]);
            git(&clone, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
            git(&clone, &["fetch", "-q", "origin"]);
            let app = root.join("app");
            let add = ["worktree", "add", "-q", "-b", "task", app.to_str().unwrap(), "origin/main"];
            git(&clone, &add);
            Computer { clone, root, app }
        }

        async fn send(&self, trees: &[&Path], from: &Computer, to: &Computer) -> Done<Packed> {
            let trees: Vec<String> = trees.iter().map(|tree| path(tree)).collect();
            let packed = snapshot("m1", &path(&from.root), &trees, &TestHost).await?;
            let borders = borders("m1", &path(&from.clone), &TestHost).await?;
            let known = known(&borders, &path(&to.clone), &TestHost).await?;
            let file = path(&self.dir.path().join("move.bundle"));
            bundle("m1", &path(&from.clone), &known, &file, &TestHost).await?;
            forget("m1", &path(&from.clone), &TestHost).await?;
            // As it travels.
            let packed: Packed =
                serde_json::from_str(&serde_json::to_string(&packed).unwrap()).unwrap();
            let (root, app) = (path(&to.root), path(&to.app));
            let network = &Js::Undef;
            let target = Target { root: &root, own: &app, branch: Some("task"), network };
            for _ in 0..2 {
                unpack("m1", target, &file, &packed, &TestHost).await?;
            }
            forget("m1", &path(&to.clone), &TestHost).await?;
            Ok(packed)
        }
    }

    fn path(path: &Path) -> String {
        path.to_str().unwrap().to_owned()
    }

    fn commit(repo: &Path, file: &str, text: &str) -> String {
        write(repo, file, text);
        git(repo, &["add", file]);
        git(repo, &["commit", "-q", "-m", &format!("{file}: {text:?}")]);
        git(repo, &["rev-parse", "HEAD"])
    }

    fn write(repo: &Path, file: &str, text: &str) {
        let file = repo.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    /// All a chat can see of a checkout with Git.
    fn seen(checkout: &Path) -> Vec<String> {
        [
            &["status", "--porcelain", "--branch", "--untracked-files=all"][..],
            &["log", "--format=%H %s", "HEAD"],
            &["diff"],
            &["diff", "--cached"],
            &["stash", "list", "--format=%H %gs"],
        ]
        .map(|args| git(checkout, args))
        .into()
    }

    fn refs_of(clone: &Path) -> String {
        git(clone, &["for-each-ref"])
    }

    #[tokio::test]
    async fn everything_arrives_and_the_source_stays_as_it_was() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        // Another branch it worked on, one of another sandbox, and stashes.
        git(&from.app, &["checkout", "-q", "-b", "side"]);
        let side = commit(&from.app, "side.txt", "side\n");
        git(&from.app, &["checkout", "-q", "task"]);
        git(&from.clone, &["branch", "not-mine", "side"]);
        commit(&from.app, "work.txt", "a\nb\n");
        commit(&from.app, "gone.txt", "x\n");
        git(&from.app, &["push", "-q", "origin", "task"]);
        git(&from.app, &["fetch", "-q"]);
        git(&from.app, &["branch", "-q", "--set-upstream-to", "origin/task"]);
        commit(&from.app, "later.txt", "not pushed\n");
        for text in ["first\n", "second\n"] {
            write(&from.app, "work.txt", text);
            git(&from.app, &["stash", "push", "-q", "-m", text.trim()]);
        }
        // Staged, changed after staging, deleted, untracked and ignored files.
        write(&from.app, "work.txt", "a\nstaged\n");
        write(&from.app, ".gitignore", "*.secret\n");
        git(&from.app, &["add", "work.txt", ".gitignore"]);
        write(&from.app, "work.txt", "a\nstaged\nand more\n");
        std::fs::remove_file(from.app.join("gone.txt")).unwrap();
        write(&from.app, "new dir/ünïcode.txt", "new\n");
        write(&from.app, "a.secret", "stays\n");

        let (before, refs) = (seen(&from.app), refs_of(&from.clone));
        // The target's base is newer, and its setup changed files.
        f.push("kept.txt", "two\n");
        git(&to.clone, &["fetch", "-q", "origin"]);
        git(&to.app, &["reset", "-q", "--hard", "origin/main"]);
        write(&to.app, "kept.txt", "changed by setup\n");
        write(&to.app, "left by setup.txt", "x\n");
        write(&to.app, "b.secret", "of the target\n");
        git(&to.clone, &["fetch", "-q", "origin"]);

        f.send(&[&from.app], &from, &to).await.unwrap();
        assert_eq!(seen(&from.app), before);
        assert_eq!(refs_of(&from.clone), refs);
        assert!(!from.app.join("../../clone.git/worktrees/app/index.coc-move").exists());

        let mut after = seen(&to.app);
        // Ignored files are not part of this; they show in neither.
        assert_eq!(std::mem::take(&mut after), before);
        assert!(to.app.join("b.secret").exists() && !to.app.join("a.secret").exists());
        assert_eq!(git(&to.clone, &["rev-parse", "side"]), side);
        assert!(!refs_of(&to.clone).contains("not-mine"));
        assert!(!refs_of(&to.clone).contains("coc-move"));
    }

    #[tokio::test]
    async fn a_checkout_without_changes_can_go_and_come_back() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        git(&from.app, &["checkout", "-q", "-b", "side"]);
        git(&from.app, &["checkout", "-q", "task"]);
        commit(&from.app, "work.txt", "a\n");
        f.send(&[&from.app], &from, &to).await.unwrap();
        // It goes on there, on both branches, and comes back.
        commit(&to.app, "work.txt", "b\n");
        let packed = f.send(&[&to.app], &to, &from).await.unwrap();
        assert_eq!(seen(&from.app), seen(&to.app));
        let names: Vec<_> = packed.branches.iter().map(|branch| branch.name.as_str()).collect();
        assert_eq!(names, ["side", "task"]);
    }

    #[tokio::test]
    async fn checkouts_a_chat_added_arrive_at_the_same_place() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        let (beside, inside) = (from.root.join("beside"), from.app.join("trees/inside"));
        git(&from.app, &["worktree", "add", "-q", "-b", "beside", beside.to_str().unwrap()]);
        git(&from.app, &["worktree", "add", "-q", "--detach", inside.to_str().unwrap()]);
        commit(&beside, "beside.txt", "x\n");
        let detached = commit(&inside, "inside.txt", "y\n");
        write(&inside, "draft.txt", "z\n");

        let packed = f.send(&[&from.app, &beside, &inside], &from, &to).await.unwrap();
        assert_eq!(packed.trees[2].path, "app/trees/inside");
        assert_eq!(seen(&to.root.join("beside")), seen(&beside));
        assert_eq!(seen(&to.app.join("trees/inside")), seen(&inside));
        assert_eq!(git(&to.app.join("trees/inside"), &["rev-parse", "HEAD"]), detached);
        assert_eq!(seen(&to.app), seen(&from.app));
    }

    #[tokio::test]
    async fn commits_whose_base_the_target_lacks_arrive_too() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        // Built on a remote branch that is gone since.
        commit(&f.seed(), "old.txt", "x\n");
        git(&f.seed(), &["push", "-q", "origin", "HEAD:refs/heads/old"]);
        git(&from.app, &["fetch", "-q"]);
        git(&from.app, &["reset", "-q", "--hard", "origin/old"]);
        git(&f.seed(), &["push", "-q", "origin", ":old"]);
        commit(&from.app, "work.txt", "a\n");
        f.send(&[&from.app], &from, &to).await.unwrap();
        assert_eq!(seen(&to.app), seen(&from.app));
    }

    #[tokio::test]
    async fn refuses_what_it_can_not_bring_over() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        write(&from.app, "inner/file.txt", "x\n");
        git(&from.app.join("inner"), &["init", "-q"]);
        commit(&from.app.join("inner"), "file.txt", "y\n");
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        assert_eq!(error.message, "app/inner is a Git repository of its own. Move it out");
        std::fs::remove_dir_all(from.app.join("inner")).unwrap();

        git(&from.app, &["checkout", "-q", "-b", "other"]);
        commit(&from.app, "kept.txt", "theirs\n");
        git(&from.app, &["checkout", "-q", "task"]);
        commit(&from.app, "kept.txt", "mine\n");
        assert!(try_git(&from.app, &["merge", "-q", "other"], &[]).is_err());
        let before = seen(&from.app);
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        assert_eq!(error.message, "app is in the middle of a merge. Finish or abort it");
        assert_eq!(seen(&from.app), before);
    }

    #[tokio::test]
    async fn never_takes_a_branch_from_another_sandbox() {
        let f = Fixture::new();
        let (from, to) = (f.computer("a"), f.computer("b"));
        git(&from.app, &["checkout", "-q", "-b", "side"]);
        commit(&from.app, "side.txt", "mine\n");
        let other = to.root.with_file_name("other");
        let add = ["worktree", "add", "-q", "-b", "side", other.to_str().unwrap(), "origin/main"];
        git(&to.clone, &add);
        let theirs = commit(&other, "side.txt", "theirs\n");
        let before = seen(&to.app);
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        assert_eq!(error.message, "Another sandbox on that computer uses the branch side");
        git(&other, &["checkout", "-q", "--detach"]);
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        assert_eq!(error.message, "The branch side on that computer has commits this one lacks");
        assert_eq!(git(&to.clone, &["rev-parse", "side"]), theirs);
        assert_eq!(seen(&to.app), before);
    }

    #[tokio::test]
    async fn submodules_come_from_their_remote() {
        let f = Fixture::new();
        let library = f.dir.path().join("library");
        git(f.dir.path(), &["init", "-q", "-b", "main", "library"]);
        commit(&library, "lib.txt", "1\n");
        git(&f.seed(), &["submodule", "--quiet", "add", library.to_str().unwrap(), "lib"]);
        git(&f.seed(), &["commit", "-q", "-m", "Add lib"]);
        git(&f.seed(), &["push", "-q", "origin", "main"]);
        let newer = commit(&library, "lib.txt", "2\n");

        let (from, to) = (f.computer("a"), f.computer("b"));
        let lib = from.app.join("lib");
        git(&from.app, &["submodule", "--quiet", "update", "--init"]);
        git(&lib, &["fetch", "-q"]);
        git(&lib, &["checkout", "-q", &newer]);
        f.send(&[&from.app], &from, &to).await.unwrap();
        assert_eq!(git(&to.app.join("lib"), &["rev-parse", "HEAD"]), newer);
        assert_eq!(seen(&to.app), seen(&from.app));

        write(&lib, "lib.txt", "3\n");
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        let expected = "The submodule app/lib has changes that are not committed";
        assert_eq!(error.message, expected);
        git(&lib, &["commit", "-q", "-a", "-m", "3"]);
        let error = f.send(&[&from.app], &from, &to).await.unwrap_err();
        assert_eq!(error.message, "The submodule app/lib has commits that are not pushed");
    }

    #[test]
    fn refuses_a_manifest_that_points_outside_the_sandbox() {
        let sha = "a".repeat(40);
        let packed = |path: &str, head: &str| Packed {
            branches: vec![],
            stashes: vec![],
            trees: vec![Tree {
                path: path.into(),
                branch: None,
                head: head.into(),
                staged: sha.clone(),
                files: sha.clone(),
            }],
        };
        assert!(packed("app/inner", &sha).check().is_ok());
        assert!(packed("../app", &sha).check().is_err());
        assert!(packed("/app", &sha).check().is_err());
        assert!(packed("app", "--output=x").check().is_err());
    }
}
