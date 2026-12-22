//! Classifies a failed CI job as a CI *infrastructure* failure (the job never
//! got to test the PR's code) or not. Pure and deliberately conservative: a
//! job is infra only when its failure matches one of a small, explicit list
//! of signatures, or it failed in the runner's own setup before checkout.
//! Anything else (including "no log available") is a real failure, because a
//! wrong "infra" verdict makes CoC re-run CI instead of waking the thread.

use std::sync::LazyLock;

use regex::bytes::Regex;

use super::js_text::{js_regex, test, trim};

/// One step of a GitHub Actions job, as the jobs API reports it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiJobStep {
    pub name: Option<String>,
    pub conclusion: Option<String>,
}

/// What the classifier looks at for one failed job.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CiJobFailureEvidence {
    pub steps: Option<Vec<CiJobStep>>,
    /// The failing part of the job log.
    pub log: Option<String>,
    /// Check-run annotation messages.
    pub annotations: Option<Vec<String>>,
}

const DOWNLOAD_HOSTS: &str = r"(?:registry\.npmjs\.org|static\.crates\.io|index\.crates\.io|crates\.io|objects\.githubusercontent\.com|github\.com/\S+/releases|nodejs\.org/dist)";
const NET_ERRORS: &str = r"(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up)";

/// The known infrastructure failures, most specific first: the short reason
/// shown to people and the JavaScript pattern source (all `/i`).
pub fn infra_signature_sources() -> Vec<(&'static str, String)> {
    vec![
        // Container registry quota / rate limit (e.g. ghcr/Docker Hub "toomanyrequests").
        ("registry limit", "toomanyrequests|Data limit exceeded|pull rate limit".into()),
        // The job's container image could not be pulled.
        (
            "container pull",
            r#"Docker pull failed with exit code|Error response from daemon: (?:Get|Head) "?https?://\S+/v2/"#
                .into(),
        ),
        // The runner died, was never assigned, or lost its connection.
        (
            "runner lost",
            "The runner has received a shutdown signal|lost communication with the server|The hosted runner encountered an error|was not acquired by Runner".into(),
        ),
        // Downloading actions, toolchains or packages timed out or was reset.
        (
            "network timeout",
            [
                format!(r"npm (?:ERR!|error) (?:code {NET_ERRORS}|network)"),
                "spurious network error".into(),
                r"failed to download from `?https?:".into(),
                r"curl: \((?:6|7|28|35|52|56)\)".into(),
                "Unable to resolve action|Failed to resolve action download info".into(),
                format!(r"{NET_ERRORS}[^\n]*{DOWNLOAD_HOSTS}"),
                format!(r"{DOWNLOAD_HOSTS}[^\n]*{NET_ERRORS}"),
            ]
            .join("|"),
        ),
    ]
}

static SIGNATURES: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    infra_signature_sources()
        .into_iter()
        .map(|(reason, source)| (reason, js_regex(&source, true)))
        .collect()
});

/// `uses:` steps are named `Run owner/repo@ref` (or `Run owner/repo/path@ref`).
static ACTION_STEP: LazyLock<Regex> =
    LazyLock::new(|| js_regex(r"^Run [\w.-]+/[\w./-]+@\S+$", false));
static CHECKOUT_STEP: LazyLock<Regex> = LazyLock::new(|| js_regex("checkout", true));

/// Steps the runner itself runs before any workflow step.
const RUNNER_SETUP_STEPS: [&str; 3] = ["set up job", "initialize containers", "set up runner"];

/// The reason of the first signature found in `text`, if any.
pub fn match_infra_signature(text: Option<&str>) -> Option<&'static str> {
    let text = text.filter(|text| !text.is_empty())?;
    SIGNATURES.iter().find(|(_, pattern)| test(pattern, text)).map(|(reason, _)| *reason)
}

/// True when the job's first failed step ran before its code was checked
/// out and was not a workflow script: the runner's own setup, or an action
/// step (`Run owner/repo@ref`) placed before the checkout step.
pub fn failed_before_checkout(steps: Option<&[CiJobStep]>) -> bool {
    let Some(steps) = steps.filter(|steps| !steps.is_empty()) else { return false };
    let Some(failed_index) =
        steps.iter().position(|step| step.conclusion.as_deref() == Some("failure"))
    else {
        return false;
    };
    let failed = trim(steps[failed_index].name.as_deref().unwrap_or(""));
    if RUNNER_SETUP_STEPS.contains(&failed.to_lowercase().as_str()) {
        return true;
    }
    let checkout_index =
        steps.iter().position(|step| test(&CHECKOUT_STEP, step.name.as_deref().unwrap_or("")));
    // `findIndex` gives -1 when there is no checkout step: never after the failure.
    checkout_index.is_some_and(|index| index > failed_index) && test(&ACTION_STEP, failed)
}

/// The short infrastructure reason for a failed job (`registry limit`,
/// `container pull`, `runner lost`, `network timeout`, `job setup`), or
/// `None` when it looks like a real failure.
pub fn classify_ci_infra_failure(evidence: &CiJobFailureEvidence) -> Option<&'static str> {
    match_infra_signature(evidence.log.as_deref())
        .or_else(|| {
            match_infra_signature(evidence.annotations.as_ref().map(|a| a.join("\n")).as_deref())
        })
        .or_else(|| failed_before_checkout(evidence.steps.as_deref()).then_some("job setup"))
}
