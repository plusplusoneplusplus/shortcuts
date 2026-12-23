//! The git worktrees CoC makes for isolated runs (Ralph launches).
//!
//! One record per worktree in the `git-worktrees` collection of the shared
//! `documents` table, by workspace and run id. The checkout is
//! `<dataDir>/repos/<workspaceId>/git-worktrees/<runId>/`, on its own branch
//! `coc/<slug>-<8 hex>`.
//!
//! Creating one uses only what the repo has committed: nothing is fetched, the
//! source checkout keeps its branch, and its uncommitted changes are left out
//! with a warning. Removing one is never forced, so git refuses a checkout
//! with changes, and the branch always stays.
//!
//! The `gitWorktreeExecution` setting is the caller's to check.

use crate::dreams::{iso_from_millis, now_millis};
use crate::forge_git::pull_request::WORKTREE_TIMEOUT_MS;
use crate::forge_git::repo::{
    submodule_update_args, worktree_add_args, worktree_remove_args, ExecOptions, RepoGit,
};
use crate::forge_git::safe_directory;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::ralph::session_store::read_session_record;
use crate::repo_files::locale_compare;
use crate::sandbox_names::build_worktree_branch;
use crate::sqlite::{Database, Error};
use crate::storage_snapshot::layout::repo_data_path;
use crate::store::documents::Documents;
use crate::store::process_ops::get_process_head_json;
use crate::workspaces::{join, make_dir, OpError, Outcome};

/// The records' collection, and the checkouts' folder in a repo's data.
const WORKTREES: &str = "git-worktrees";
const SUBMODULE_TIMEOUT_MS: u64 = 300_000;
const DIRTY_WARNING: &str =
    "The source checkout has uncommitted changes; they are not included in the worktree.";

/// A refused operation, with the HTTP status it answers.
fn refused(status: u16, message: impl Into<String>) -> OpError {
    OpError { status: Some(status), ..OpError::new("worktree", message) }
}

fn stored(error: Error) -> OpError {
    OpError::new("error", error.to_string())
}

/// The text at `key`, empty without one.
fn string(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

fn parse(json: &str) -> Outcome {
    Js::parse(json).ok_or_else(|| OpError::new("error", "a stored worktree is not valid JSON"))
}

/// The worktrees of one server's data folder.
#[derive(Clone)]
pub struct Worktrees {
    database: Database,
    records: Documents,
    data_dir: String,
}

impl Worktrees {
    pub fn new(database: Database, data_dir: impl Into<String>) -> Result<Self, Error> {
        let records = Documents::new(database.clone(), WORKTREES)?;
        Ok(Self { database, records, data_dir: data_dir.into() })
    }

    /// A workspace's records, newest first.
    pub fn list(&self, workspace_id: &str) -> Result<Vec<Js>, OpError> {
        let rows = self.records.list(workspace_id).map_err(stored)?;
        let mut records: Vec<Js> =
            rows.iter().map(|(_, json)| parse(json)).collect::<Result<_, _>>()?;
        records.sort_by(|a, b| locale_compare(&string(b, "createdAt"), &string(a, "createdAt")));
        Ok(records)
    }

    fn get(&self, workspace_id: &str, id: &str) -> Result<Option<Js>, OpError> {
        let json = self.records.get(workspace_id, id).map_err(stored)?;
        json.map(|json| parse(&json)).transpose()
    }

    fn put(&self, workspace_id: &str, id: &str, record: &Js) -> Result<(), OpError> {
        let json = record.stringify().unwrap_or_default();
        self.records.put(workspace_id, id, &json, now_millis()).map_err(stored)
    }

    /// Makes a worktree of `repo` for the run `input.runId`; `input` also has
    /// `workspaceId` and maybe `baseRef` (`HEAD` when empty), `slug`,
    /// `processId` and `ralphSessionId`. Answers `{worktree, submoduleError?}`:
    /// submodules that can't be filled don't stop the run.
    ///
    /// A folder that is no git repo and a base that names no commit fail before
    /// anything is made.
    pub fn create(&self, repo: &RepoGit, input: &Js) -> Outcome {
        let (workspace_id, id) = (string(input, "workspaceId"), string(input, "runId"));
        let base_ref = Some(js_trim(&string(input, "baseRef")).to_owned());
        let base_ref = base_ref.filter(|base| !base.is_empty());

        let root = repo.repo_root();
        let run = |args: &[&str]| {
            let args: Vec<String> = args.iter().map(|&arg| arg.into()).collect();
            repo.exec(&args, &ExecOptions::exec()).map(|out| js_trim(&out).to_owned())
        };
        if !run(&["rev-parse", "--is-inside-work-tree"]).is_ok_and(|inside| inside == "true") {
            return Err(refused(400, format!("Not a Git repository: {root}")));
        }
        let base = base_ref.as_deref().unwrap_or("HEAD");
        // `^{commit}` peels an annotated tag to its commit.
        let base_sha = run(&["rev-parse", "--verify", "--quiet", &format!("{base}^{{commit}}")])
            .ok()
            .filter(|sha| !sha.is_empty())
            .ok_or_else(|| {
                let message =
                    format!("Base ref \"{base}\" does not resolve to a commit in this repository");
                refused(400, message)
            })?;
        let failed = |error: String| OpError::new("error", error);
        let status = run(&["status", "--porcelain"]).map_err(|e| failed(e.to_string()))?;
        let dirty = !status.is_empty();

        let branch = build_worktree_branch(&string(input, "slug"), &id);
        let folder = repo_data_path(&self.data_dir, &workspace_id, WORKTREES);
        let path = join(&folder, &[&id]);
        make_dir(&folder)?;
        let target = repo.execution_path(&path).map_err(failed)?;
        let timeout = |timeout_ms| ExecOptions { timeout_ms, ..ExecOptions::exec() };
        let args = worktree_add_args(&target, &base_sha, Some(&branch));
        repo.exec(&args, &timeout(WORKTREE_TIMEOUT_MS)).map_err(|e| failed(e.to_string()))?;

        // A new worktree has empty submodule folders, which would break its build.
        let submodules = submodule_update_args(&path).and_then(|args| {
            let safe_directory = safe_directory::resolve_entry(&path, cfg!(windows), None);
            let checkout = RepoGit::open(path.clone(), safe_directory);
            checkout.exec(&args, &timeout(SUBMODULE_TIMEOUT_MS)).err()
        });

        let record = Js::obj(vec![
            ("id", Js::str(&id)),
            ("workspaceId", Js::str(&workspace_id)),
            ("path", Js::str(&path)),
            ("branch", Js::str(&branch)),
            ("baseRef", Js::opt_str(base_ref.as_deref())),
            ("baseSha", Js::str(&base_sha)),
            ("createdAt", Js::str(iso_from_millis(now_millis()))),
            ("sourceDirty", Js::Bool(dirty)),
            ("sourceDirtyWarning", Js::opt_str(dirty.then_some(DIRTY_WARNING))),
            ("processId", input.prop("processId")),
            ("ralphSessionId", input.prop("ralphSessionId")),
            ("status", Js::str("active")),
        ]);
        self.put(&workspace_id, &id, &record)?;
        Ok(Js::obj(vec![
            ("worktree", record),
            ("submoduleError", Js::opt_str(submodules.map(|e| e.to_string()).as_deref())),
        ]))
    }

    /// Removes a worktree's checkout with the workspace's `repo` (`None` when
    /// its folder is unknown) and marks the record cleaned. Answers
    /// `{worktree, alreadyCleaned}`. Refused while its chat or Ralph session
    /// runs; git's own refusal is a conflict that leaves the record as it was.
    pub fn remove(&self, workspace_id: &str, id: &str, repo: Option<&RepoGit>) -> Outcome {
        if id.is_empty() {
            return Err(refused(400, "Missing worktree ID"));
        }
        let missing = || refused(404, format!("Worktree \"{id}\" not found"));
        let record = self.get(workspace_id, id)?.ok_or_else(missing)?;
        let answer = |record: Js, already: bool| {
            Js::obj(vec![("worktree", record), ("alreadyCleaned", Js::Bool(already))])
        };
        if string(&record, "status") == "cleaned" {
            return Ok(answer(record, true));
        }
        if self.is_running(workspace_id, &record) {
            let message =
                "Cannot clean up a worktree while its linked task or session is still running";
            return Err(refused(409, message));
        }
        let repo = repo
            .ok_or_else(|| refused(400, "Workspace root is not available for worktree cleanup"))?;
        let target =
            repo.execution_path(&string(&record, "path")).map_err(|error| refused(409, error))?;
        let options = ExecOptions { timeout_ms: WORKTREE_TIMEOUT_MS, ..ExecOptions::exec() };
        repo.exec(&worktree_remove_args(&target, false), &options)
            .map_err(|error| refused(409, error.to_string()))?;

        let mut cleaned = self.get(workspace_id, id)?.unwrap_or(record);
        cleaned.set("status", Js::str("cleaned"));
        cleaned.set("cleanedAt", Js::str(iso_from_millis(now_millis())));
        self.put(workspace_id, id, &cleaned)?;
        Ok(answer(cleaned, false))
    }

    /// Whether the record's chat or Ralph session still runs. One that can't be
    /// read counts as stopped, so a broken link never keeps a worktree forever.
    fn is_running(&self, workspace_id: &str, record: &Js) -> bool {
        let chat = string(record, "processId");
        if !chat.is_empty() {
            let process = get_process_head_json(&self.database, &chat, true).ok().flatten();
            let process = process.and_then(|json| Js::parse(&json)).unwrap_or(Js::Undef);
            if matches!(string(&process, "status").as_str(), "queued" | "running" | "cancelling") {
                return true;
            }
        }
        let session = string(record, "ralphSessionId");
        if session.is_empty() {
            return false;
        }
        match read_session_record(&self.data_dir, workspace_id, &session) {
            Ok(session @ Js::Obj(_)) => {
                let ended = string(&session, "phase") == "complete"
                    || session.prop("terminalReason").truthy();
                let Js::Arr(iterations) = session.prop("iterations") else { return !ended };
                !ended || iterations.iter().any(|it| string(it, "status") == "running")
            }
            _ => false,
        }
    }
}
