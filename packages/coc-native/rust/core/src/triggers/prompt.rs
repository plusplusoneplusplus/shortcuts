//! Texts the `ci-failure` monitor adds around its repair prompts: the
//! conflict give-up notice and heads-up for the owner thread, the CI
//! infrastructure section of a CI-fix prompt and the PR chip's rerun note.
//! The CI-fix and conflict-repair prompts themselves are
//! [`crate::shared_helpers`]' `buildCiFixPrompt`/`buildConflictRepairPrompt`.

use std::sync::LazyLock;

use regex::bytes::Regex;

use super::js_text::{captures, js_regex, slice_units, trim};

/// A failed CI job classified as a CI infrastructure failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CiInfraFailedJob {
    pub name: String,
    pub reason: String,
}

/// Why a CI-fix turn names infrastructure failures.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CiInfraPromptMode {
    /// Some failures are real: fix those, leave the infra ones to the next CI run.
    Mixed,
    /// Every failure is infra, but CoC could not re-run the jobs itself.
    RerunUnavailable,
    /// Every failure is infra and CoC already re-ran them once.
    AlreadyRerun,
}

impl CiInfraPromptMode {
    pub fn parse(mode: &str) -> Option<Self> {
        match mode {
            "mixed" => Some(Self::Mixed),
            "rerun-unavailable" => Some(Self::RerunUnavailable),
            "already-rerun" => Some(Self::AlreadyRerun),
            _ => None,
        }
    }
}

static HUMAN_ACTION_SUFFIX: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r";\s*human action required\s*$", true));

/// Strip the trailing "; human action required" from a repair status.
fn plain_reason(reason: &str) -> &str {
    let stripped = match captures(&HUMAN_ACTION_SUFFIX, reason) {
        Some(groups) => {
            let suffix = groups[0].unwrap_or_default();
            // The match is anchored at the end, so it is the text's tail.
            &reason[..reason.len() - suffix.len()]
        }
        None => reason,
    };
    trim(stripped)
}

fn quoted_or(value: Option<&str>, fallback: &str) -> String {
    match value.filter(|value| !value.is_empty()) {
        Some(value) => format!("`{value}`"),
        None => fallback.to_owned(),
    }
}

/// The display-only note posted in the owner thread when automatic conflict
/// repair stops for a PR/head/base: what happened and what to do next.
pub fn build_conflict_gave_up_notice(
    pr_number: &str,
    reason: &str,
    head_ref: Option<&str>,
    base_ref: Option<&str>,
) -> String {
    let base = quoted_or(base_ref, "the target branch");
    let head = quoted_or(head_ref, "the PR branch");
    [
        format!(
            "Auto-fix couldn't resolve the merge conflict on PR #{pr_number}: {}.",
            plain_reason(reason)
        ),
        format!(
            "Merge {base} into {head}, resolve the conflict and push, or ask this thread to do it."
        ),
        "Auto-fix tries again on its own once the PR has a new commit.".into(),
    ]
    .join(" ")
}

/// Steered into the owner thread's running turn when its PR becomes (or
/// stays) conflicted after a push or after the target branch moved.
pub fn build_conflict_heads_up(
    pr_number: &str,
    head_ref: Option<&str>,
    base_ref: Option<&str>,
    head_sha: Option<&str>,
    base_sha: Option<&str>,
) -> String {
    let base = quoted_or(base_ref, "the target branch");
    let head = quoted_or(head_ref, "the PR branch");
    let at = match (head_sha.filter(|s| !s.is_empty()), base_sha.filter(|s| !s.is_empty())) {
        (Some(head_sha), Some(base_sha)) => {
            format!(" (head {}, {base} at {})", slice_units(head_sha, 7), slice_units(base_sha, 7))
        }
        _ => String::new(),
    };
    [
        format!("PR #{pr_number} now has a merge conflict with {base}{at}."),
        format!("Before you finish this turn, merge the latest {base} into {head}, resolve the conflict and push."),
        "A queued conflict-fix request is dropped on its own once the PR has a new commit.".into(),
    ]
    .join(" ")
}

fn infra_job_lines(jobs: &[CiInfraFailedJob]) -> Vec<String> {
    jobs.iter().map(|job| format!("- {} ({})", job.name, job.reason)).collect()
}

/// The section a CI-fix prompt gets when some failed jobs are CI
/// infrastructure failures.
pub fn build_ci_infra_section(
    pr_number: &str,
    mode: CiInfraPromptMode,
    jobs: &[CiInfraFailedJob],
) -> String {
    let mut lines: Vec<String> = Vec::new();
    match mode {
        CiInfraPromptMode::Mixed => {
            lines.push("CoC classified these failed jobs as CI infrastructure failures (they never got to test this PR's code):".into());
            lines.extend(infra_job_lines(jobs));
            lines.push("Do not change code for them and do not re-run them: your push starts a new CI run. Fix the other failing checks.".into());
        }
        CiInfraPromptMode::AlreadyRerun => {
            lines.push("Every failing check is a CI infrastructure failure, and CoC already re-ran the failed jobs once automatically; they failed on CI infrastructure again:".into());
            lines.extend(infra_job_lines(jobs));
            lines.push("Do not re-run them again and do not change code for them. This overrides the instructions below.".into());
            lines.push(format!(
                "Post ONE comment on PR #{pr_number} that names the blocker (job, reason, run link), then end the turn."
            ));
        }
        CiInfraPromptMode::RerunUnavailable => {
            lines.push("Every failing check is a CI infrastructure failure (it never got to test this PR's code), and CoC could not re-run it automatically:".into());
            lines.extend(infra_job_lines(jobs));
            lines.push("Do not change code for them. This overrides the instructions below: re-run only the failed jobs, once (`gh run rerun <run-id> --failed`, and only for a run of the PR's newest commit), then end the turn.".into());
        }
    }
    lines.join("\n")
}

/// Insert `section` after the first paragraph of a CI-fix prompt (its summary line).
pub fn with_ci_infra_section(prompt: &str, section: &str) -> String {
    match prompt.find("\n\n") {
        None => format!("{prompt}\n\n{section}"),
        Some(index) => format!("{}\n\n{section}{}", &prompt[..index], &prompt[index..]),
    }
}

/// The PR chip note after CoC re-ran infra-failed jobs itself.
pub fn build_infra_rerun_note(jobs: &[CiInfraFailedJob]) -> String {
    let mut reasons: Vec<&str> = Vec::new();
    for job in jobs {
        if !reasons.contains(&job.reason.as_str()) {
            reasons.push(&job.reason);
        }
    }
    format!(
        "Re-ran {} job{} that failed on CI infrastructure ({})",
        jobs.len(),
        if jobs.len() == 1 { "" } else { "s" },
        reasons.join(", ")
    )
}
