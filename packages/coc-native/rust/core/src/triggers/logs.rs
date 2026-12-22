//! The pure half of the CI failure-log fetcher: which GitHub Actions runs the
//! failing checks name, and how each failed job's log is cut down to a
//! bounded excerpt that shares one line budget with the other jobs, so one
//! long log can never push the other failures out of the fix prompt.

use std::sync::LazyLock;

use regex::bytes::Regex;

use super::infra::{classify_ci_infra_failure, CiJobFailureEvidence, CiJobStep};
use super::js_text::{captures, js_max, js_min, js_regex, number_text, trim_end};

/// Total lines kept across all failed jobs.
pub const DEFAULT_MAX_LOG_LINES: f64 = 300.0;
/// Most lines kept for one failed job.
pub const DEFAULT_MAX_JOB_LOG_LINES: f64 = 80.0;
/// Fewest lines a job gets when many jobs share the total budget.
const MIN_JOB_LOG_LINES: f64 = 15.0;

/// A GitHub Actions workflow run named by a check `detailsUrl`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GithubActionsRun {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub run_id: String,
}

static RUN_URL: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(r"^https?://([^/\s]+)/([^/\s]+)/([^/\s]+)/actions/runs/(\d+)", false)
});
/// GitHub Actions prefixes each log line with an ISO timestamp.
static LOG_TIMESTAMP: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ", false));

/// Parse `https://<host>/<owner>/<repo>/actions/runs/<run-id>[/job/<job-id>]`.
/// `None` for the legacy `/runs/<check-run-id>` form and any other URL.
pub fn parse_github_actions_run(details_url: Option<&str>) -> Option<GithubActionsRun> {
    let groups = captures(&RUN_URL, details_url?)?;
    let group = |index: usize| groups[index].unwrap_or_default().to_owned();
    Some(GithubActionsRun {
        host: group(1).to_lowercase(),
        owner: group(2),
        repo: group(3),
        run_id: group(4),
    })
}

/// The de-duplicated, order-preserving workflow runs the failing checks'
/// `detailsUrl`s name.
pub fn collect_failing_runs<'a>(
    details_urls: impl IntoIterator<Item = Option<&'a str>>,
) -> Vec<GithubActionsRun> {
    let mut seen = std::collections::HashSet::new();
    let mut runs = Vec::new();
    for url in details_urls {
        if let Some(run) = parse_github_actions_run(url) {
            let key =
                format!("{}/{}/{}/{}", run.host, run.owner, run.repo, run.run_id).to_lowercase();
            if seen.insert(key) {
                runs.push(run);
            }
        }
    }
    runs
}

/// Keep only the last `max_lines` lines of `text` (trailing whitespace
/// trimmed first). When cut, a one-line marker says how many were dropped.
pub fn truncate_to_last_lines(text: &str, max_lines: f64) -> String {
    let trimmed = trim_end(text);
    if trimmed.is_empty() {
        return String::new();
    }
    let limit = js_max(1.0, max_lines.floor());
    let lines: Vec<&str> = trimmed.split('\n').collect();
    let count = lines.len() as f64;
    if count <= limit {
        return trimmed.to_owned();
    }
    // `slice(length - limit)`: NaN slices from 0.
    let start = if limit.is_nan() { 0 } else { (count - limit) as usize };
    let marker = format!(
        "… [truncated: showing last {} of {} lines; {} omitted] …",
        number_text(limit),
        lines.len(),
        number_text(count - limit)
    );
    std::iter::once(marker.as_str())
        .chain(lines[start..].iter().copied())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The part of one job log that explains the failure: timestamps stripped,
/// cut after the last `##[error]` line (what follows is post-job cleanup),
/// then the last `max_lines` lines of that.
pub fn job_failure_excerpt(log: &str, max_lines: f64) -> String {
    let normalized = log.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized
        .split('\n')
        .map(|line| match captures(&LOG_TIMESTAMP, line) {
            Some(groups) => &line[groups[0].unwrap_or_default().len()..],
            None => line,
        })
        .collect();
    let end =
        lines.iter().rposition(|line| line.contains("##[error]")).map_or(lines.len(), |i| i + 1);
    truncate_to_last_lines(&lines[..end].join("\n"), max_lines)
}

/// Lines each of `job_count` jobs may keep within the total budget.
pub fn per_job_line_budget(job_count: f64, max_lines: f64, max_job_lines: f64) -> f64 {
    if job_count <= 0.0 {
        return max_job_lines;
    }
    js_max(MIN_JOB_LOG_LINES, js_min(max_job_lines, (max_lines / job_count).floor()))
}

/// A failed job of a run as the jobs API lists it, with its log (empty when
/// it could not be read) and check-run annotations (read only when the log
/// is empty).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FailedJobInput {
    pub name: String,
    pub run_id: String,
    pub steps: Option<Vec<CiJobStep>>,
    pub log: String,
    pub annotations: Option<Vec<String>>,
}

/// A failed job's classification and the header of its excerpt section.
#[derive(Clone, Debug, PartialEq)]
pub struct ClassifiedJob {
    pub label: String,
    pub infra_reason: Option<&'static str>,
}

/// Classify one failed job from the failing part of its log (or its
/// annotations when there is no log) and label its excerpt section.
pub fn classify_failed_job(job: &FailedJobInput) -> ClassifiedJob {
    let failure_part = if job.log.is_empty() {
        String::new()
    } else {
        job_failure_excerpt(&job.log, DEFAULT_MAX_JOB_LOG_LINES)
    };
    let infra_reason = classify_ci_infra_failure(&CiJobFailureEvidence {
        steps: job.steps.clone(),
        log: Some(failure_part),
        annotations: if job.log.is_empty() { job.annotations.clone() } else { None },
    });
    let label = format!(
        "{} (run {}){}",
        job.name,
        job.run_id,
        infra_reason
            .map(|reason| format!(" [CI infrastructure failure: {reason}]"))
            .unwrap_or_default()
    );
    ClassifiedJob { label, infra_reason }
}

/// One bounded excerpt section per failed job (`label`, `log`), within
/// `max_lines` in total and `max_job_lines` per job. `None` when no job has
/// a log.
pub fn build_failure_excerpt(
    jobs: &[(String, String)],
    max_lines: f64,
    max_job_lines: f64,
) -> Option<String> {
    if !jobs.iter().any(|(_, log)| !log.is_empty()) {
        return None;
    }
    let budget = per_job_line_budget(jobs.len() as f64, max_lines, max_job_lines);
    let mut left = max_lines;
    let sections: Vec<String> = jobs
        .iter()
        .map(|(label, log)| {
            let excerpt = if !log.is_empty() && left > 0.0 {
                job_failure_excerpt(log, js_min(budget, left))
            } else {
                String::new()
            };
            if !excerpt.is_empty() {
                left -= excerpt.split('\n').count() as f64;
            }
            let body = if !excerpt.is_empty() {
                excerpt
            } else if !log.is_empty() {
                "(log omitted: excerpt budget used up; fetch it yourself)".into()
            } else {
                "(log unavailable; fetch it yourself)".into()
            };
            format!("===== {label} =====\n{body}")
        })
        .collect();
    Some(sections.join("\n\n"))
}
