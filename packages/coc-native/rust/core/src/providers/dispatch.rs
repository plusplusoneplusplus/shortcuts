//! JSON dispatch for the N-API layer: calls named by string, arguments and
//! results as `serde_json::Value`, so the binding stays one thin call
//! surface and the TypeScript wrapper keeps the old API shape.
//!
//! Service methods take their arguments positionally, as the TypeScript
//! methods did (`["repo", 42, {...}]`).

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use base64::Engine;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{json, Value};

use super::accounts::{self, AccountsFetch, AzRunner, FetchRequest, FetchResponse};
use super::ado::{AdoCurrentUserId, AdoPullRequests, AdoWorkItems};
use super::error::{ProviderError, ProviderResult};
use super::github::{GitHubConfig, GitHubIssues, GitHubPullRequests};
use super::service::{PullRequestsService, WorkItemsService};
use super::types::*;
use super::CancellationToken;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A function implemented by the host (JavaScript): JSON in, JSON out, or an
/// error message.
pub type HostCallback = Arc<dyn Fn(Value) -> BoxFuture<Result<Value, String>> + Send + Sync>;

fn arg<T: DeserializeOwned>(args: &Value, index: usize) -> ProviderResult<T> {
    let value = args.get(index).cloned().unwrap_or(Value::Null);
    serde_json::from_value(value)
        .map_err(|e| ProviderError::other(format!("invalid argument {index}: {e}")))
}

fn opt<T: DeserializeOwned>(args: &Value, index: usize) -> ProviderResult<Option<T>> {
    match args.get(index) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => serde_json::from_value(v.clone())
            .map(Some)
            .map_err(|e| ProviderError::other(format!("invalid argument {index}: {e}"))),
    }
}

fn to_json<T: Serialize>(value: T) -> ProviderResult<Value> {
    serde_json::to_value(value).map_err(|e| ProviderError::other(e.to_string()))
}

/// A pull request service: GitHub or Azure DevOps.
#[allow(clippy::large_enum_variant)]
pub enum Service {
    GitHub(GitHubPullRequests),
    Ado(AdoPullRequests),
}

impl Service {
    pub fn github(config: GitHubConfig) -> ProviderResult<Self> {
        Ok(Service::GitHub(GitHubPullRequests::new(config)?))
    }

    pub fn ado(
        org_url: &str,
        token: String,
        project: Option<String>,
        repo: Option<String>,
        current_user_id: Option<AdoCurrentUserId>,
    ) -> ProviderResult<Self> {
        Ok(Service::Ado(AdoPullRequests::new(org_url, token, project, repo, current_user_id)?))
    }

    pub fn capabilities(&self) -> super::Capabilities {
        match self {
            Service::GitHub(s) => s.capabilities(),
            Service::Ado(s) => s.capabilities(),
        }
    }

    pub async fn call(
        &self,
        method: &str,
        args: &Value,
        cancel: Option<&CancellationToken>,
    ) -> ProviderResult<Value> {
        match self {
            Service::GitHub(s) => call_pull_requests(s, method, args, cancel).await,
            Service::Ado(s) => call_pull_requests(s, method, args, cancel).await,
        }
    }
}

async fn call_pull_requests<S: PullRequestsService>(
    s: &S,
    method: &str,
    args: &Value,
    cancel: Option<&CancellationToken>,
) -> ProviderResult<Value> {
    let repo: String = if method == "getViewer" { String::new() } else { arg(args, 0)? };
    let repo = repo.as_str();
    match method {
        "listPullRequests" => {
            let criteria: Option<SearchCriteria> = opt(args, 1)?;
            to_json(s.list_pull_requests(repo, criteria.as_ref()).await?)
        }
        "getPullRequest" => {
            let options: Option<Value> = opt(args, 2)?;
            let fresh = options
                .as_ref()
                .and_then(|o| o.get("freshRefs"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            to_json(s.get_pull_request(repo, &arg(args, 1)?, fresh).await?)
        }
        "createPullRequest" => to_json(s.create_pull_request(repo, &arg(args, 1)?).await?),
        "updatePullRequest" => {
            to_json(s.update_pull_request(repo, &arg(args, 1)?, &arg(args, 2)?).await?)
        }
        "getThreads" => to_json(s.get_threads(repo, &arg(args, 1)?).await?),
        "createThread" => {
            let body: String = arg(args, 2)?;
            to_json(s.create_thread(repo, &arg(args, 1)?, &body).await?)
        }
        "getReviewers" => to_json(s.get_reviewers(repo, &arg(args, 1)?, cancel).await?),
        "addReviewers" => {
            let ids: Vec<String> = arg(args, 2)?;
            to_json(s.add_reviewers(repo, &arg(args, 1)?, &ids).await?)
        }
        "getDiff" => to_json(s.get_diff(repo, &arg(args, 1)?).await?),
        "getCommits" => to_json(s.get_commits(repo, &arg(args, 1)?).await?),
        "getChecks" => {
            let head: Option<String> = opt(args, 2)?;
            to_json(s.get_checks(repo, &arg(args, 1)?, head.as_deref(), cancel).await?)
        }
        "getFileBytes" => {
            let path: String = arg(args, 1)?;
            let sha: String = arg(args, 2)?;
            let bytes = s.get_file_bytes(repo, &path, &sha).await?;
            Ok(Value::String(base64::engine::general_purpose::STANDARD.encode(bytes)))
        }
        "setAutoMerge" => {
            let enabled: bool = arg(args, 2)?;
            let opts: Option<Value> = opt(args, 3)?;
            let method = opts
                .as_ref()
                .and_then(|o| o.get("mergeMethod"))
                .and_then(Value::as_str)
                .map(str::to_string);
            s.set_auto_merge(repo, &arg(args, 1)?, enabled, method.as_deref()).await?;
            Ok(Value::Null)
        }
        "submitReview" => to_json(s.submit_review(repo, &arg(args, 1)?, &arg(args, 2)?).await?),
        "createReviewThread" => {
            to_json(s.create_review_thread(repo, &arg(args, 1)?, &arg(args, 2)?).await?)
        }
        "replyToThread" => {
            let thread: String = arg(args, 2)?;
            let body: String = arg(args, 3)?;
            to_json(s.reply_to_thread(repo, &arg(args, 1)?, &thread, &body).await?)
        }
        "setThreadResolved" => {
            let thread: String = arg(args, 2)?;
            let resolved: bool = arg(args, 3)?;
            s.set_thread_resolved(repo, &arg(args, 1)?, &thread, resolved).await?;
            Ok(Value::Null)
        }
        "setThreadStatus" => {
            let thread: String = arg(args, 2)?;
            let status: String = arg(args, 3)?;
            s.set_thread_status(repo, &arg(args, 1)?, &thread, &status).await?;
            Ok(Value::Null)
        }
        "setReviewerRequired" => {
            let reviewer: String = arg(args, 2)?;
            let required: bool = arg(args, 3)?;
            to_json(s.set_reviewer_required(repo, &arg(args, 1)?, &reviewer, required).await?)
        }
        "getCheckLog" => {
            let check: PullRequestCheck = arg(args, 2)?;
            let tail: usize = arg(args, 3)?;
            to_json(s.get_check_log(repo, &arg(args, 1)?, &check, tail).await?)
        }
        "mergePullRequest" => {
            to_json(s.merge_pull_request(repo, &arg(args, 1)?, &arg(args, 2)?).await?)
        }
        "getViewer" => to_json(s.get_viewer().await?),
        other => Err(ProviderError::other(format!("unknown provider method: {other}"))),
    }
}

/// A work item service: GitHub issues or Azure DevOps work items.
pub enum WorkItems {
    GitHub(GitHubIssues),
    Ado(AdoWorkItems),
}

impl WorkItems {
    pub fn github(config: GitHubConfig) -> ProviderResult<Self> {
        Ok(WorkItems::GitHub(GitHubIssues::new(config)?))
    }

    pub fn ado(org_url: &str, token: String) -> ProviderResult<Self> {
        Ok(WorkItems::Ado(AdoWorkItems::new(org_url, token)?))
    }

    pub async fn call(&self, method: &str, args: &Value) -> ProviderResult<Value> {
        match self {
            WorkItems::GitHub(s) => call_work_items(s, method, args).await,
            WorkItems::Ado(s) => call_work_items(s, method, args).await,
        }
    }
}

async fn call_work_items<S: WorkItemsService>(
    s: &S,
    method: &str,
    args: &Value,
) -> ProviderResult<Value> {
    match method {
        "getWorkItem" => {
            let project: Option<String> = opt(args, 1)?;
            to_json(s.get_work_item(&arg(args, 0)?, project.as_deref()).await?)
        }
        "getWorkItems" => {
            let ids: Vec<Id> = arg(args, 0)?;
            let project: Option<String> = opt(args, 1)?;
            to_json(s.get_work_items(&ids, project.as_deref()).await?)
        }
        "createWorkItem" => {
            let project: String = arg(args, 0)?;
            let kind: String = arg(args, 1)?;
            to_json(s.create_work_item(&project, &kind, &arg(args, 2)?).await?)
        }
        "updateWorkItem" => {
            let project: Option<String> = opt(args, 2)?;
            to_json(s.update_work_item(&arg(args, 0)?, &arg(args, 1)?, project.as_deref()).await?)
        }
        "searchWorkItems" => {
            let query: String = arg(args, 0)?;
            let project: Option<String> = opt(args, 1)?;
            let top: Option<usize> = opt(args, 2)?;
            to_json(s.search_work_items(&query, project.as_deref(), top).await?)
        }
        "getComments" => {
            let project: Option<String> = opt(args, 1)?;
            to_json(s.get_comments(&arg(args, 0)?, project.as_deref()).await?)
        }
        "addComment" => {
            let body: String = arg(args, 1)?;
            let project: Option<String> = opt(args, 2)?;
            to_json(s.add_comment(&arg(args, 0)?, &body, project.as_deref()).await?)
        }
        other => Err(ProviderError::other(format!("unknown work item method: {other}"))),
    }
}

// ── Host callbacks as the typed callbacks the accounts code takes ──

/// `AccountsFetch` backed by the host's `fetch`: the callback receives
/// `{ url, method, headers: [[k, v]], body }` and answers
/// `{ status, headers: {k: v}, body }`.
pub fn fetch_from_host(callback: HostCallback) -> AccountsFetch {
    Arc::new(move |request: FetchRequest| {
        let callback = callback.clone();
        Box::pin(async move {
            let reply = callback(json!({
                "url": request.url,
                "method": request.method,
                "headers": request.headers,
                "body": request.body,
            }))
            .await?;
            let headers = reply
                .get("headers")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|v| (k.to_lowercase(), v.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            Ok(FetchResponse {
                status: reply.get("status").and_then(Value::as_u64).unwrap_or(0) as u16,
                headers,
                body: reply.get("body").and_then(Value::as_str).unwrap_or_default().to_string(),
            })
        })
    })
}

/// `AzRunner` backed by the host: the callback receives the `az` arguments
/// and answers stdout.
pub fn az_runner_from_host(callback: HostCallback) -> AzRunner {
    Arc::new(move |args: Vec<String>| {
        let callback = callback.clone();
        Box::pin(async move {
            match callback(json!(args)).await {
                Ok(Value::String(stdout)) => Ok(stdout),
                Ok(_) => Ok(String::new()),
                Err(message) => Err(ProviderError::other(message)),
            }
        })
    })
}

/// Read `accounts.json` entry by entry: an entry that does not parse is
/// skipped, so one bad entry cannot break credentials for every remote.
fn lenient_accounts_file(value: &Value) -> accounts::AccountsFile {
    fn list<T: DeserializeOwned>(value: &Value, key: &str) -> Vec<T> {
        value
            .get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items.iter().filter_map(|i| serde_json::from_value(i.clone()).ok()).collect()
            })
            .unwrap_or_default()
    }
    let mut file = accounts::empty_accounts_file();
    file.accounts = list(value, "accounts");
    file.rules = list(value, "rules");
    file.bindings = list(value, "bindings");
    if let Some(defaults) = value.get("defaults").and_then(Value::as_object) {
        for (host, login) in defaults {
            if let Some(login) = login.as_str() {
                file.defaults.insert(host.clone(), login.to_string());
            }
        }
    }
    file
}

/// Stateless functions of the accounts layer, by name.
pub async fn call_account_function(
    name: &str,
    args: &Value,
    fetch: Option<HostCallback>,
    az: Option<HostCallback>,
) -> ProviderResult<Value> {
    let fetch = fetch.map(fetch_from_host);
    match name {
        "parseAccountRemote" => {
            let url: String = arg(args, 0)?;
            to_json(accounts::parse_account_remote(&url))
        }
        "normalizeRulePattern" => {
            let pattern: String = arg(args, 0)?;
            to_json(accounts::normalize_rule_pattern(&pattern))
        }
        "resolveAccount" => {
            let file = lenient_accounts_file(args.get(0).unwrap_or(&Value::Null));
            to_json(accounts::resolve_account(&file, &arg(args, 1)?))
        }
        "emptyAccountsFile" => to_json(accounts::empty_accounts_file()),
        "accountId" => {
            let o: Value = arg(args, 0)?;
            let provider = match str_field(&o, "provider").as_str() {
                "ado" => accounts::AccountProvider::Ado,
                _ => accounts::AccountProvider::Github,
            };
            let tenant = opt_str_field(&o, "tenant");
            to_json(accounts::account_id(
                provider,
                &str_field(&o, "host"),
                &str_field(&o, "login"),
                tenant.as_deref(),
            ))
        }
        "githubApiBase" => {
            let host: String = arg(args, 0)?;
            to_json(accounts::github_api_base(&host))
        }
        "startGitHubDeviceFlow" => {
            let o: Value = arg(args, 0)?;
            let code = accounts::start_github_device_flow(accounts::StartDeviceFlowOptions {
                client_id: str_field(&o, "clientId"),
                host: opt_str_field(&o, "host"),
                scopes: o.get("scopes").and_then(|s| serde_json::from_value(s.clone()).ok()),
                fetch,
            })
            .await?;
            to_json(code)
        }
        "pollGitHubDeviceFlow" => {
            let o: Value = arg(args, 0)?;
            let poll = accounts::poll_github_device_flow(accounts::PollDeviceFlowOptions {
                client_id: str_field(&o, "clientId"),
                device_code: str_field(&o, "deviceCode"),
                host: opt_str_field(&o, "host"),
                fetch,
            })
            .await;
            to_json(poll)
        }
        "fetchGitHubUser" => {
            let o: Value = arg(args, 0)?;
            let user = accounts::fetch_github_user(accounts::FetchUserOptions {
                token: str_field(&o, "token"),
                host: opt_str_field(&o, "host"),
                fetch,
            })
            .await?;
            to_json(user)
        }
        "listAzureCliAccounts" => {
            let az = az.ok_or_else(|| ProviderError::other("no az runner"))?;
            to_json(accounts::list_azure_cli_accounts(&az_runner_from_host(az)).await?)
        }
        "parseAzDeviceCodeMessage" => {
            let text: String = arg(args, 0)?;
            to_json(accounts::parse_az_device_code_message(&text))
        }
        "detectProviderType" => {
            let url: String = arg(args, 0)?;
            to_json(super::factory::detect_provider_type(&url))
        }
        "parseGitHubRemote" => {
            let url: String = arg(args, 0)?;
            to_json(
                super::factory::parse_github_remote(&url)
                    .map(|r| json!({"owner": r.owner, "repo": r.repo})),
            )
        }
        "parseAdoRemote" => {
            let url: String = arg(args, 0)?;
            to_json(
                super::factory::parse_ado_remote(&url)
                    .map(|r| json!({"orgUrl": r.org_url, "project": r.project, "repo": r.repo})),
            )
        }
        other => Err(ProviderError::other(format!("unknown provider function: {other}"))),
    }
}

fn str_field(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn opt_str_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

#[cfg(test)]
mod lenient_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_bad_entry_is_skipped() {
        let file = lenient_accounts_file(&json!({
            "accounts": [
                {"id": "x"},
                {"id": "github.com/me", "provider": "github", "host": "github.com",
                 "login": "me", "source": "oauth", "addedAt": "2024-01-01T00:00:00Z"},
            ],
            "rules": [{"pattern": 5}, {"pattern": "org", "login": "me"}],
            "bindings": "nope",
            "defaults": {"github.com": "me", "bad": 3},
        }));
        assert_eq!(file.accounts.len(), 1);
        assert_eq!(file.rules.len(), 1);
        assert!(file.bindings.is_empty());
        assert_eq!(file.defaults.len(), 1);
    }
}
