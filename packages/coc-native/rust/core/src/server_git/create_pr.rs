//! `createPullRequest`'s pure rules: which provider a remote belongs to,
//! whether a failure is the remote refusing CoC's credentials, how an
//! auto-merge failure is reported, and the default branch name.

use std::sync::LazyLock;

use regress::Regex;

use super::out::Out;
use super::{probe_number, probe_present};
use crate::preferences::{js_trim, Val};
use crate::transcripts::json::write_js_string;

static ADO_HOST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"(^|[/@.])(dev\.azure\.com|visualstudio\.com)([:/]|$)", "i")
        .expect("valid regex")
});
static NETWORK_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^(https?|ssh|git):\/\/[^/\s]+\/\S+", "i").expect("valid regex")
});
static SCP_URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\w.-]+@[\w.-]+:\S+").expect("valid regex"));
/// Git or provider output that means the remote refused the credentials CoC sent.
static AUTH_REFUSED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(
        r"permission to \S+ denied|authentication failed|bad credentials|resource not accessible by|could not read username|requires authentication|returned error: 40[13]\b|\b40[13] (?:forbidden|unauthorized)\b|TF40102[79]",
        "i",
    )
    .expect("valid regex")
});
static RATE_LIMITED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"rate limit|abuse detection|too many requests", "i").expect("valid regex")
});

/// `detectPullRequestProvider(remoteUrl)`: `ado` for Azure DevOps hosts,
/// `github` for any other network remote; `Err` is the `unknown-remote`
/// message.
pub fn detect_pull_request_provider(remote_url: &str) -> Result<&'static str, String> {
    let url = js_trim(remote_url);
    if ADO_HOST.find(url).is_some() {
        return Ok("ado");
    }
    if NETWORK_URL.find(url).is_some() || SCP_URL.find(url).is_some() {
        return Ok("github");
    }
    let mut quoted = String::new();
    write_js_string(&mut quoted, url);
    Err(format!(
        "Cannot tell the pull request provider from the origin remote URL {quoted}. Expected a GitHub remote or an Azure DevOps (dev.azure.com / visualstudio.com) remote."
    ))
}

fn probe_str<'a>(probe: &'a Val, key: &str) -> Option<&'a str> {
    probe.get(key).and_then(Val::as_str)
}

/// `errorText(err)`: trimmed `stderr`, else a string `message`, else `String(err)`.
pub fn error_text(probe: &Val) -> String {
    let stderr = probe_str(probe, "stderr").map(js_trim).unwrap_or("");
    if !stderr.is_empty() {
        return stderr.to_owned();
    }
    probe_str(probe, "message").or_else(|| probe_str(probe, "string")).unwrap_or("").to_owned()
}

/// GitHub answers rate limits with 403/429; those are not a credential refusal.
fn is_rate_limit(probe: &Val) -> bool {
    if probe_number(probe.get("status")) == Some(429.0)
        || probe_str(probe, "errorKind") == Some("rate-limited")
        || probe_str(probe, "kind") == Some("rate-limited")
    {
        return true;
    }
    if RATE_LIMITED.find(&error_text(probe)).is_some() {
        return true;
    }
    probe_str(probe, "rateLimitRemaining") == Some("0") || probe_present(probe.get("retryAfter"))
}

/// `isAuthRefusal(err)`.
pub fn is_auth_refusal(probe: &Val) -> bool {
    if is_rate_limit(probe) {
        return false;
    }
    let status = probe_number(probe.get("status"));
    status == Some(401.0)
        || status == Some(403.0)
        || AUTH_REFUSED.find(&error_text(probe)).is_some()
}

/// The `not-authorized` message.
pub fn not_authorized_message(provider: &str, detail: &str) -> String {
    let needs = if provider == "ado" {
        "The Azure DevOps account CoC uses for this remote needs Code (Read & write) access to the repository."
    } else {
        "The GitHub account connected in CoC (Settings > Accounts) needs write access to the repository; a fine-grained token needs Contents and Pull requests set to Read and write."
    };
    format!(
        "The remote refused CoC's credentials: {}\n{needs} Tell the user what to fix. Do not hand the pull request to another chat to bypass access controls. An authorized CLI or API method in the same repository is allowed after checking for an existing PR; do not silently switch accounts.",
        js_trim(detail)
    )
}

/// `pr/<short-sha>-<slug>` from the first commit's subject.
pub fn branch_base_name(short_sha: &str, subject: &str) -> String {
    let lower = subject.to_lowercase();
    let mut slug = String::new();
    let mut gap = false;
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if gap && !slug.is_empty() {
                slug.push('-');
            }
            gap = false;
            slug.push(c);
        } else {
            gap = true;
        }
    }
    // A leading run was dropped above; a trailing one is never pushed.
    let cut: String = slug.chars().take(40).collect();
    let cut = cut.trim_end_matches('-');
    if cut.is_empty() {
        format!("pr/{short_sha}")
    } else {
        format!("pr/{short_sha}-{cut}")
    }
}

fn refusal_reason(probe: &Val) -> Option<&str> {
    (probe_str(probe, "name") == Some("AutoMergeRefusedError"))
        .then(|| probe_str(probe, "reason"))
        .flatten()
}

/// A refusal the provider marks as passing, or a 5xx / network failure.
pub fn is_transient_auto_merge_failure(probe: &Val) -> bool {
    if refusal_reason(probe).is_some() {
        return probe.get("transient") == Some(&Val::Bool(true));
    }
    if probe_str(probe, "kind") == Some("network") {
        return true;
    }
    probe_number(probe.get("status")).is_some_and(|s| s >= 500.0)
}

/// `autoMergeFailure(err, attempts)`: the `autoMerge` result of a refused
/// or failed auto-merge request.
pub fn auto_merge_failure(probe: &Val, attempts: u32) -> Out {
    let reason = refusal_reason(probe);
    let tries = if attempts > 1 { format!(" ({attempts} attempts)") } else { String::new() };
    let text = error_text(probe);
    let warning = if reason == Some("clean") {
        format!(
            "Auto-merge was not enabled: GitHub refused because the pull request is already clean - it can merge now, with no required checks or reviews pending, so there is nothing for auto-merge to wait on. Merge it directly, or turn on auto-merge once checks start. GitHub said: {text}{tries}"
        )
    } else {
        format!("Pull request created, but auto-merge could not be enabled: {text}{tries}")
    };
    Out::obj(vec![
        ("requested", Out::Bool(true)),
        ("enabled", Out::Bool(false)),
        ("reason", Out::str(reason.unwrap_or("error"))),
        ("warning", Out::str(&warning)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branch_names() {
        assert_eq!(branch_base_name("abc1234", "Fix: the Thing!"), "pr/abc1234-fix-the-thing");
        assert_eq!(branch_base_name("abc1234", "!!!"), "pr/abc1234");
        assert_eq!(branch_base_name("abc1234", "--a--b--"), "pr/abc1234-a-b");
    }
}
