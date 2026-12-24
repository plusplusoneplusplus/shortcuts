//! `ado-pull-requests-adapter.ts`: Azure DevOps pull requests behind
//! [`PullRequestsService`].

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

use crate::git::remote_patch::{build_remote_patch, RemotePatchInput};
use crate::providers::error::{ProviderError, ProviderResult};
use crate::providers::service::{Capabilities, PullRequestsService};
use crate::providers::types::*;
use crate::providers::util::{epoch_iso, iso, millis};
use crate::providers::CancellationToken;

use super::contracts::*;
use super::rest::*;
use super::service::{check, PullRequestsRest};

const PR_READ_SHARE: Duration = Duration::from_millis(5000);
const ITERATION_CHANGES_PAGE: usize = 1000;
const MAX_CHANGE_PAGES: usize = 100;
const DIFF_READ_CONCURRENCY: usize = 8;
const DIFF_READ_ATTEMPTS: u32 = 3;
const BUILD_POLICY_TYPE: &str = "0609b952-1397-4640-95ec-e00a01b2c241";
const POLICY_STATUS_BY_NUMBER: [&str; 6] =
    ["queued", "running", "approved", "rejected", "notApplicable", "broken"];

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// The signed-in user's id: known up front, or resolved on first use (and
/// again after an empty answer).
#[derive(Clone)]
pub enum AdoCurrentUserId {
    Fixed(String),
    Lazy(Arc<dyn Fn() -> BoxFuture<Option<String>> + Send + Sync>),
}

impl AdoCurrentUserId {
    pub fn lazy<F, Fut>(resolve: F) -> Self
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Option<String>> + Send + 'static,
    {
        AdoCurrentUserId::Lazy(Arc::new(move || Box::pin(resolve())))
    }
}

type SharedRead = Arc<OnceCell<Res<Value>>>;

pub struct AdoPullRequests {
    rest: PullRequestsRest,
    repo: Option<String>,
    current_user: Option<AdoCurrentUserId>,
    user_id: tokio::sync::Mutex<Option<String>>,
    reads: Mutex<HashMap<i64, (Instant, SharedRead)>>,
}

// ── mapping helpers ──────────────────────────────────────────

/// A non-empty string field (JavaScript truthiness).
fn tstr<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    get_str(value, key).filter(|s| !s.is_empty())
}

fn opt(value: &Value, key: &str) -> Option<String> {
    get_str(value, key).map(str::to_string)
}

fn date(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty()).and_then(iso)
}

fn date_or_epoch(value: &Value, key: &str) -> String {
    date(get(value, key)).unwrap_or_else(epoch_iso)
}

fn resolve_web_url(pr: &Value) -> String {
    if let Some(href) =
        get_path(pr, &["_links", "web", "href"]).and_then(Value::as_str).filter(|s| !s.is_empty())
    {
        return href.to_string();
    }
    let id = get(pr, "pullRequestId").map(js_number);
    let repository = get(pr, "repository");
    if let (Some(web), Some(id)) = (repository.and_then(|r| tstr(r, "webUrl")), &id) {
        return format!("{web}/pullrequest/{id}");
    }
    if let (Some(url), Some(name), Some(id)) =
        (tstr(pr, "url"), repository.and_then(|r| tstr(r, "name")), &id)
    {
        let pattern =
            Regex::new(r"^(https?://.+?/.+?/.+?)/_apis/git/repositories/").expect("valid regex");
        if let Some(prefix) = pattern.captures(url) {
            return format!("{}/_git/{name}/pullrequest/{id}", &prefix[1]);
        }
    }
    get_str(pr, "url").unwrap_or("").to_string()
}

fn js_number(value: &Value) -> String {
    match value {
        Value::Number(n) => n.to_string(),
        other => other.as_str().map(str::to_string).unwrap_or_else(|| other.to_string()),
    }
}

fn vote_name(vote: Option<i64>) -> &'static str {
    match vote {
        Some(10) => "approved",
        Some(5) => "approved-with-suggestions",
        Some(-10) => "rejected",
        Some(-5) => "waiting-for-author",
        _ => "no-vote",
    }
}

pub fn map_identity(reference: Option<&Value>) -> Identity {
    let field = |key: &str| reference.and_then(|r| get_str(r, key)).map(str::to_string);
    Identity {
        id: field("id").unwrap_or_default(),
        display_name: field("displayName").unwrap_or_default(),
        login: None,
        email: field("uniqueName"),
        avatar_url: field("imageUrl"),
    }
}

fn map_reviewer(r: &Value) -> Reviewer {
    Reviewer {
        identity: map_identity(Some(r)),
        vote: vote_name(get_i64(r, "vote")).to_string(),
        is_required: get_bool(r, "isRequired").unwrap_or(false),
    }
}

fn strip_branch(reference: Option<&str>) -> String {
    let reference = reference.unwrap_or("");
    reference.strip_prefix("refs/heads/").unwrap_or(reference).to_string()
}

fn map_merge_method(options: Option<&Value>) -> Option<String> {
    let options = options.filter(|o| !o.is_null() && !matches!(o, Value::Bool(false)))?;
    match get_i64(options, "mergeStrategy") {
        Some(1) => Some("merge".into()),
        Some(2) => Some("squash".into()),
        Some(3) => Some("rebase".into()),
        Some(4) => Some("rebase-merge".into()),
        _ if get_bool(options, "squashMerge") == Some(true) => Some("squash".into()),
        _ => None,
    }
}

pub fn map_ado_auto_merge(pr: &Value) -> PullRequestAutoMerge {
    let set_by = get(pr, "autoCompleteSetBy").filter(|v| !matches!(v, Value::Bool(false)));
    let Some(set_by) = set_by else {
        return PullRequestAutoMerge {
            enabled: false,
            state: "not-enabled".into(),
            enabled_by: None,
            merge_method: None,
            blocked_reason: None,
        };
    };
    let (state, reason) = match get_i64(pr, "mergeStatus") {
        Some(1) => ("queued", None),
        Some(2) => ("blocked", Some("conflicts")),
        Some(4) => ("blocked", Some("pending-review")),
        Some(5) => ("blocked", Some("blocked")),
        _ => ("armed", None),
    };
    PullRequestAutoMerge {
        enabled: true,
        state: state.into(),
        enabled_by: Some(map_identity(Some(set_by))),
        merge_method: map_merge_method(get(pr, "completionOptions")),
        blocked_reason: reason.map(str::to_string),
    }
}

fn map_mergeability(merge_status: Option<i64>) -> Mergeability {
    match merge_status {
        Some(2) => Mergeability { state: "conflicting".into(), blocked_reason: None },
        Some(3) => Mergeability { state: "mergeable".into(), blocked_reason: None },
        Some(4) | Some(5) => Mergeability {
            state: "blocked".into(),
            blocked_reason: Some(
                "Provider policy or merge preview failure requires attention".into(),
            ),
        },
        _ => Mergeability { state: "unknown".into(), blocked_reason: None },
    }
}

fn map_pull_request(pr: &Value, repository_id: &str) -> PullRequest {
    let is_draft = get_bool(pr, "isDraft").unwrap_or(false);
    let lifecycle = match get_i64(pr, "status") {
        Some(3) => "merged",
        Some(2) => "closed",
        _ => "open",
    };
    let status = if is_draft && lifecycle == "open" { "draft" } else { lifecycle };
    let id = get_i64(pr, "pullRequestId").unwrap_or(0);
    let closed = date(get(pr, "closedDate"));
    let created = date_or_epoch(pr, "creationDate");
    PullRequest {
        id: Id::Num(id),
        number: id,
        title: opt(pr, "title").unwrap_or_default(),
        description: opt(pr, "description").unwrap_or_default(),
        author: map_identity(get(pr, "createdBy")),
        source_branch: strip_branch(get_str(pr, "sourceRefName")),
        target_branch: strip_branch(get_str(pr, "targetRefName")),
        status: status.into(),
        is_draft,
        created_at: created.clone(),
        updated_at: created,
        merged_at: closed.clone().filter(|_| status == "merged"),
        closed_at: closed.filter(|_| status == "closed"),
        url: resolve_web_url(pr),
        repository_id: repository_id.to_string(),
        reviewers: get_array(pr, "reviewers")
            .map(|r| r.iter().map(map_reviewer).collect())
            .unwrap_or_default(),
        labels: get_array(pr, "labels")
            .map(|labels| {
                labels
                    .iter()
                    .filter_map(|l| get_str(l, "name"))
                    .filter(|n| !n.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
        head_sha: get_path(pr, &["lastMergeSourceCommit", "commitId"])
            .and_then(Value::as_str)
            .map(str::to_string),
        base_sha: get_path(pr, &["lastMergeTargetCommit", "commitId"])
            .and_then(Value::as_str)
            .map(str::to_string),
        mergeability: Some(map_mergeability(get_i64(pr, "mergeStatus"))),
        auto_merge: Some(map_ado_auto_merge(pr)),
        raw: Some(pr.clone()),
    }
}

fn map_commit_identity(user: Option<&Value>) -> Identity {
    let field = |key: &str| user.and_then(|u| get_str(u, key)).map(str::to_string);
    Identity {
        id: String::new(),
        display_name: field("name").unwrap_or_default(),
        login: None,
        email: field("email"),
        avatar_url: field("imageUrl"),
    }
}

fn map_commit(commit: &Value) -> PullRequestCommit {
    let sha = opt(commit, "commitId").unwrap_or_default();
    let message = opt(commit, "comment").unwrap_or_default();
    let authored = date(get_path(commit, &["author", "date"])).unwrap_or_else(epoch_iso);
    let committed =
        date(get_path(commit, &["committer", "date"])).unwrap_or_else(|| authored.clone());
    PullRequestCommit {
        short_id: sha.chars().take(7).collect(),
        id: sha,
        subject: message.split('\n').next().unwrap_or("").trim_end_matches('\r').to_string(),
        message,
        author: map_commit_identity(get(commit, "author")),
        committer: Some(map_commit_identity(get(commit, "committer"))),
        authored_at: authored,
        committed_at: Some(committed),
        url: opt(commit, "remoteUrl").or_else(|| opt(commit, "url")),
        raw: Some(commit.clone()),
    }
}

fn map_comment(c: &Value) -> Comment {
    Comment {
        id: Id::Num(get_i64(c, "id").unwrap_or(0)),
        author: map_identity(get(c, "author")),
        body: opt(c, "content").unwrap_or_default(),
        created_at: date(get(c, "publishedDate")).unwrap_or_else(epoch_iso),
        updated_at: date(get(c, "lastUpdatedDate")),
        url: get_path(c, &["_links", "self", "href"]).and_then(Value::as_str).map(str::to_string),
    }
}

fn map_thread_context(thread: &Value) -> Option<ThreadContext> {
    let context = get(thread, "threadContext")?;
    let line_of = |key: &str| get_path(context, &[key, "line"]).and_then(Value::as_i64);
    let right = line_of("rightFileEnd").or_else(|| line_of("rightFileStart"));
    let left = line_of("leftFileEnd").or_else(|| line_of("leftFileStart"));
    let line = right.or(left);
    let file_path = tstr(context, "filePath");
    if file_path.is_none() && line.is_none() {
        return None;
    }
    Some(ThreadContext {
        file_path: opt(context, "filePath"),
        line,
        start_line: line_of("rightFileStart").or_else(|| line_of("leftFileStart")),
        end_line: line_of("rightFileEnd").or_else(|| line_of("leftFileEnd")).or(line),
        side: Some(
            if right.is_some() {
                "right"
            } else if left.is_some() {
                "left"
            } else {
                "unknown"
            }
            .into(),
        ),
    })
}

fn map_thread(thread: &Value) -> CommentThread {
    let comments = get_array(thread, "comments").cloned().unwrap_or_default();
    let system = !comments.is_empty()
        && comments.iter().all(|c| {
            matches!(get(c, "commentType"), Some(v) if v.as_i64() == Some(3) || v.as_str() == Some("system"))
        });
    let status = match get_i64(thread, "status") {
        Some(1) => "active",
        Some(2) => "resolved",
        Some(3) => "wont-fix",
        Some(4) => "closed",
        Some(5) => "by-design",
        Some(6) => "pending",
        _ => "unknown",
    };
    CommentThread {
        id: Id::Num(get_i64(thread, "id").unwrap_or(0)),
        comments: comments.iter().map(map_comment).collect(),
        status: status.into(),
        created_at: date_or_epoch(thread, "publishedDate"),
        thread_context: map_thread_context(thread),
        kind: Some(if system { "system" } else { "discussion" }.into()),
        can_reply: Some(!system),
        can_resolve: Some(!system),
    }
}

fn map_status_state(state: Option<i64>) -> &'static str {
    match state {
        Some(1) => "running",
        Some(2) => "success",
        Some(3) | Some(4) => "failure",
        Some(5) => "skipped",
        Some(6) => "warning",
        Some(0) => "pending",
        _ => "unknown",
    }
}

fn status_name(status: &Value) -> String {
    let id = get_i64(status, "id").unwrap_or(0);
    let Some(context) = get(status, "context").filter(|c| c.is_object()) else {
        return format!("status-{id}");
    };
    if let (Some(genre), Some(name)) = (tstr(context, "genre"), tstr(context, "name")) {
        return format!("{genre}/{name}");
    }
    opt(context, "name").or_else(|| opt(context, "genre")).unwrap_or_else(|| format!("status-{id}"))
}

fn duration(started: &Option<String>, completed: &Option<String>) -> Option<i64> {
    match (started.as_deref().and_then(millis), completed.as_deref().and_then(millis)) {
        (Some(a), Some(b)) => Some((b - a).max(0)),
        _ => None,
    }
}

fn map_check(status: &Value, source: &str, prefix: &str) -> PullRequestCheck {
    let started = date(get(status, "creationDate"));
    let completed = date(get(status, "updatedDate"));
    PullRequestCheck {
        id: format!("{prefix}-{}", get_i64(status, "id").unwrap_or(0)),
        name: status_name(status),
        group: get_path(status, &["context", "genre"]).and_then(Value::as_str).map(str::to_string),
        status: map_status_state(get_i64(status, "state")).into(),
        source: source.into(),
        description: opt(status, "description"),
        details_url: opt(status, "targetUrl"),
        duration_ms: duration(&started, &completed),
        started_at: started,
        completed_at: completed,
        raw: Some(status.clone()),
    }
}

fn project_web_url(pr: &Value) -> Option<String> {
    let web = get_path(pr, &["repository", "webUrl"])
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    web.find("/_git/").filter(|at| *at > 0).map(|at| web[..at].to_string())
}

pub fn map_policy_check(
    evaluation: &Value,
    project_web_url: Option<&str>,
) -> Option<PullRequestCheck> {
    let config = get(evaluation, "configuration")?;
    let is_build = get_path(config, &["type", "id"]).and_then(Value::as_str)
        == Some(BUILD_POLICY_TYPE)
        || config.get("settings").and_then(|s| s.get("buildDefinitionId")).is_some();
    if !is_build || get_bool(config, "isEnabled") == Some(false) {
        return None;
    }
    let status_name = match get(evaluation, "status") {
        Some(Value::Number(n)) => {
            n.as_u64().and_then(|i| POLICY_STATUS_BY_NUMBER.get(i as usize)).map(|s| s.to_string())
        }
        Some(Value::String(s)) => Some(s.clone()),
        _ => None,
    }
    .filter(|s| !s.is_empty() && s != "notApplicable")?;
    let context = get(evaluation, "context");
    let expired = context.and_then(|c| get_bool(c, "isExpired")) == Some(true);
    let status = if expired {
        "warning"
    } else {
        match status_name.as_str() {
            "queued" => "pending",
            "running" => "running",
            "approved" => "success",
            "rejected" | "broken" => "failure",
            _ => "unknown",
        }
    };
    let started = date(get(evaluation, "startedDate"));
    let completed = date(get(evaluation, "completedDate"));
    let build_id =
        context.and_then(|c| get(c, "buildId")).filter(|v| v.as_f64().is_some_and(|f| f != 0.0));
    let mut notes = Vec::new();
    if expired {
        notes.push("Expired, queue it again");
    }
    if get_bool(config, "isBlocking") == Some(false) {
        notes.push("Optional");
    }
    let settings = get(config, "settings");
    let name = settings
        .and_then(|s| tstr(s, "displayName"))
        .or_else(|| context.and_then(|c| tstr(c, "buildDefinitionName")))
        .or_else(|| get(config, "type").and_then(|t| tstr(t, "displayName")))
        .unwrap_or("Build");
    let id = get(evaluation, "evaluationId")
        .or_else(|| get(config, "id"))
        .map(js_number)
        .unwrap_or_else(|| "0".into());
    Some(PullRequestCheck {
        id: format!("policy-{id}"),
        name: name.to_string(),
        group: Some("Build validation".into()),
        status: status.into(),
        source: "check".into(),
        description: (!notes.is_empty()).then(|| notes.join(" · ")),
        details_url: match (build_id, project_web_url) {
            (Some(build), Some(web)) => {
                Some(format!("{web}/_build/results?buildId={}", js_number(build)))
            }
            _ => None,
        },
        duration_ms: duration(&started, &completed),
        started_at: started,
        completed_at: completed,
        raw: Some(evaluation.clone()),
    })
}

fn dedupe_checks(checks: Vec<PullRequestCheck>) -> Vec<PullRequestCheck> {
    let mut order: Vec<PullRequestCheck> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let stamp = |c: &PullRequestCheck| {
        c.completed_at.as_deref().or(c.started_at.as_deref()).and_then(millis).unwrap_or(0)
    };
    for check in checks {
        let key = format!("{}::{}", check.source, check.name.to_lowercase());
        match index.get(&key) {
            None => {
                index.insert(key, order.len());
                order.push(check);
            }
            Some(&at) => {
                if stamp(&check) >= stamp(&order[at]) {
                    order[at] = check;
                }
            }
        }
    }
    order
}

fn thread_context_value(position: &ReviewCommentPosition) -> Value {
    let end = position.end_line;
    let start = position.start_line.filter(|s| *s > 0).unwrap_or(end);
    let file_path = format!("/{}", position.file_path.trim_start_matches('/'));
    let (start_key, end_key) = if position.side.as_deref() == Some("left") {
        ("leftFileStart", "leftFileEnd")
    } else {
        ("rightFileStart", "rightFileEnd")
    };
    json!({
        "filePath": file_path,
        start_key: {"line": start, "offset": 1},
        end_key: {"line": end, "offset": 1},
    })
}

fn new_thread(body: &str, position: Option<&ReviewCommentPosition>) -> Value {
    let mut thread = json!({"comments": [{"content": body, "commentType": 1}], "status": 1});
    if let Some(position) = position {
        thread["threadContext"] = thread_context_value(position);
    }
    thread
}

fn review_vote(event: &str) -> Option<i64> {
    match event {
        "approve" => Some(10),
        "approve-with-suggestions" => Some(5),
        "request-changes" => Some(-5),
        "reject" => Some(-10),
        "reset-vote" => Some(0),
        _ => None,
    }
}

fn thread_status_number(status: &str) -> Option<i64> {
    match status {
        "active" => Some(1),
        "resolved" => Some(2),
        "wont-fix" => Some(3),
        "closed" => Some(4),
        "by-design" => Some(5),
        "pending" => Some(6),
        _ => None,
    }
}

fn merge_strategy(method: Option<&str>) -> Option<i64> {
    match method.map(str::to_lowercase).as_deref() {
        Some("merge") => Some(1),
        Some("squash") => Some(2),
        Some("rebase") => Some(3),
        _ => None,
    }
}

pub fn ado_build_id_from_url(url: Option<&str>) -> Option<i64> {
    let url = url.filter(|u| !u.is_empty())?;
    let patterns =
        [r"(?i)[?&]buildId=(\d+)", r"(?i)/_build/results/(\d+)", r"(?i)/builds/(\d+)(?:[/?#]|$)"];
    patterns.iter().find_map(|pattern| {
        Regex::new(pattern).expect("valid regex").captures(url).and_then(|c| c[1].parse().ok())
    })
}

fn is_failed(record: &Value) -> bool {
    match get(record, "result") {
        Some(Value::Number(n)) => n.as_i64() == Some(2),
        Some(Value::String(s)) => s.to_lowercase() == "failed",
        _ => false,
    }
}

pub fn pick_ado_failed_log_record(records: &[Value]) -> Option<&Value> {
    let with_log: Vec<&Value> =
        records.iter().filter(|r| get_path(r, &["log", "id"]).is_some()).collect();
    fn sorted(mut items: Vec<&Value>) -> Option<&Value> {
        items.sort_by_key(|r| {
            get_str(r, "finishTime").and_then(iso).and_then(|s| millis(&s)).unwrap_or(0)
        });
        items.last().copied()
    }
    let failed_tasks: Vec<&Value> = with_log
        .iter()
        .filter(|r| is_failed(r) && get_str(r, "type").unwrap_or("").to_lowercase() == "task")
        .copied()
        .collect();
    if let Some(found) = sorted(failed_tasks) {
        return Some(found);
    }
    let failed: Vec<&Value> = with_log.iter().filter(|r| is_failed(r)).copied().collect();
    if let Some(found) = sorted(failed) {
        return Some(found);
    }
    sorted(with_log)
}

fn drop_rename_sources(entries: Vec<Value>) -> Vec<Value> {
    let renamed_from: HashSet<String> = entries
        .iter()
        .filter_map(|e| {
            tstr(e, "originalPath").or_else(|| get(e, "item").and_then(|i| tstr(i, "originalPath")))
        })
        .map(str::to_string)
        .collect();
    entries
        .into_iter()
        .filter(|e| {
            let kind = get_i64(e, "changeType").unwrap_or(0);
            let source_only = kind & 1024 != 0 && kind & 16 != 0;
            let path = get_path(e, &["item", "path"]).and_then(Value::as_str).unwrap_or("");
            !(source_only && renamed_from.contains(path))
        })
        .collect()
}

async fn with_retry<T, F, Fut>(mut work: F) -> Res<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Res<T>>,
{
    let mut attempt = 1;
    loop {
        match work().await {
            Ok(value) => return Ok(value),
            Err(err) => {
                let code = err.status();
                if attempt >= DIFF_READ_ATTEMPTS || matches!(code, Some(401 | 403 | 404)) {
                    return Err(err);
                }
                tokio::time::sleep(Duration::from_millis(250 * u64::from(attempt))).await;
                attempt += 1;
            }
        }
    }
}

/// Run the futures together and answer in input order.
async fn join_all<'a, T>(futures: Vec<Pin<Box<dyn Future<Output = T> + Send + 'a>>>) -> Vec<T> {
    let mut pending: Vec<Option<Pin<Box<dyn Future<Output = T> + Send + 'a>>>> =
        futures.into_iter().map(Some).collect();
    let mut done: Vec<Option<T>> = pending.iter().map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all = true;
        for (slot, result) in pending.iter_mut().zip(done.iter_mut()) {
            if let Some(future) = slot {
                match future.as_mut().poll(cx) {
                    Poll::Ready(value) => {
                        *result = Some(value);
                        *slot = None;
                    }
                    Poll::Pending => all = false,
                }
            }
        }
        if all {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    done.into_iter().map(|v| v.expect("future completed")).collect()
}

fn num(id: &Id) -> Res<i64> {
    id.as_number()
        .ok_or_else(|| Fail::plain(format!("Invalid pull request id: {}", id.as_string())))
}

fn iteration_commit(iteration: Option<&Value>, key: &str) -> Option<String> {
    iteration
        .and_then(|i| get_path(i, &[key, "commitId"]))
        .and_then(Value::as_str)
        .map(str::to_string)
}

impl AdoPullRequests {
    /// `createAdoPullRequestsAdapter({ orgUrl, token, project, repo, currentUserId })`.
    pub fn new(
        org_url: &str,
        token: String,
        project: Option<String>,
        repo: Option<String>,
        current_user_id: Option<AdoCurrentUserId>,
    ) -> Result<Self, ProviderError> {
        let connection = Connection::new(org_url, &token).map_err(ProviderError::other)?;
        Ok(AdoPullRequests {
            rest: PullRequestsRest::new(connection, project),
            repo,
            current_user: current_user_id,
            user_id: tokio::sync::Mutex::new(None),
            reads: Mutex::new(HashMap::new()),
        })
    }

    fn effective<'a>(&'a self, repository_id: &'a str) -> &'a str {
        self.repo.as_deref().unwrap_or(repository_id)
    }

    async fn current_user_id(&self) -> Option<String> {
        let source = self.current_user.as_ref()?;
        match source {
            AdoCurrentUserId::Fixed(id) => Some(id.clone()).filter(|i| !i.is_empty()),
            AdoCurrentUserId::Lazy(resolve) => {
                let mut cached = self.user_id.lock().await;
                if cached.is_none() {
                    *cached = resolve().await.filter(|id| !id.is_empty());
                }
                cached.clone()
            }
        }
    }

    async fn read_pull_request(&self, id: i64) -> Res<Value> {
        let cell = {
            let mut reads = self.reads.lock().expect("reads lock");
            match reads.get(&id) {
                Some((at, cell)) if at.elapsed() < PR_READ_SHARE => Arc::clone(cell),
                _ => {
                    let cell: SharedRead = Arc::new(OnceCell::new());
                    reads.insert(id, (Instant::now(), Arc::clone(&cell)));
                    cell
                }
            }
        };
        let result = cell.get_or_init(|| self.rest.get_pull_request_by_id(id)).await.clone();
        if result.is_err() {
            let mut reads = self.reads.lock().expect("reads lock");
            if reads.get(&id).is_some_and(|(_, current)| Arc::ptr_eq(current, &cell)) {
                reads.remove(&id);
            }
        }
        result
    }

    fn forget(&self, id: i64) {
        self.reads.lock().expect("reads lock").remove(&id);
    }

    // ── reads ────────────────────────────────────────────────

    async fn list(
        &self,
        repository_id: &str,
        criteria: Option<&SearchCriteria>,
    ) -> Res<Vec<PullRequest>> {
        let mut ado = Map::new();
        if let Some(branch) =
            criteria.and_then(|c| c.source_branch.as_deref()).filter(|b| !b.is_empty())
        {
            ado.insert("sourceRefName".into(), json!(format!("refs/heads/{branch}")));
        }
        if let Some(branch) =
            criteria.and_then(|c| c.target_branch.as_deref()).filter(|b| !b.is_empty())
        {
            ado.insert("targetRefName".into(), json!(format!("refs/heads/{branch}")));
        }
        let status = match criteria.and_then(|c| c.status.as_deref()).unwrap_or("open") {
            "merged" => 3,
            "closed" => 2,
            "all" => 4,
            _ => 1,
        };
        ado.insert("status".into(), json!(status));
        let scope = criteria.and_then(|c| c.scope.as_deref()).unwrap_or("mine");
        let author = match criteria.and_then(|c| c.author_id.clone()) {
            Some(author) => Some(author),
            None if scope == "mine" => self.current_user_id().await,
            None => None,
        };
        if let Some(author) = author.filter(|a| !a.is_empty()) {
            ado.insert("creatorId".into(), json!(author));
        }
        let top = criteria.and_then(|c| c.top).map(|t| t.max(0) as usize);
        let skip = criteria.and_then(|c| c.skip).map(|t| t.max(0) as usize);
        let prs = self
            .rest
            .list_pull_requests(self.effective(repository_id), Value::Object(ado), top, skip)
            .await?;
        Ok(prs.iter().map(|pr| map_pull_request(pr, repository_id)).collect())
    }

    async fn get(&self, repository_id: &str, id: &Id, fresh_refs: bool) -> Res<PullRequest> {
        let pr = self.read_pull_request(num(id)?).await?;
        let mut mapped = map_pull_request(&pr, repository_id);
        if fresh_refs && (mapped.status == "open" || mapped.status == "draft") {
            let repo = self.effective(repository_id);
            let (Some(source), Some(target)) =
                (tstr(&pr, "sourceRefName"), tstr(&pr, "targetRefName"))
            else {
                return Err(Fail::plain("PR source/target branch is unavailable"));
            };
            let head = self.rest.get_ref_tip(repo, source).await?;
            let base = self.rest.get_ref_tip(repo, target).await?;
            if Some(&head) != mapped.head_sha.as_ref() || Some(&base) != mapped.base_sha.as_ref() {
                mapped.mergeability =
                    Some(Mergeability { state: "unknown".into(), blocked_reason: None });
            }
            mapped.head_sha = Some(head);
            mapped.base_sha = Some(base);
        }
        Ok(mapped)
    }

    async fn reviewers(&self, repository_id: &str, id: &Id) -> Res<Vec<Reviewer>> {
        let n = num(id)?;
        let from_pr = self
            .read_pull_request(n)
            .await
            .ok()
            .and_then(|pr| get_array(&pr, "reviewers").cloned());
        let reviewers = match from_pr {
            Some(reviewers) => reviewers,
            None => self.rest.get_reviewers(self.effective(repository_id), n).await?,
        };
        Ok(reviewers.iter().map(map_reviewer).collect())
    }

    async fn checks(
        &self,
        repository_id: &str,
        id: &Id,
        expected_head: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> Res<Vec<PullRequestCheck>> {
        check(cancel)?;
        let repo = self.effective(repository_id);
        let n = num(id)?;
        let pinned = expected_head.filter(|h| !h.is_empty());
        let (iterations, pr_statuses) = tokio::join!(
            async {
                match pinned {
                    Some(_) => {
                        self.rest.get_pull_request_iterations(repo, n, true, cancel).await.map(Some)
                    }
                    None => Ok(None),
                }
            },
            self.rest.get_pull_request_statuses(repo, n, pinned.is_some(), cancel)
        );
        let iterations = iterations?;
        let iteration = iterations.as_ref().and_then(|list| list.last());
        if let Some(head) = pinned {
            if iteration_commit(iteration, "sourceRefCommit").as_deref() != Some(head) {
                return Err(Fail::plain(
                    "PR head changed while reading checks; waiting for the current iteration",
                ));
            }
        }

        let mut out = Vec::new();
        for status in pr_statuses? {
            if pinned.is_some() {
                let iteration_id = iteration
                    .and_then(|i| get(i, "id"))
                    .filter(|v| v.as_f64().is_some_and(|f| f != 0.0));
                if iteration_id.is_none() || get(&status, "iterationId") != iteration_id {
                    continue;
                }
            }
            out.push(map_check(&status, "check", "pr-status"));
        }

        let commit_statuses = async {
            let head = match pinned {
                Some(_) => iteration_commit(iteration, "sourceRefCommit"),
                None => {
                    let shared = self.read_pull_request(n).await?;
                    match get_path(&shared, &["lastMergeSourceCommit", "commitId"])
                        .and_then(Value::as_str)
                    {
                        Some(head) => Some(head.to_string()),
                        None => {
                            let all = self
                                .rest
                                .get_pull_request_iterations(repo, n, false, cancel)
                                .await?;
                            iteration_commit(all.last(), "sourceRefCommit")
                        }
                    }
                }
            };
            match head {
                Some(head) => {
                    self.rest.get_commit_statuses(repo, &head, pinned.is_some(), cancel).await
                }
                None => Ok(Vec::new()),
            }
        };
        match commit_statuses.await {
            Ok(statuses) => {
                out.extend(statuses.iter().map(|s| map_check(s, "status", "commit-status")))
            }
            Err(err) => {
                check(cancel)?;
                if pinned.is_some() {
                    return Err(err);
                }
            }
        }

        if pinned.is_none() {
            out.extend(self.policy_checks(repo, n, cancel).await);
        }
        check(cancel)?;
        Ok(dedupe_checks(out))
    }

    async fn policy_checks(
        &self,
        _repo: &str,
        n: i64,
        cancel: Option<&CancellationToken>,
    ) -> Vec<PullRequestCheck> {
        let read = async {
            let pr = self.read_pull_request(n).await?;
            let Some(project_id) = get_path(&pr, &["repository", "project", "id"])
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Ok(Vec::new());
            };
            let evaluations = self.rest.get_policy_evaluations(project_id, n, cancel).await?;
            let web = project_web_url(&pr);
            Ok::<_, Fail>(
                evaluations.iter().filter_map(|e| map_policy_check(e, web.as_deref())).collect(),
            )
        };
        read.await.unwrap_or_default()
    }

    // ── diff ─────────────────────────────────────────────────

    async fn all_iteration_changes(
        &self,
        repo: &str,
        n: i64,
        iteration_id: i64,
    ) -> Res<Vec<Value>> {
        let mut entries = Vec::new();
        let mut skip = 0usize;
        for _ in 0..MAX_CHANGE_PAGES {
            let changes = with_retry(|| {
                self.rest.get_pull_request_iteration_changes(
                    repo,
                    n,
                    iteration_id,
                    Some(ITERATION_CHANGES_PAGE),
                    Some(skip),
                )
            })
            .await?;
            let page = get_array(&changes, "changeEntries").cloned().unwrap_or_default();
            let next = get_i64(&changes, "nextSkip").unwrap_or(0);
            let empty = page.is_empty();
            entries.extend(page);
            if next == 0 || next as usize <= skip || empty {
                return Ok(entries);
            }
            skip = next as usize;
        }
        Err(Fail::plain(format!(
            "more than {} changed files",
            MAX_CHANGE_PAGES * ITERATION_CHANGES_PAGE
        )))
    }

    async fn diff_inner(&self, repo: &str, n: i64) -> Res<String> {
        let iterations =
            with_retry(|| self.rest.get_pull_request_iterations(repo, n, true, None)).await?;
        let last = iterations.last().ok_or_else(|| Fail::plain("the PR has no iterations"))?;
        let head = iteration_commit(Some(last), "sourceRefCommit");
        let base = iteration_commit(Some(last), "commonRefCommit");
        let (Some(head), Some(base)) = (head, base) else {
            let missing = if iteration_commit(Some(last), "sourceRefCommit").is_some() {
                "base"
            } else {
                "head"
            };
            let id = get(last, "id").map(js_number).unwrap_or_else(|| "undefined".into());
            return Err(Fail::plain(format!("iteration {id} has no {missing} commit")));
        };
        let iteration_id = get_i64(last, "id").unwrap_or(0);
        let entries = drop_rename_sources(self.all_iteration_changes(repo, n, iteration_id).await?);
        if entries.is_empty() {
            return Ok(String::new());
        }
        let read = |path: String, sha: String| async move {
            with_retry(|| self.rest.get_file_content(repo, &path, &sha, true)).await
        };
        let mut files = Vec::new();
        for window in entries.chunks(DIFF_READ_CONCURRENCY) {
            let work = window
                .iter()
                .map(|entry| {
                    let (head, base) = (head.clone(), base.clone());
                    let read = &read;
                    Box::pin(async move {
                        let path = get_path(entry, &["item", "path"])
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let original = tstr(entry, "originalPath")
                            .or_else(|| get(entry, "item").and_then(|i| tstr(i, "originalPath")))
                            .map(str::to_string);
                        let kind = get_i64(entry, "changeType").unwrap_or(0);
                        let (is_add, is_delete) = (kind & 1 != 0, kind & 16 != 0);
                        let binary = get_path(entry, &["item", "contentMetadata", "isBinary"])
                            .and_then(Value::as_bool);
                        let skip_content = binary == Some(true);
                        let before = if is_add || skip_content {
                            String::new()
                        } else {
                            read(original.clone().unwrap_or_else(|| path.clone()), base).await?
                        };
                        let after = if is_delete || skip_content {
                            String::new()
                        } else {
                            read(path.clone(), head).await?
                        };
                        Ok::<_, Fail>(RemotePatchInput {
                            path,
                            original_path: original,
                            before,
                            after,
                            before_exists: !is_add,
                            after_exists: !is_delete,
                            before_mode: None,
                            after_mode: None,
                            is_binary: binary,
                        })
                    })
                        as Pin<Box<dyn Future<Output = Res<RemotePatchInput>> + Send + '_>>
                })
                .collect();
            for result in join_all(work).await {
                files.push(result?);
            }
        }
        build_remote_patch(files).map_err(|e| Fail::plain(e.to_string()))
    }

    // ── writes ───────────────────────────────────────────────

    async fn update_inner(
        &self,
        repository_id: &str,
        id: &Id,
        update: &UpdatePullRequestInput,
    ) -> Res<PullRequest> {
        let n = num(id)?;
        self.forget(n);
        let mut body = Map::new();
        if let Some(title) = &update.title {
            body.insert("title".into(), json!(title));
        }
        if let Some(description) = &update.description {
            body.insert("description".into(), json!(description));
        }
        if let Some(target) = &update.target_branch {
            body.insert("targetRefName".into(), json!(format!("refs/heads/{target}")));
        }
        let pr = self
            .rest
            .update_pull_request(self.effective(repository_id), n, Value::Object(body))
            .await?;
        let pr = map_pull_request(&pr, repository_id);
        // Without the organization's retargeting feature the change can be
        // ignored in an answer that looks like a success.
        if let Some(target) = update.target_branch.as_ref().filter(|t| **t != pr.target_branch) {
            return Err(Fail::plain(format!(
                "Azure DevOps kept PR #{n} pointed at {} instead of {target}. Check that pull \
                 request retargeting is turned on for the organization",
                pr.target_branch
            )));
        }
        Ok(pr)
    }

    async fn set_auto_merge_inner(
        &self,
        repository_id: &str,
        id: &Id,
        enabled: bool,
        method: Option<&str>,
    ) -> Res<()> {
        let n = num(id)?;
        let user = if enabled { self.current_user_id().await } else { None };
        let update = if enabled {
            let mut update = Map::new();
            if let Some(user) = user {
                update.insert("autoCompleteSetBy".into(), json!({"id": user}));
            }
            if let Some(strategy) = merge_strategy(method) {
                update.insert("completionOptions".into(), json!({"mergeStrategy": strategy}));
            }
            Value::Object(update)
        } else {
            json!({"autoCompleteSetBy": null})
        };
        self.forget(n);
        self.rest.update_pull_request(self.effective(repository_id), n, update).await?;
        Ok(())
    }

    async fn submit_review_inner(
        &self,
        repository_id: &str,
        id: &Id,
        input: &SubmitReviewInput,
    ) -> Res<SubmittedReview> {
        let repo = self.effective(repository_id);
        let n = num(id)?;
        let vote = review_vote(&input.event);
        let user = if vote.is_some() { self.current_user_id().await } else { None };
        if vote.is_some() && user.is_none() {
            return Err(Fail::plain(
                "Could not resolve the signed-in Azure DevOps user to cast the vote",
            ));
        }
        for comment in input.comments.iter().flatten() {
            self.rest
                .create_thread(repo, n, new_thread(&comment.body, Some(&comment.position)))
                .await?;
        }
        if let Some(body) = input.body.as_deref().filter(|b| !b.trim().is_empty()) {
            self.rest.create_thread(repo, n, new_thread(body, None)).await?;
        }
        if let (Some(vote), Some(user)) = (vote, user) {
            self.rest.set_reviewer_vote(repo, n, &user, vote).await?;
        }
        self.forget(n);
        Ok(SubmittedReview { id: String::new(), url: None })
    }

    async fn set_reviewer_required_inner(
        &self,
        repository_id: &str,
        id: &Id,
        reviewer_id: &str,
        required: bool,
    ) -> Res<Reviewer> {
        let repo = self.effective(repository_id);
        let n = num(id)?;
        let current = self.rest.get_reviewers(repo, n).await?;
        let Some(existing) = current.iter().find(|r| get_str(r, "id") == Some(reviewer_id)) else {
            return Err(Fail::Provider(ProviderError::Http {
                status: 404,
                message: format!("Reviewer {reviewer_id} is not on pull request {n}"),
                error_kind: "not-found".into(),
            }));
        };
        let vote = get_i64(existing, "vote").unwrap_or(0);
        let updated = self.rest.set_reviewer_required(repo, n, reviewer_id, required, vote).await?;
        self.forget(n);
        let mut merged = existing.as_object().cloned().unwrap_or_default();
        if let Value::Object(extra) = &updated {
            merged.extend(extra.clone());
        }
        let is_required = get_bool(&updated, "isRequired").unwrap_or(required);
        merged.insert("isRequired".into(), json!(is_required));
        Ok(map_reviewer(&Value::Object(merged)))
    }

    async fn check_log_inner(&self, check: &PullRequestCheck, tail_lines: usize) -> Res<CheckLog> {
        let target = check.raw.as_ref().and_then(|raw| get_str(raw, "targetUrl"));
        let build_id = ado_build_id_from_url(check.details_url.as_deref())
            .or_else(|| ado_build_id_from_url(target));
        let Some(build_id) = build_id else {
            return Err(Fail::Provider(ProviderError::precondition(
                "This check has no Azure Pipelines log",
            )));
        };
        let timeline = self.rest.get_build_timeline(build_id).await?;
        let records =
            timeline.as_ref().and_then(|t| get_array(t, "records")).cloned().unwrap_or_default();
        let record = pick_ado_failed_log_record(&records);
        let log_id = record.and_then(|r| get_path(r, &["log", "id"])).and_then(Value::as_i64);
        let (Some(record), Some(log_id)) = (record, log_id.filter(|id| *id != 0)) else {
            return Err(Fail::Provider(ProviderError::precondition(format!(
                "Build {build_id} has no logs yet"
            ))));
        };
        let timestamp =
            Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?").expect("valid regex");
        let all: Vec<String> = self
            .rest
            .get_build_log_lines(build_id, log_id)
            .await?
            .iter()
            .map(|line| {
                let line = timestamp.replace(line, "");
                line.strip_suffix("\r\n")
                    .or_else(|| line.strip_suffix('\n'))
                    .unwrap_or(&line)
                    .to_string()
            })
            .collect();
        let tail = tail_lines.max(1);
        Ok(CheckLog {
            lines: all[all.len().saturating_sub(tail)..].to_vec(),
            total_lines: all.len(),
            step: tstr(record, "name").map(str::to_string),
            url: check.details_url.clone().filter(|u| !u.is_empty()),
        })
    }

    async fn merge_inner(
        &self,
        repository_id: &str,
        id: &Id,
        input: &MergePullRequestInput,
    ) -> Res<MergePullRequestResult> {
        let repo = self.effective(repository_id);
        let n = num(id)?;
        self.forget(n);
        let pr = self.rest.get_pull_request_by_id(n).await?;
        let precondition =
            |message: &str| Err(Fail::Provider(ProviderError::precondition(message)));
        if get_i64(&pr, "status") != Some(1) {
            return precondition("Pull request is not active");
        }
        if get_bool(&pr, "isDraft") == Some(true) {
            return precondition("Pull request is a draft; publish it before completing");
        }
        match get_i64(&pr, "mergeStatus") {
            Some(2) => return precondition("Pull request has merge conflicts"),
            Some(4) => return precondition("Pull request is rejected by a branch policy"),
            Some(5) => return precondition("The merge preview failed"),
            _ => {}
        }
        let head = get_path(&pr, &["lastMergeSourceCommit", "commitId"])
            .and_then(Value::as_str)
            .map(str::to_string);
        if let (Some(expected), Some(head)) =
            (input.expected_head_sha.as_deref().filter(|e| !e.is_empty()), &head)
        {
            if head != expected {
                return precondition("Pull request head changed; reload and try again");
            }
        }
        let title = input.commit_title.as_deref().filter(|t| !t.is_empty());
        let message = input.commit_message.as_deref().filter(|m| !m.is_empty());
        let commit_message = match (title, message) {
            (Some(t), Some(m)) => Some(format!("{t}\n\n{m}")),
            (Some(t), None) => Some(t.to_string()),
            (None, m) => m.map(str::to_string),
        };
        let mut options = Map::new();
        if let Some(strategy) = merge_strategy(input.merge_method.as_deref()) {
            options.insert("mergeStrategy".into(), json!(strategy));
        }
        if let Some(delete) = input.delete_source_branch {
            options.insert("deleteSourceBranch".into(), json!(delete));
        }
        if let Some(message) = commit_message {
            options.insert("mergeCommitMessage".into(), json!(message));
        }
        let mut update = json!({"status": 3, "completionOptions": options});
        if let Some(head) = &head {
            update["lastMergeSourceCommit"] = json!({"commitId": head});
        }
        let result = self.rest.update_pull_request(repo, n, update).await;
        self.forget(n);
        let result = match result {
            Ok(result) => result,
            Err(err) => {
                let (status, message) = err.status_and_message();
                return match status {
                    Some(400 | 409) => precondition(&message),
                    _ => Err(err),
                };
            }
        };
        Ok(MergePullRequestResult {
            merged: get_i64(&result, "status") == Some(3),
            merge_commit_sha: get_path(&result, &["lastMergeCommit", "commitId"])
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
        })
    }

    async fn set_thread_status_inner(
        &self,
        repository_id: &str,
        id: &Id,
        thread_id: &str,
        status: &str,
    ) -> Res<()> {
        let n = num(id)?;
        let thread = thread_id
            .trim()
            .parse::<i64>()
            .map_err(|_| Fail::plain(format!("Invalid thread id: {thread_id}")))?;
        let update = match thread_status_number(status) {
            Some(number) => json!({"status": number}),
            None => json!({}),
        };
        self.rest.update_thread(self.effective(repository_id), n, thread, update).await?;
        Ok(())
    }
}

impl PullRequestsService for AdoPullRequests {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            get_diff: true,
            get_commits: true,
            get_checks: true,
            get_file_bytes: true,
            set_auto_merge: true,
            submit_review: true,
            create_review_thread: true,
            reply_to_thread: true,
            set_thread_resolved: true,
            set_thread_status: true,
            set_reviewer_required: true,
            get_check_log: true,
            merge_pull_request: true,
            get_viewer: true,
            list_pull_requests_for_commit: true,
        }
    }

    async fn list_pull_requests(
        &self,
        repository_id: &str,
        criteria: Option<&SearchCriteria>,
    ) -> ProviderResult<Vec<PullRequest>> {
        Ok(self.list(repository_id, criteria).await?)
    }

    async fn get_pull_request(
        &self,
        repository_id: &str,
        id: &Id,
        fresh_refs: bool,
    ) -> ProviderResult<PullRequest> {
        Ok(self.get(repository_id, id, fresh_refs).await?)
    }

    async fn list_pull_requests_for_commit(
        &self,
        repository_id: &str,
        sha: &str,
    ) -> ProviderResult<Vec<PullRequest>> {
        let prs =
            self.rest.get_pull_requests_for_commit(self.effective(repository_id), sha).await?;
        let mut pulls: Vec<PullRequest> =
            prs.iter().map(|pr| map_pull_request(pr, repository_id)).collect();
        pulls.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        Ok(pulls)
    }

    async fn create_pull_request(
        &self,
        repository_id: &str,
        input: &CreatePullRequestInput,
    ) -> ProviderResult<PullRequest> {
        let reviewers: Vec<Value> =
            input.reviewer_ids.iter().flatten().map(|id| json!({"id": id})).collect();
        let mut payload = json!({
            "title": input.title,
            "description": input.description,
            "sourceRefName": format!("refs/heads/{}", input.source_branch),
            "targetRefName": format!("refs/heads/{}", input.target_branch),
            "reviewers": reviewers,
        });
        if input.is_draft == Some(true) {
            payload["isDraft"] = json!(true);
        }
        let pr = self.rest.create_pull_request(self.effective(repository_id), payload).await?;
        Ok(map_pull_request(&pr, repository_id))
    }

    async fn update_pull_request(
        &self,
        repository_id: &str,
        id: &Id,
        update: &UpdatePullRequestInput,
    ) -> ProviderResult<PullRequest> {
        Ok(self.update_inner(repository_id, id, update).await?)
    }

    async fn get_threads(
        &self,
        repository_id: &str,
        id: &Id,
    ) -> ProviderResult<Vec<CommentThread>> {
        let threads = self.rest.get_threads(self.effective(repository_id), num(id)?).await?;
        Ok(threads.iter().map(map_thread).collect())
    }

    async fn create_thread(
        &self,
        repository_id: &str,
        id: &Id,
        body: &str,
    ) -> ProviderResult<CommentThread> {
        let thread = json!({"comments": [{"content": body, "commentType": 1}]});
        let created =
            self.rest.create_thread(self.effective(repository_id), num(id)?, thread).await?;
        Ok(map_thread(&created))
    }

    async fn get_reviewers(
        &self,
        repository_id: &str,
        id: &Id,
        cancel: Option<&CancellationToken>,
    ) -> ProviderResult<Vec<Reviewer>> {
        check(cancel)?;
        Ok(self.reviewers(repository_id, id).await?)
    }

    async fn add_reviewers(
        &self,
        repository_id: &str,
        id: &Id,
        reviewer_ids: &[String],
    ) -> ProviderResult<Vec<Reviewer>> {
        let n = num(id)?;
        self.forget(n);
        let reviewers = reviewer_ids.iter().map(|id| json!({"id": id})).collect();
        let added = self.rest.add_reviewers(self.effective(repository_id), n, reviewers).await?;
        Ok(added.iter().map(map_reviewer).collect())
    }

    async fn get_diff(&self, repository_id: &str, id: &Id) -> ProviderResult<String> {
        let n = num(id)?;
        match self.diff_inner(self.effective(repository_id), n).await {
            Ok(diff) => Ok(diff),
            Err(err) => Err(Fail::plain(format!(
                "Could not load the changes of PR #{}: {}",
                id.as_string(),
                err.message()
            ))
            .into()),
        }
    }

    async fn get_commits(
        &self,
        repository_id: &str,
        id: &Id,
    ) -> ProviderResult<Vec<PullRequestCommit>> {
        let commits =
            self.rest.get_pull_request_commits(self.effective(repository_id), num(id)?).await?;
        Ok(commits.iter().map(map_commit).collect())
    }

    async fn get_checks(
        &self,
        repository_id: &str,
        id: &Id,
        head_sha: Option<&str>,
        cancel: Option<&CancellationToken>,
    ) -> ProviderResult<Vec<PullRequestCheck>> {
        Ok(self.checks(repository_id, id, head_sha, cancel).await?)
    }

    async fn get_file_bytes(
        &self,
        repository_id: &str,
        file_path: &str,
        commit_sha: &str,
    ) -> ProviderResult<Vec<u8>> {
        let path = format!("/{}", file_path.trim_start_matches('/'));
        Ok(self.rest.get_file_bytes(self.effective(repository_id), &path, commit_sha).await?)
    }

    async fn set_auto_merge(
        &self,
        repository_id: &str,
        id: &Id,
        enabled: bool,
        merge_method: Option<&str>,
    ) -> ProviderResult<()> {
        Ok(self.set_auto_merge_inner(repository_id, id, enabled, merge_method).await?)
    }

    async fn submit_review(
        &self,
        repository_id: &str,
        id: &Id,
        input: &SubmitReviewInput,
    ) -> ProviderResult<SubmittedReview> {
        Ok(self.submit_review_inner(repository_id, id, input).await?)
    }

    async fn create_review_thread(
        &self,
        repository_id: &str,
        id: &Id,
        input: &CreateReviewThreadInput,
    ) -> ProviderResult<CommentThread> {
        let thread = new_thread(&input.body, input.position.as_ref());
        let created =
            self.rest.create_thread(self.effective(repository_id), num(id)?, thread).await?;
        Ok(map_thread(&created))
    }

    async fn reply_to_thread(
        &self,
        repository_id: &str,
        id: &Id,
        thread_id: &str,
        body: &str,
    ) -> ProviderResult<Comment> {
        let thread = thread_id
            .trim()
            .parse::<i64>()
            .map_err(|_| ProviderError::other(format!("Invalid thread id: {thread_id}")))?;
        let comment = json!({"content": body, "parentCommentId": 1, "commentType": 1});
        let created = self
            .rest
            .create_comment(self.effective(repository_id), num(id)?, thread, comment)
            .await?;
        Ok(map_comment(&created))
    }

    async fn set_thread_resolved(
        &self,
        repository_id: &str,
        id: &Id,
        thread_id: &str,
        resolved: bool,
    ) -> ProviderResult<()> {
        let status = if resolved { "resolved" } else { "active" };
        Ok(self.set_thread_status_inner(repository_id, id, thread_id, status).await?)
    }

    async fn set_thread_status(
        &self,
        repository_id: &str,
        id: &Id,
        thread_id: &str,
        status: &str,
    ) -> ProviderResult<()> {
        Ok(self.set_thread_status_inner(repository_id, id, thread_id, status).await?)
    }

    async fn set_reviewer_required(
        &self,
        repository_id: &str,
        id: &Id,
        reviewer_id: &str,
        required: bool,
    ) -> ProviderResult<Reviewer> {
        Ok(self.set_reviewer_required_inner(repository_id, id, reviewer_id, required).await?)
    }

    async fn get_check_log(
        &self,
        _repository_id: &str,
        _id: &Id,
        check: &PullRequestCheck,
        tail_lines: usize,
    ) -> ProviderResult<CheckLog> {
        Ok(self.check_log_inner(check, tail_lines).await?)
    }

    async fn merge_pull_request(
        &self,
        repository_id: &str,
        id: &Id,
        input: &MergePullRequestInput,
    ) -> ProviderResult<MergePullRequestResult> {
        Ok(self.merge_inner(repository_id, id, input).await?)
    }

    async fn get_viewer(&self) -> ProviderResult<Option<Viewer>> {
        Ok(self.current_user_id().await.map(|id| Viewer { id: Some(id), login: None }))
    }
}
