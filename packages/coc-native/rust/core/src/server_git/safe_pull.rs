//! One `pull --rebase` that nobody watches (auto-pull, a project's "Pull
//! all"), so it is stricter than the Pull button: it leaves alone a tree with
//! staged or unstaged changes (untracked files never block a pull) or with a
//! rebase, merge or cherry-pick in progress. It repairs clean stale submodules
//! before skipping and aborts a rebase the pull left stopped on a conflict.

use crate::forge_git::branch_service::BranchService;
use crate::forge_git::services::GitServices;
use crate::ralph::json::Js;
use crate::transcripts::json::Json;

const DIRTY: &str = "Skipped: uncommitted changes in the working tree.";
const PRECHECK_ERROR: &str = "Skipped: could not check the working tree.";
const IN_PROGRESS: &str = "Skipped: a rebase, merge, or cherry-pick is in progress.";
const ROLLED_BACK: &str =
    "The pull conflicted with local commits and was rolled back. Pull manually to resolve.";
const STUCK: &str =
    "The pull conflicted and the rollback failed; the repository is still mid-rebase.";
const GENERIC_FAILURE: &str = "The pull could not complete cleanly.";

/// What a git command that changes the repository answered.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Outcome {
    pub success: bool,
    pub error: Option<String>,
    pub output: Option<String>,
}

/// The repository a safe pull works on. An `Err` is a command that could not
/// run.
pub trait Repository {
    /// The stage of every working-tree change.
    fn change_stages(&self) -> Result<Vec<String>, String>;
    fn repair_dirty(&self) -> Result<(), String> {
        Err(DIRTY.to_owned())
    }
    /// The stopped operation, or `none`.
    fn operation(&self) -> Result<String, String>;
    fn abort_rebase(&self) -> Result<Outcome, String>;
    fn pull(&self) -> Result<Outcome, String>;
    fn head(&self) -> Result<String, String>;
}

/// How a pull ended, or why it was skipped.
#[derive(Clone, Debug, PartialEq)]
pub struct PullResult {
    pub outcome: &'static str,
    pub message: Option<String>,
    /// Whether the pull moved HEAD, when that could be read.
    pub updated: Option<bool>,
}

fn result(outcome: &'static str, message: impl Into<String>) -> PullResult {
    PullResult { outcome, message: Some(message.into()), updated: None }
}

impl PullResult {
    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("outcome", Js::str(self.outcome)),
            ("message", self.message.clone().map_or(Js::Undef, Js::Str)),
            ("updated", self.updated.map_or(Js::Undef, Js::Bool)),
        ])
    }
}

impl Outcome {
    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("success", Js::Bool(self.success)),
            ("error", self.error.clone().map_or(Js::Undef, Js::Str)),
            ("output", self.output.clone().map_or(Js::Undef, Js::Str)),
        ])
    }
}

/// Why this repository must not be pulled now; `None` when it can be.
pub fn check(repo: &dyn Repository) -> Option<PullResult> {
    let Ok(stages) = repo.change_stages() else {
        return Some(result("skipped-precheck-error", PRECHECK_ERROR));
    };
    if stages.iter().any(|stage| stage == "staged" || stage == "unstaged") {
        if let Err(message) = repo.repair_dirty() {
            return Some(result("skipped-dirty", message));
        }
        match repo.change_stages() {
            Ok(stages) if !stages.iter().any(|stage| stage == "staged" || stage == "unstaged") => {}
            Ok(_) => return Some(result("skipped-dirty", DIRTY)),
            Err(_) => return Some(result("skipped-precheck-error", PRECHECK_ERROR)),
        }
    }
    match repo.operation() {
        Ok(operation) if operation == "none" => None,
        Ok(_) => Some(result("skipped-in-progress", IN_PROGRESS)),
        Err(_) => Some(result("skipped-precheck-error", PRECHECK_ERROR)),
    }
}

/// Pulls, and answers how it ended with what the job record stores.
pub fn pull(repo: &dyn Repository) -> (PullResult, Outcome) {
    let before = repo.head().ok();
    let (ran, outcome) = match repo.pull() {
        Ok(outcome) => (true, outcome),
        Err(error) => (false, Outcome { success: false, error: Some(error), output: None }),
    };
    if outcome.success {
        let updated = before.and_then(|before| Some(repo.head().ok()? != before));
        return (
            PullResult { outcome: "success", message: outcome.output.clone(), updated },
            outcome,
        );
    }
    if let Some(message) = roll_back(repo) {
        // A pull that could not run keeps its own error in the job record.
        let error = if ran { Some(message.to_owned()) } else { outcome.error };
        return (
            result("failed-conflict", message),
            Outcome { success: false, error, output: None },
        );
    }
    let message = outcome.error.clone().filter(|error| !error.is_empty());
    (result("failed", message.unwrap_or_else(|| GENERIC_FAILURE.to_owned())), outcome)
}

/// Aborts the rebase a failed pull stopped in and says how that went; `None`
/// when there is none.
fn roll_back(repo: &dyn Repository) -> Option<&'static str> {
    if repo.operation().ok()? != "rebase" {
        return None;
    }
    let aborted = repo.abort_rebase().is_ok_and(|outcome| outcome.success);
    Some(if aborted { ROLLED_BACK } else { STUCK })
}

/// A checkout on this machine or in a WSL distro.
pub struct Checkout<'a> {
    pub branches: &'a BranchService<'a>,
    pub services: &'a GitServices<'a>,
    /// Why credentials for the pull could not be had, if they could not.
    pub credentials_error: Option<String>,
    pub read_head: &'a dyn Fn() -> Result<String, String>,
}

fn outcome(answer: &Json) -> Outcome {
    Outcome {
        success: matches!(answer.get("success"), Some(Json::Bool(true))),
        error: answer.get("error").and_then(Json::as_str).map(str::to_owned),
        output: answer.get("output").and_then(Json::as_str).map(str::to_owned),
    }
}

impl Repository for Checkout<'_> {
    fn change_stages(&self) -> Result<Vec<String>, String> {
        let changes = self.services.call("wt.getAllChanges", &Json::Null)?;
        let changes = changes.as_array().unwrap_or_default();
        Ok(changes
            .iter()
            .filter_map(|change| change.get("stage")?.as_str().map(str::to_owned))
            .collect())
    }

    fn repair_dirty(&self) -> Result<(), String> {
        self.branches.repair_stale_submodules(self.credentials_error.is_none())
    }

    fn operation(&self) -> Result<String, String> {
        let state = self.branches.call("getRepoState", &Json::Null)?;
        Ok(state.get("operation").and_then(Json::as_str).unwrap_or_default().to_owned())
    }

    fn abort_rebase(&self) -> Result<Outcome, String> {
        self.branches.call("rebaseAbort", &Json::Null).map(|answer| outcome(&answer))
    }

    fn pull(&self) -> Result<Outcome, String> {
        if let Some(error) = &self.credentials_error {
            return Ok(Outcome { success: false, error: Some(error.clone()), output: None });
        }
        let input = Json::Obj(vec![("rebase".to_owned(), Json::Bool(true))]);
        self.branches.call("pullCurrentBranch", &input).map(|answer| outcome(&answer))
    }

    fn head(&self) -> Result<String, String> {
        (self.read_head)()
    }
}
