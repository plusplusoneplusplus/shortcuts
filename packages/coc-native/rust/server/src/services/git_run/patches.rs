//! Commits carried to another clone of their repository:
//! `Diff{format_patch}` writes them as one mailbox and `Run{apply_patch}`
//! applies it, as coc's `server/git/git-patch-transfer-service.ts` does. The
//! rules are `git_rules`'.

use coc_api::v1::{ApplyPatchOp, DiffResponse, PatchCommit, PatchSource, Shas};
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::preferences::Val;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::git_rules;
use coc_native_core::server_git::patch_metadata::build_patch_transfer_metadata;
use coc_native_core::shared_git::{resolve_repo_identity, RepoIdentity};

use super::*;
use crate::rpc::registered_repo;
use crate::services::git_service::time;
use crate::services::node_query_failed;

const STASH_MESSAGE: &str = "CoC patch-transfer cherry-pick";

/// A repo's name and what tells whether two are clones of one repository.
struct Known {
    name: String,
    identity: RepoIdentity,
}

/// Of a registered repo, or of a sandbox's checkout, `<sandbox>/<name>`.
async fn known(node: &Upstream, id: &str, root: &str) -> Result<Known, Answer> {
    let found = registered_repo(node.addr, id, true).await;
    let found = found.map_err(|error| node_query_failed("asking Node for the repo", error))?;
    let (name, saved) = found.map_or_else(
        || (id.rsplit('/').next().unwrap_or_default().to_owned(), String::new()),
        |repo| (repo.name, repo.remote_url),
    );
    let root = root.to_owned();
    let read = tokio::task::spawn_blocking(move || {
        let origin = match js_trim(&saved).is_empty() {
            true => RepoGit::open(&*root, None).detect_remote_url(),
            false => Some(saved),
        };
        let identity = resolve_repo_identity(origin.as_deref(), Some(&name), Some(&root));
        Known { name, identity }
    });
    read.await.map_err(|_| failed())
}

/// A rule's answer; its refusal is the request's.
fn rule(op: Vec<(&str, Js)>) -> Result<Js, Answer> {
    let answer = git_rules::run(&Js::obj(op)).map_err(|error| failed_to("a Git rule", error))?;
    match answer.prop("error") {
        Js::Undef => Ok(answer),
        error => Err(invalid(&error.prop("message").js_string())),
    }
}

fn js(value: &Json) -> Js {
    Js::parse(&value.stringify()).unwrap_or_default()
}

/// Commits as one format-patch mailbox, with what identifies their repo.
pub async fn export(node: &Upstream, repos: &Repos, id: String, shas: Shas) -> Result<DiffResponse, Answer> {
    let root = repos.root(&id).await?;
    if shas.shas.is_empty() {
        return Err(invalid("format_patch.shas is required"));
    }
    let given = Js::Arr(shas.shas.iter().map(Js::str).collect());
    let op = vec![("op", Js::str("hashList")), ("value", given), ("field", Js::str("hashes"))];
    rule(op)?;
    let known = known(node, &id, &root).await?;
    let safe_directory = safe_directory::entry_for(&root).await;
    let read = tokio::task::spawn_blocking(move || {
        let repo = RepoGit::open(root, safe_directory.clone());
        let service = branch_service(&repo, safe_directory, Vec::new());
        let input = input(vec![("hashes", list(&shas.shas))]);
        branch_service::call_json(&service, "exportCommitPatches", &input.stringify())
    });
    let result = unwrap(&read.await.map_err(|_| failed())?.map_err(|_| failed())?)?;
    if !succeeded(&result) {
        return Err(ConnectError::new(Code::NotFound, "Commit not found").into());
    }
    let commits = result.get("commits").and_then(Json::as_array).unwrap_or_default();
    let commit = |commit: &Json| PatchCommit {
        sha: string(commit, "commitHash"),
        subject: string(commit, "subject"),
        author: string(commit, "authorName"),
        author_email: string(commit, "authorEmail"),
        authored_at: time(text(commit, "authorDate")),
    };
    Ok(DiffResponse {
        diff: string(&result, "patch"),
        patch_source: Some(PatchSource {
            repo_id: id,
            repo_name: known.name,
            commits: commits.iter().map(commit).collect(),
            normalized_remote_url: known.identity.normalized_origin.unwrap_or_default(),
            repo_slug: known.identity.repo_name,
            ..Default::default()
        }),
        ..Default::default()
    })
}

/// A patch request as coc's rules read it. Left out: what the source doesn't say.
fn body(op: &ApplyPatchOp) -> Js {
    let given = |text: &str| Js::opt_str(Some(text).filter(|text| !text.is_empty()));
    let patch = Js::obj(vec![("format", Js::str("format-patch")), ("body", Js::str(&op.patch))]);
    let mut body = vec![("patch", patch)];
    let Some(source) = &op.source else { return Js::obj(body) };
    let named = |id: &str, key, name: &str| Js::obj(vec![("id", Js::str(id)), (key, given(name))]);
    if !source.server_id.is_empty() {
        body.push(("sourceServer", named(&source.server_id, "label", &source.server_label)));
    }
    if !source.repo_id.is_empty() {
        body.push(("sourceWorkspace", named(&source.repo_id, "name", &source.repo_name)));
    }
    let commits: Vec<Js> = source.commits.iter().map(|commit| {
        let date = commit.authored_at.map(|at| iso_from_millis(at.seconds * 1000));
        let author = Js::obj(vec![
            ("name", given(&commit.author)),
            ("email", given(&commit.author_email)),
            ("date", Js::opt_str(date.as_deref())),
        ]);
        let subject = given(&commit.subject);
        Js::obj(vec![("hash", Js::str(&commit.sha)), ("subject", subject), ("author", author)])
    }).collect();
    if let Some(first) = commits.first() {
        body.push(("sourceCommit", first.clone()));
        body.push(("sourceCommits", Js::Arr(commits)));
    }
    let url = Some(&source.normalized_remote_url).filter(|url| !url.is_empty());
    body.push(("normalizedSourceRemoteUrl", url.map_or(Js::Null, Js::str)));
    body.push(("sourceRepoName", given(&source.repo_slug)));
    Js::obj(body)
}

/// What a rule or Git answered in place of applying the patch.
fn not_applied(answer: &Js) -> RunResponse {
    let payload = answer.prop("payload");
    let words = |key: &str| match payload.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    };
    let message = Some(words("error")).filter(|error| !error.is_empty());
    let count = payload.prop("appliedCount");
    let is = |key: &str| payload.prop(key) == Js::Bool(true);
    let files = match payload.prop("conflictFiles") {
        Js::Arr(files) => files.iter().map(Js::js_string).collect(),
        _ => Vec::new(),
    };
    RunResponse {
        message: message.unwrap_or_else(|| "Patch apply failed".into()),
        dirty: is("dirty"),
        conflicts: is("conflicts"),
        stashed: is("stashed"),
        applied_count: if let Js::Num(count) = count { count as i32 } else { 0 },
        code: words("code"),
        conflict_paths: files,
        ..Default::default()
    }
}

impl Repo {
    /// Apply a mailbox to the branch that is checked out, and record it as a
    /// finished job. Nothing is touched when the patch is not from a clone of
    /// this repository, or while another Git operation waits for the user.
    pub(super) async fn apply_patch(&self, op: ApplyPatchOp) -> Result<RunResponse, Answer> {
        let body = body(&op);
        // First without this repo's identity: a bad request is told as such.
        let refusal = |target: Js, name: Js| {
            let (op, body) = (Js::str("patchRefusal"), body.clone());
            rule(vec![("op", op), ("body", body), ("target", target), ("name", name)])
        };
        let mut answer = refusal(Js::Undef, Js::Undef)?;
        let known = known(&self.node, &self.id, &self.root).await?;
        if answer.is_nullish() {
            let target = Js::obj(vec![
                ("normalizedOrigin", Js::opt_str(known.identity.normalized_origin.as_deref())),
                ("repoName", Js::str(&known.identity.repo_name)),
            ]);
            answer = refusal(target, Js::str(&known.name))?;
        }
        if !answer.is_nullish() {
            return Ok(not_applied(&answer));
        }
        let state = js(&self.branch("getRepoState", input(vec![])).await?);
        let busy = rule(vec![("op", Js::str("patchRepoState")), ("repoState", state)])?;
        if !busy.is_nullish() {
            return Ok(not_applied(&busy));
        }
        let status = self.branch("getRepositoryStatus", input(vec![])).await?;
        let dirty = vec![("hasUncommittedChanges", Json::Bool(flag(&status, "dirty")))];
        let branch = self.branch("getBranchStatus", input(dirty)).await?;
        let no_branch = rule(vec![("op", Js::str("patchBranch")), ("branch", js(&branch))])?;
        if !no_branch.is_nullish() {
            return Ok(not_applied(&no_branch));
        }

        let started = iso_from_millis(now_ms());
        let options = vec![("stashAndContinue", Json::Bool(op.stash)), ("stashMessage", s(STASH_MESSAGE))];
        let commits = op.source.map_or(0, |source| source.commits.len());
        let fields = vec![("patchBody", s(op.patch)), ("options", input(options))];
        let result = self.branch("applyCommitPatch", input(fields)).await?;
        if !succeeded(&result) {
            let failure = vec![("op", Js::str("patchFailure")), ("result", js(&result))];
            return Ok(not_applied(&rule(failure)?));
        }
        let (branch, head) = (string(&branch, "name"), string(&result, "headHash"));
        let stashed = flag(&result, "stashed");
        let metadata = build_patch_transfer_metadata(
            &Val::parse(&body.to_json()).unwrap_or(Val::Undef),
            &Val::Str(self.id.clone()),
            Some(&Val::Str(known.name)),
            &Val::Str(branch.clone()),
            Some(&Val::Str(head.clone())),
            &Val::Bool(stashed),
        );
        let metadata = Json::parse(&metadata.stringify()).ok_or_else(failed)?;
        let job = self.record_done("cherry-pick-transfer", started, metadata).await?;
        self.changed("patch-apply").await;
        Ok(RunResponse {
            success: true,
            sha: head,
            target_branch: branch,
            stashed,
            applied_count: match result.get("appliedCount") {
                Some(_) => count(&result, "appliedCount"),
                None => commits as i32,
            },
            job_id: job,
            ..Default::default()
        })
    }
}
