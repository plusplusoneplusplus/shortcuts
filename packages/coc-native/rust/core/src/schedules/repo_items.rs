//! Reading a repo's newest PRs, issues, releases or workflow runs from GitHub
//! or Azure DevOps: the request to send, and the answer as items for
//! [`super::repo_event_diff`].
//!
//! Ported from coc's `repo-event-source.ts` and its two providers. A source is
//! `{ provider: 'github', owner, repo }` or `{ provider: 'ado', orgUrl,
//! project, repo }`. The HTTP call itself is the caller's.

use super::iso_from_ms;
use crate::devtunnel::js::{string_to_number, utf16_prefix};
use crate::github::request::encode_uri_component;
use crate::ralph::json::Js;

const GITHUB_KINDS: [&str; 4] = ["pull_request", "issues", "release", "workflow_run"];
const ADO_KINDS: [&str; 1] = ["pull_request"];
/// Longest body kept on an event; the rest is cut.
const MAX_BODY_CHARS: usize = 8 * 1024;
const MAX_TITLE_CHARS: usize = 300;
const MAX_TEXT_CHARS: usize = 500;
/// Newest Azure DevOps PRs read per poll (the list is ordered newest first).
const ADO_PAGE_SIZE: u32 = 100;

fn is_github(source: &Js) -> bool {
    source.prop("provider") == Js::str("github")
}

fn label(source: &Js) -> &'static str {
    if is_github(source) {
        "GitHub"
    } else {
        "Azure DevOps"
    }
}

fn field(value: &Js, key: &str) -> String {
    value.prop(key).js_string()
}

/// How the repo is named in events and status: `owner/repo` or `project/repo`.
pub fn source_name(source: &Js) -> String {
    let owner = if is_github(source) { "owner" } else { "project" };
    format!("{}/{}", field(source, owner), field(source, "repo"))
}

/// What to read for a workspace whose schedules watch `watched` event kinds:
/// `{ repo, kinds, unsupported?, signIn }`. `unsupported` is the reason when
/// the provider has none of them, `signIn` the one for a missing token.
pub fn plan(source: &Js, watched: &Js) -> Js {
    let supported: &[&str] = if is_github(source) { &GITHUB_KINDS } else { &ADO_KINDS };
    let watched = match watched {
        Js::Arr(kinds) => kinds.as_slice(),
        _ => &[],
    };
    let kinds: Vec<Js> =
        supported.iter().map(|kind| Js::str(*kind)).filter(|kind| watched.contains(kind)).collect();
    let unsupported = kinds.is_empty().then(|| {
        let names: Vec<String> = supported.iter().map(|kind| kind.replacen('_', " ", 1)).collect();
        format!("{} repos support {} events only", label(source), names.join(", "))
    });
    let sign_in = if is_github(source) {
        "No GitHub account is connected for this repo on this server (Settings > Accounts)"
    } else {
        "No Azure DevOps account is signed in for this repo on this server (Settings > Accounts)"
    };
    Js::obj(vec![
        ("repo", Js::Str(source_name(source))),
        ("kinds", Js::Arr(kinds)),
        ("unsupported", Js::opt_str(unsupported.as_deref())),
        ("signIn", Js::str(sign_in)),
    ])
}

fn ado_base(source: &Js) -> String {
    field(source, "orgUrl").trim_end_matches('/').to_owned()
}

/// The list request: `{ url, headers }`, without the token.
pub fn request(source: &Js, kind: &str, etag: &Js) -> Result<Js, String> {
    let encoded = |key: &str| encode_uri_component(&field(source, key));
    if !is_github(source) {
        return Ok(Js::obj(vec![
            (
                "url",
                Js::Str(format!(
                    "{}/{}/_apis/git/repositories/{}/pullrequests\
                     ?searchCriteria.status=all&$top={ADO_PAGE_SIZE}&api-version=7.1",
                    ado_base(source),
                    encoded("project"),
                    encoded("repo")
                )),
            ),
            (
                "headers",
                Js::obj(vec![
                    ("Accept", Js::str("application/json")),
                    ("User-Agent", Js::str("coc-repo-events")),
                ]),
            ),
        ]));
    }
    let path = match kind {
        "pull_request" => "pulls?state=all&sort=updated&direction=desc&per_page=50",
        "issues" => "issues?state=all&sort=updated&direction=desc&per_page=50",
        "release" => "releases?per_page=30",
        "workflow_run" => "actions/runs?per_page=30",
        _ => return Err(format!("unknown repo event kind {kind}")),
    };
    let mut headers = vec![
        ("Accept", Js::str("application/vnd.github+json")),
        ("X-GitHub-Api-Version", Js::str("2022-11-28")),
        ("User-Agent", Js::str("coc-repo-events")),
    ];
    if etag.truthy() {
        headers.push(("If-None-Match", etag.clone()));
    }
    Ok(Js::obj(vec![
        (
            "url",
            Js::Str(format!(
                "https://api.github.com/repos/{}/{}/{path}",
                encoded("owner"),
                encoded("repo")
            )),
        ),
        ("headers", Js::obj(headers)),
    ]))
}

/// When to retry after a refusal, from `Retry-After` or a reset header
/// (seconds since the epoch), else in a minute.
fn retry_at(headers: &Js, now_ms: f64, reset_header: Option<&str>) -> f64 {
    let number = |name: &str| match headers.prop(name) {
        Js::Str(text) => string_to_number(&text),
        _ => 0.0,
    };
    let after = number("retry-after");
    if after.is_finite() && after > 0.0 {
        return now_ms + after * 1000.0;
    }
    let reset = reset_header.map_or(f64::NAN, number);
    if reset.is_finite() && reset * 1000.0 > now_ms {
        return reset * 1000.0;
    }
    now_ms + 60_000.0
}

fn failed(source: &Js, what: &str, status: Js) -> Js {
    Js::obj(vec![
        ("status", Js::str("failed")),
        ("message", Js::Str(format!("{} {what}", label(source)))),
        ("httpStatus", status),
    ])
}

/// The result of a request that got no answer.
pub fn no_answer(source: &Js) -> Js {
    failed(source, "request failed or timed out", Js::Undef)
}

/// A list answer `{ status, headers, body? }` as one of
/// `{ status: 'not-modified' }`, `{ status: 'ok', etag?, items }`,
/// `{ status: 'rate-limited', message, retryAt }` or
/// `{ status: 'failed', message, httpStatus? }`. Header names are lowercase.
pub fn page(source: &Js, kind: &str, answer: &Js, now_ms: f64) -> Js {
    let github = is_github(source);
    let status = match answer.prop("status") {
        Js::Num(status) => status as u16,
        _ => 0,
    };
    let headers = answer.prop("headers");
    if github && status == 304 {
        return Js::obj(vec![("status", Js::str("not-modified"))]);
    }
    let spent = github && status == 403 && headers.prop("x-ratelimit-remaining") == Js::str("0");
    if status == 429 || spent {
        let reset = github.then_some("x-ratelimit-reset");
        return Js::obj(vec![
            ("status", Js::str("rate-limited")),
            ("message", Js::Str(format!("{} rate limit reached", label(source)))),
            ("retryAt", Js::Num(retry_at(&headers, now_ms, reset))),
        ]);
    }
    if !(200..300).contains(&status) {
        let hint = match (status, github) {
            (401, true) => " (check the GitHub token in Admin > Accounts)",
            (401, false) => " (sign in to Azure DevOps on this server)",
            (404, true) => " (repo not found, or the token cannot read it)",
            (404, false) => " (repo not found, or this account cannot read it)",
            _ => "",
        };
        return failed(
            source,
            &format!("returned HTTP {status}{hint}"),
            Js::Num(f64::from(status)),
        );
    }
    let parsed = match answer.prop("body") {
        Js::Str(body) => Js::parse(&body),
        _ => None,
    };
    let Some(parsed) = parsed else {
        return failed(source, "returned invalid JSON", Js::Undef);
    };
    let list = match (github, kind) {
        (true, "workflow_run") => parsed.prop("workflow_runs"),
        (true, _) => parsed,
        (false, _) => parsed.prop("value"),
    };
    let Js::Arr(list) = list else {
        return failed(source, "returned an unexpected response", Js::Undef);
    };
    let items = if github {
        list.iter().filter_map(|raw| github_item(kind, raw)).collect()
    } else {
        let web_base = format!(
            "{}/{}/_git/{}/pullrequest/",
            ado_base(source),
            encode_uri_component(&field(source, "project")),
            encode_uri_component(&field(source, "repo"))
        );
        list.iter().filter_map(|raw| ado_item(raw, &web_base)).collect()
    };
    let etag = if github { headers.prop("etag") } else { Js::Undef };
    let etag = if etag == Js::Null { Js::Undef } else { etag };
    Js::obj(vec![("status", Js::str("ok")), ("etag", etag), ("items", Js::Arr(items))])
}

/// The status line of a source that asked to wait.
pub fn rate_limited_reason(message: &str, retry_at_ms: f64) -> Result<String, String> {
    Ok(format!("{message}; retrying after {}", iso_from_ms(retry_at_ms)?))
}

// ============================================================================
// Items
// ============================================================================

/// A non-empty string cut to `max`, else `undefined`.
fn text(value: &Js, max: usize) -> Js {
    match value {
        Js::Str(text) if !text.is_empty() => Js::Str(utf16_prefix(text, max)),
        _ => Js::Undef,
    }
}

fn short(value: &Js) -> Js {
    text(value, MAX_TEXT_CHARS)
}

/// The non-empty strings `read` finds in a list; empty for no list.
fn names(list: &Js, read: impl Fn(&Js) -> Js) -> Js {
    let items = match list {
        Js::Arr(items) => items.as_slice(),
        _ => &[],
    };
    Js::Arr(items.iter().map(read).filter(Js::truthy).collect())
}

fn or(first: Js, second: impl FnOnce() -> Js) -> Js {
    if first.is_nullish() {
        second()
    } else {
        first
    }
}

fn github_item(kind: &str, raw: &Js) -> Option<Js> {
    let created_at = short(&raw.prop("created_at"));
    let url = text(&raw.prop("html_url"), 2000);
    if !created_at.truthy() || !url.truthy() {
        return None;
    }
    let updated_at = or(short(&raw.prop("updated_at")), || {
        or(short(&raw.prop("published_at")), || created_at.clone())
    });
    let id = raw.prop(if matches!(kind, "pull_request" | "issues") { "number" } else { "id" });
    if !matches!(id, Js::Num(_)) {
        return None;
    }
    let title = |key: &str| text(&raw.prop(key), MAX_TITLE_CHARS);
    let body = || text(&raw.prop("body"), MAX_BODY_CHARS);
    let login = |key: &str| short(&raw.prop(key).prop("login"));
    let mut item =
        vec![("id", id), ("url", url), ("createdAt", created_at), ("updatedAt", updated_at)];
    match kind {
        "pull_request" | "issues" => {
            // The issues list includes PRs; those come from the pulls list instead.
            if kind == "issues" && raw.get("pull_request").is_some() {
                return None;
            }
            let closed = raw.prop("state") == Js::str("closed");
            item.extend([
                ("state", Js::str(if closed { "closed" } else { "open" })),
                ("author", login("user")),
                ("title", title("title")),
                ("body", body()),
                (
                    "labels",
                    names(&raw.prop("labels"), |label| match label {
                        Js::Str(_) => label.clone(),
                        _ => short(&label.prop("name")),
                    }),
                ),
            ]);
            if kind == "pull_request" {
                let head = raw.prop("head");
                item.extend([
                    ("merged", Js::Bool(matches!(raw.prop("merged_at"), Js::Str(_)))),
                    ("draft", Js::Bool(raw.prop("draft") == Js::Bool(true))),
                    ("base", short(&raw.prop("base").prop("ref"))),
                    ("head", short(&head.prop("ref"))),
                    ("headSha", short(&head.prop("sha"))),
                ]);
            } else {
                let assignees = names(&raw.prop("assignees"), |user| short(&user.prop("login")));
                item.push(("assignees", assignees));
            }
        }
        "release" => {
            let draft = raw.prop("draft") == Js::Bool(true);
            item.extend([
                ("state", Js::str(if draft { "draft" } else { "published" })),
                ("draft", Js::Bool(draft)),
                ("author", login("author")),
                ("title", title("name")),
                ("body", body()),
                ("tag", short(&raw.prop("tag_name"))),
            ]);
        }
        "workflow_run" => item.extend([
            ("state", or(short(&raw.prop("status")), || Js::str("unknown"))),
            ("author", login("actor")),
            ("workflow", short(&raw.prop("name"))),
            ("conclusion", short(&raw.prop("conclusion"))),
            ("branch", short(&raw.prop("head_branch"))),
            ("headSha", short(&raw.prop("head_sha"))),
        ]),
        _ => return None,
    }
    Some(Js::obj(item))
}

/// An Azure DevOps PR in GitHub's vocabulary: `active` is open, `completed`
/// closed and merged, `abandoned` closed. The list has no "last updated"
/// field, so items carry no `updatedAt`; the diff dates a change by when a
/// poll first sees it.
fn ado_item(raw: &Js, web_base: &str) -> Option<Js> {
    let id = raw.prop("pullRequestId");
    let created_at = short(&raw.prop("creationDate"));
    if !matches!(id, Js::Num(_)) || !created_at.truthy() {
        return None;
    }
    let branch = |key: &str| match short(&raw.prop(key)) {
        Js::Str(name) => Js::str(name.strip_prefix("refs/heads/").unwrap_or(&name)),
        other => other,
    };
    let author = raw.prop("createdBy");
    let status = raw.prop("status");
    let labels = match raw.prop("labels") {
        Js::Arr(labels) => Js::Arr(
            labels.into_iter().filter(|label| label.prop("active") != Js::Bool(false)).collect(),
        ),
        other => other,
    };
    Some(Js::obj(vec![
        ("id", id.clone()),
        ("url", Js::Str(format!("{web_base}{}", id.js_string()))),
        ("createdAt", created_at),
        ("state", Js::str(if status == Js::str("active") { "open" } else { "closed" })),
        ("merged", Js::Bool(status == Js::str("completed"))),
        ("draft", Js::Bool(raw.prop("isDraft") == Js::Bool(true))),
        ("author", or(short(&author.prop("uniqueName")), || short(&author.prop("displayName")))),
        ("title", text(&raw.prop("title"), MAX_TITLE_CHARS)),
        ("body", text(&raw.prop("description"), MAX_BODY_CHARS)),
        ("labels", names(&labels, |label| short(&label.prop("name")))),
        ("base", branch("targetRefName")),
        ("head", branch("sourceRefName")),
        ("headSha", short(&raw.prop("lastMergeSourceCommit").prop("commitId"))),
    ]))
}
