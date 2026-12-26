//! What a sandbox's checkouts hold: which worktrees are its own, the work in
//! each that no remote has, and the commits that keep it before the folder
//! goes. Also the changes a sandbox hands on, as a pull request or into a
//! project's own folder.
//!
//! Host operations: `git(args, cwd)` answers git's output and
//! `branchMerged(repo, branch)` whether a pull request from the branch merged.
//! `args.record` is always the sandbox's record and `args.repo` one of its repos.

use std::path::Path;

use super::project_threads::links::given;
use crate::devtunnel::js::utf16_prefix;
use crate::llm_tools::{is, items, some, Host, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::sandbox_lifecycle::{worktree_has_uncommitted_changes, worktree_holds_work};
use crate::sandbox_manager::{clone_path, common_dir_is_clone, sandbox_worktrees, SandboxWorktree};
use crate::sandbox_plan::base_ref_candidates;
use crate::schedules::js_trim;

/// Longest git or pull request error a result carries.
const ERROR_MAX: usize = 2_000;
const SNAPSHOT_MESSAGE: &str = "coc: snapshot before cleanup";

/// Git's trimmed output.
async fn git(host: &impl Host, args: &[&str], cwd: &str) -> Result<String, ToolError> {
    let args = Js::Arr(args.iter().copied().map(Js::str).collect());
    let output = host.call("git", vec![args, Js::str(cwd)]).await?;
    Ok(js_trim(&output.js_string()).to_owned())
}

/// `Number(count) || 0`.
fn number(count: &str) -> f64 {
    count.parse().ok().filter(|count: &f64| count.is_finite()).unwrap_or(0.0)
}

fn text(value: &Js, key: &str) -> String {
    value.prop(key).js_string()
}

/// The shared clone of a sandbox's repo.
pub fn clone_of(record: &Js, repo: &Js) -> Result<String, ToolError> {
    let root = text(record, "rootPath");
    let location = Path::new(&root).parent().unwrap_or(Path::new(&root)).to_string_lossy();
    clone_path(&location, &text(repo, "url")).map_err(ToolError::new)
}

/// This repo's worktrees inside the sandbox, without other sandboxes' on the
/// same clone, and the real path of the repo's own checkout.
async fn own(
    record: &Js,
    repo: &Js,
    host: &impl Host,
) -> Result<(Vec<SandboxWorktree>, String), ToolError> {
    let listed = git(host, &["worktree", "list", "--porcelain"], &clone_of(record, repo)?).await?;
    let (root, path) = (text(record, "rootPath"), text(repo, "path"));
    sandbox_worktrees(&listed, &root, &path, &text(repo, "name")).map_err(ToolError::new)
}

/// [`own`] as `{ dir, branch? }`.
pub async fn list(args: &Js, host: &impl Host) -> ToolResult {
    let (listed, _) = own(&args.prop("record"), &args.prop("repo"), host).await?;
    let listed = listed.into_iter().map(|worktree| {
        let branch = worktree.branch.map_or(Js::Undef, Js::Str);
        given(vec![("dir", Js::Str(worktree.dir)), ("branch", branch)])
    });
    Ok(Js::Arr(listed.collect()))
}

/// The work one worktree holds.
#[derive(Clone, Default)]
pub struct Work {
    pub path: String,
    /// The repo's own checkout, not one a chat added.
    pub main: bool,
    /// None when HEAD is detached.
    pub branch: Option<String>,
    pub uncommitted: bool,
    /// Git cannot read the worktree; it counts as holding uncommitted work.
    pub unreadable: bool,
    /// Commits no remote branch has.
    pub unpushed: f64,
    /// Commits the default branch lacks, unless their pull request is finished.
    pub unmerged: f64,
}

impl Work {
    pub fn holds_work(&self) -> bool {
        worktree_holds_work(self.uncommitted, self.unpushed, self.unmerged)
    }

    fn to_js(&self, repo: &Js) -> Js {
        given(vec![
            ("repo", repo.prop("name")),
            ("path", Js::str(&self.path)),
            ("main", Js::Bool(self.main)),
            ("branch", Js::opt_str(self.branch.as_deref())),
            ("uncommitted", Js::Bool(self.uncommitted)),
            ("unpushedCommits", Js::Num(self.unpushed)),
            ("unmergedCommits", Js::Num(self.unmerged)),
        ])
    }
}

/// The clone's default branch as a remote-tracking ref, or the repo's base commit.
async fn default_branch(clone: &str, repo: &Js, host: &impl Host) -> Option<String> {
    let head = git(host, &["symbolic-ref", "--short", "-q", "HEAD"], clone).await;
    if let Some(head) = head.ok().filter(|head| !head.is_empty()) {
        let head = format!("refs/remotes/origin/{head}");
        if commit(&head, clone, host).await.is_some() {
            return Some(head);
        }
    }
    let base = repo.prop("baseSha");
    base.truthy().then(|| base.js_string())
}

/// The commit `name` stands for, if any.
async fn commit(name: &str, cwd: &str, host: &impl Host) -> Option<String> {
    if name.starts_with('-') {
        return None;
    }
    let name = format!("{name}^{{commit}}");
    let sha = git(host, &["rev-parse", "--verify", "--quiet", &name], cwd).await.ok()?;
    Some(sha).filter(|sha| !sha.is_empty())
}

pub fn settled(pull_request: &Js) -> bool {
    let state = pull_request.prop("state");
    is(&state, "merged") || is(&state, "closed")
}

/// Whether a branch's work is finished: its pull request settled (the
/// sandbox's own branch), or merged (asked of the host).
async fn handled(record: &Js, repo: &Js, branch: &str, lookup: bool, host: &impl Host) -> bool {
    if is(&record.prop("branch"), branch) {
        return settled(&repo.prop("pullRequest"));
    }
    lookup
        && host
            .call("branchMerged", vec![repo.clone(), Js::str(branch)])
            .await
            .is_ok_and(|merged| merged.truthy())
}

/// The work each of the repo's worktrees holds. One git cannot read counts as
/// holding uncommitted work. `lookup` may ask the host whether other branches
/// were merged.
pub async fn work(
    record: &Js,
    repo: &Js,
    lookup: bool,
    host: &impl Host,
) -> Result<Vec<Work>, ToolError> {
    let (listed, mine) = own(record, repo, host).await?;
    let main = default_branch(&clone_of(record, repo)?, repo, host).await;
    let others: Vec<String> = listed.iter().map(|worktree| worktree.real.clone()).collect();
    let mut works = Vec::new();
    for worktree in listed {
        let unread = Work {
            main: worktree.real == mine,
            path: worktree.dir,
            branch: worktree.branch.filter(|branch| !branch.is_empty()),
            uncommitted: true,
            unreadable: true,
            ..Default::default()
        };
        let read = async {
            let dir = &unread.path;
            // Untrimmed: a status line may start with a space. Every untracked
            // file on its own: git otherwise names only the folder, which hides
            // files that sit beside a worktree a chat added there.
            let status = ["status", "--porcelain", "-z", "--untracked-files=all"];
            let status = Js::Arr(status.into_iter().map(Js::str).collect());
            let status = host.call("git", vec![status, Js::str(dir)]).await?.js_string();
            let uncommitted = worktree_has_uncommitted_changes(&status, &worktree.real, &others);
            let unpushed = ["rev-list", "--count", "HEAD", "--not", "--remotes"];
            let unpushed = number(&git(host, &unpushed, dir).await?);
            let mut unmerged = 0.0;
            if let Some(main) = main.as_ref().filter(|_| unpushed == 0.0) {
                let range = format!("{main}..HEAD");
                unmerged = number(&git(host, &["rev-list", "--count", &range], dir).await?);
                if let Some(branch) = unread.branch.as_ref() {
                    if unmerged > 0.0
                        && !uncommitted
                        && handled(record, repo, branch, lookup, host).await
                    {
                        unmerged = 0.0;
                    }
                }
            }
            Ok::<_, ToolError>(Work {
                uncommitted,
                unreadable: false,
                unpushed,
                unmerged,
                ..unread.clone()
            })
        };
        works.push(read.await.unwrap_or_else(|_| unread.clone()));
    }
    Ok(works)
}

pub async fn list_work(args: &Js, host: &impl Host) -> ToolResult {
    let (record, repo) = (args.prop("record"), args.prop("repo"));
    let lookup = args.prop("lookupMerged") != Js::Bool(false);
    let works = work(&record, &repo, lookup, host).await?;
    Ok(Js::Arr(works.iter().map(|work| work.to_js(&repo)).collect()))
}

/// The branches that hold work in the repo's worktrees.
pub async fn held_branches(args: &Js, host: &impl Host) -> ToolResult {
    let works = work(&args.prop("record"), &args.prop("repo"), true, host).await?;
    let held = works.into_iter().filter(Work::holds_work).filter_map(|work| work.branch);
    Ok(Js::Arr(held.map(Js::Str).collect()))
}

fn exists(repo: &Js) -> bool {
    Path::new(&text(repo, "path")).exists()
}

/// Uncommitted changes in any worktree, or commits no remote branch has (or,
/// in the main checkout, no pull request). Unreadable worktrees count as work.
pub async fn has_unsaved_work(args: &Js, host: &impl Host) -> Js {
    let record = args.prop("record");
    for repo in items(&record.prop("repos")) {
        if repo.prop("readOnly").truthy() || !exists(repo) {
            continue;
        }
        let Ok(works) = work(&record, repo, false, host).await else { return Js::Bool(true) };
        if works.iter().any(|work| work.uncommitted || work.unpushed > 0.0) {
            return Js::Bool(true);
        }
        if !repo.prop("pullRequest").truthy() && has_commits(repo, host).await.unwrap_or(true) {
            return Js::Bool(true);
        }
    }
    Js::Bool(false)
}

/// Commit everything in each of the repo's worktrees (untracked files too) on
/// its own branch. A detached worktree that holds work gets a branch, so the
/// commits stay reachable once the folder is gone; answers those branches.
pub async fn snapshot(args: &Js, host: &impl Host) -> ToolResult {
    let (record, repo) = (args.prop("record"), args.prop("repo"));
    let mut created = Vec::new();
    for work in work(&record, &repo, false, host).await? {
        if work.uncommitted {
            git(host, &["add", "-A"], &work.path).await?;
            #[rustfmt::skip]
            let commit = [
                "-c", "user.name=CoC", "-c", "user.email=coc@localhost", "-c", "commit.gpgsign=false",
                "commit", "-q", "--no-verify", "-m", SNAPSHOT_MESSAGE,
            ];
            git(host, &commit, &work.path).await?;
        }
        if work.branch.is_none() && (work.uncommitted || work.unpushed > 0.0) {
            let sha = git(host, &["rev-parse", "--short", "HEAD"], &work.path).await?;
            let branch = format!("{}-detached-{sha}", text(&record, "branch"));
            git(host, &["branch", &branch, "HEAD"], &work.path).await?;
            created.push(Js::Str(branch));
        }
    }
    Ok(Js::Arr(created))
}

/// The sandbox's own branch and the others its closed folder left behind.
pub fn branches(record: &Js) -> Vec<String> {
    let mut branches = vec![text(record, "branch")];
    for kept in items(&record.prop("keptBranches")) {
        let kept = kept.js_string();
        if !branches.contains(&kept) {
            branches.push(kept);
        }
    }
    branches
}

/// Distinct commits on the sandbox's branches that no remote branch has. A
/// repo whose pull request merged counts none (a squash merge leaves its
/// commits on no remote branch). Fails when git does.
pub async fn unpushed_count(args: &Js, host: &impl Host) -> ToolResult {
    let record = args.prop("record");
    let parked = is(&record.prop("status"), "parked");
    let mut total = 0.0;
    for repo in items(&record.prop("repos")) {
        let merged = is(&repo.prop("pullRequest").prop("state"), "merged");
        if repo.prop("readOnly").truthy() || merged {
            continue;
        }
        let mut refs = Vec::new();
        let cwd = if parked {
            let clone = clone_of(&record, repo)?;
            let kept = ["for-each-ref", "--format=%(refname)", "refs/heads/"];
            let kept = git(host, &kept, &clone).await?;
            let wanted = branches(&record).into_iter().map(|branch| format!("refs/heads/{branch}"));
            refs.extend(wanted.filter(|name| kept.lines().any(|kept| kept == name)));
            clone
        } else {
            for worktree in own(&record, repo, host).await?.0 {
                refs.push(git(host, &["rev-parse", "--verify", "HEAD"], &worktree.dir).await?);
            }
            text(repo, "path")
        };
        if refs.is_empty() {
            continue;
        }
        let base = repo.prop("baseSha");
        refs.extend(base.truthy().then(|| format!("^{}", base.js_string())));
        let mut count = vec!["rev-list", "--count"];
        count.extend(refs.iter().map(String::as_str));
        count.extend(["--not", "--remotes", "--"]);
        let count = git(host, &count, &cwd).await?;
        if count.is_empty() || !count.bytes().all(|digit| digit.is_ascii_digit()) {
            return Err(ToolError::new("Invalid unpushed commit count"));
        }
        total += number(&count);
    }
    Ok(Js::Num(total))
}

/// Commits on `name` past the repo's base that no remote branch has; 0 when
/// git cannot say.
pub async fn unpushed_on(repo: &Js, cwd: &str, name: &str, host: &impl Host) -> f64 {
    let base = repo.prop("baseSha");
    if !base.truthy() {
        return 0.0;
    }
    let range = format!("{}..{name}", base.js_string());
    let count = git(host, &["rev-list", "--count", &range, "--not", "--remotes"], cwd).await;
    count.map_or(0.0, |count| number(&count))
}

/// Commit for `baseRef` (a remote branch, tag or commit), or the remote's
/// default branch, in the shared `clone`.
pub async fn resolve_base(args: &Js, host: &impl Host) -> ToolResult {
    let (clone, base) = (text(args, "clone"), some(args.prop("baseRef")));
    let base = base.truthy().then(|| base.js_string());
    let head = match base {
        Some(_) => None,
        None => git(host, &["symbolic-ref", "--short", "HEAD"], &clone).await.ok(),
    };
    for candidate in base_ref_candidates(base.as_deref(), head.as_deref()) {
        if let Some(sha) = commit(&candidate, &clone, host).await {
            return Ok(Js::Str(sha));
        }
    }
    Err(ToolError::new(match base {
        Some(base) => format!("Base ref \"{base}\" does not resolve to a commit"),
        None => "The repository has no commits".to_owned(),
    }))
}

/// Refuse a checkout left in the folder of a sandbox being restored unless it
/// is the shared `clone`'s and on `ref` (a branch, or a commit when read-only).
pub async fn check_existing(args: &Js, host: &impl Host) -> ToolResult {
    let path = text(args, "path");
    let common = git(host, &["rev-parse", "--git-common-dir"], &path).await?;
    let head = if args.prop("readOnly").truthy() {
        git(host, &["rev-parse", "HEAD"], &path).await?
    } else {
        git(host, &["symbolic-ref", "--short", "HEAD"], &path).await?
    };
    let same = common_dir_is_clone(&path, &common, &text(args, "clone")).map_err(ToolError::new)?;
    if !same || head != text(args, "ref") {
        return Err(ToolError::new(
            "An existing checkout does not match the sandbox repository and branch",
        ));
    }
    Ok(Js::Undef)
}

async fn is_dirty(path: &str, host: &impl Host) -> Result<bool, ToolError> {
    Ok(!git(host, &["status", "--porcelain"], path).await?.is_empty())
}

/// Whether the worktree has commits on top of its base.
async fn has_commits(repo: &Js, host: &impl Host) -> Result<bool, ToolError> {
    let base = repo.prop("baseSha");
    if !base.truthy() {
        return Ok(false);
    }
    let range = format!("{}..HEAD", base.js_string());
    Ok(number(&git(host, &["rev-list", "--count", &range], &text(repo, "path")).await?) > 0.0)
}

/// Why the repo's work cannot be handed on now, if anything.
async fn not_ready(repo: &Js, host: &impl Host) -> Result<Option<&'static str>, ToolError> {
    Ok(if is_dirty(&text(repo, "path"), host).await? {
        Some("uncommitted")
    } else if !has_commits(repo, host).await? {
        Some("no-changes")
    } else {
        None
    })
}

/// Open the repo's pull request with `text()` through `createPr(input)`; `now()`
/// is the time as ISO text.
/// Answers `{ result, pullRequest? }`; never fails.
pub async fn open_pull_request(args: &Js, host: &impl Host) -> ToolResult {
    let (repo, draft) = (args.prop("repo"), args.prop("draft").truthy());
    let outcome =
        |outcome: &str| Js::obj(vec![("name", repo.prop("name")), ("outcome", Js::str(outcome))]);
    let open = async {
        if let Some(reason) = not_ready(&repo, host).await? {
            return Ok(Js::obj(vec![("result", outcome(reason))]));
        }
        let written = host.call("text", vec![]).await?;
        let input = given(vec![
            ("repoRoot", repo.prop("path")),
            ("title", written.prop("title")),
            ("body", some(written.prop("body"))),
            ("base", some(repo.prop("baseRef"))),
            ("draft", Js::Bool(draft)),
        ]);
        let opened = host.call("createPr", vec![input]).await?;
        let mut result =
            outcome(if opened.prop("existing").truthy() { "existing" } else { "created" });
        result.set("url", opened.prop("url"));
        let pull_request = Js::obj(vec![
            ("url", opened.prop("url")),
            ("id", opened.prop("id")),
            ("state", Js::str(if draft { "draft" } else { "open" })),
            ("stateAt", host.call("now", vec![]).await?),
        ]);
        Ok::<_, ToolError>(Js::obj(vec![("result", result), ("pullRequest", pull_request)]))
    };
    Ok(open.await.unwrap_or_else(|err| {
        let mut result = outcome("failed");
        result.set("error", Js::Str(utf16_prefix(&err.message, ERROR_MAX)));
        Js::obj(vec![("result", result)])
    }))
}

/// Squash or merge the sandbox branch of a repo into the project's own
/// `folder` for it. A dirty folder or sandbox is left alone; a conflict is
/// undone, so the folder ends exactly as it was. Never fails.
pub async fn apply(args: &Js, host: &impl Host) -> ToolResult {
    let (record, repo, folder) = (args.prop("record"), args.prop("repo"), args.prop("folder"));
    let result = |outcome: &str, more: Vec<(&str, Js)>| {
        let mut entries = vec![
            ("name", repo.prop("name")),
            ("outcome", Js::str(outcome)),
            ("folder", folder.prop("name")),
        ];
        entries.extend(more);
        given(entries)
    };
    let failed = |err: ToolError| {
        result("failed", vec![("error", Js::Str(utf16_prefix(&err.message, ERROR_MAX)))])
    };
    let target = text(&folder, "path");
    let apply = async {
        if let Some(reason) = not_ready(&repo, host).await? {
            return Ok(result(reason, vec![]));
        }
        if !folder.truthy() {
            return Ok(result("no-folder", vec![]));
        }
        if is_dirty(&target, host).await? {
            return Ok(result("folder-dirty", vec![]));
        }
        let (branch, title) = (text(&record, "branch"), text(&record, "title"));
        git(host, &["fetch", "--no-tags", &text(&repo, "path"), &branch], &target).await?;
        let message = format!("Merge {branch}: {title}");
        let head = git(host, &["rev-parse", "HEAD"], &target).await?;
        let merge = async {
            if is(&args.prop("mode"), "merge") {
                git(host, &["merge", "--no-ff", "-m", &message, "FETCH_HEAD"], &target).await
            } else {
                git(host, &["merge", "--squash", "FETCH_HEAD"], &target).await?;
                if git(host, &["diff", "--cached", "--name-only"], &target).await?.is_empty() {
                    return Ok(String::new());
                }
                git(host, &["commit", "-m", &title], &target).await
            }
        };
        if let Err(err) = merge.await {
            let conflicts = ["diff", "--name-only", "--diff-filter=U"];
            let conflicts = git(host, &conflicts, &target).await.unwrap_or_default();
            // Undo whatever the merge left (index, working tree, MERGE_HEAD); the folder was clean.
            let _ = git(host, &["reset", "--merge"], &target).await;
            return Ok(if conflicts.is_empty() { failed(err) } else { result("conflict", vec![]) });
        }
        let commit = git(host, &["rev-parse", "HEAD"], &target).await?;
        if commit == head {
            // The folder had all of it already.
            return Ok(result("no-changes", vec![]));
        }
        Ok::<_, ToolError>(result("applied", vec![("commit", Js::Str(commit))]))
    };
    Ok(apply.await.unwrap_or_else(failed))
}

/// A close-check row's name: the repo, with the branch (or folder) of a
/// worktree other than the main checkout.
fn label(repo: &Js, extra: Option<&str>) -> Js {
    let name = text(repo, "name");
    Js::Str(extra.map_or(name.clone(), |extra| format!("{name} ({extra})")))
}

fn unsaved(name: Js, uncommitted: bool, unpushed: f64, unreadable: bool) -> Js {
    given(vec![
        ("name", name),
        ("uncommitted", Js::Bool(uncommitted)),
        ("unpushedCommits", Js::Num(unpushed)),
        ("unreadable", if unreadable { Js::Bool(true) } else { Js::Undef }),
    ])
}

/// The work closing a sandbox would leave only here. A closed sandbox answers
/// the commits only its kept branches have, which removing it would lose.
pub async fn at_risk(record: &Js, host: &impl Host) -> Result<Vec<Js>, ToolError> {
    let parked = is(&record.prop("status"), "parked");
    let own = text(record, "branch");
    let mut rows = Vec::new();
    for repo in items(&record.prop("repos")) {
        if repo.prop("readOnly").truthy() {
            continue;
        }
        if parked {
            let clone = clone_of(record, repo)?;
            for branch in branches(record) {
                let count = unpushed_on(repo, &clone, &branch, host).await;
                if count > 0.0 {
                    let extra = Some(branch.as_str()).filter(|branch| *branch != own);
                    rows.push(unsaved(label(repo, extra), false, count, false));
                }
            }
        } else if exists(repo) {
            let Ok(works) = work(record, repo, false, host).await else {
                // Git cannot tell: say so, or the user deletes work unwarned.
                rows.push(unsaved(label(repo, None), true, 0.0, true));
                continue;
            };
            for work in works {
                if work.uncommitted || work.unpushed > 0.0 {
                    let folder = Path::new(&work.path).file_name().unwrap_or_default();
                    let folder = folder.to_string_lossy();
                    let extra = work.branch.as_deref().unwrap_or(&folder);
                    let name = label(repo, (!work.main).then_some(extra));
                    rows.push(unsaved(name, work.uncommitted, work.unpushed, work.unreadable));
                }
            }
        }
    }
    Ok(rows)
}

/// Whether a repo's checkout still holds work that is neither pushed and
/// merged nor covered by a settled pull request. Unreadable counts as work.
pub async fn still_working(record: &Js, repo: &Js, host: &impl Host) -> bool {
    exists(repo)
        && work(record, repo, true, host)
            .await
            .map_or(true, |works| works.iter().any(Work::holds_work))
}
