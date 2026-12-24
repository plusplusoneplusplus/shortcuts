//! Reads the pull requests of sandboxes with this server's own GitHub and
//! Azure DevOps sign-ins: the state of one by its URL, and whether one from a
//! branch was merged. Was coc's `server/sandboxes/sandbox-pr-state.ts` and
//! `triggers/pr-status-fetcher.ts`, which Node still uses for its own
//! sandboxes. Who signs in is as in [`crate::pull_request_lookup`].

use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::dispatch::Service;
use coc_native_core::providers::factory::{test_api, TEST_GITHUB_API};
use coc_native_core::providers::github::GitHubConfig;
use coc_native_core::shared_git::pull_requests::{parse_url, PrIdentity};
use coc_native_core::triggers::pr_status::{branch_merged_target, pr_service_plan, PrServiceKind};
use serde_json::{json, Value};

use crate::credentials::{picked_account, read_accounts, AccountScope, Credentials};

/// `open`, `draft`, `merged` or `closed`, as the provider says now.
pub async fn state(
    credentials: &Credentials,
    scope: &AccountScope,
    url: &str,
) -> Result<String, String> {
    let pr = parse_url(url).ok_or_else(|| format!("Not a supported pull request URL: {url}"))?;
    let service = service(credentials, scope, &pr).await?;
    let read = service.call("getPullRequest", &json!([pr.repo_path, pr.number as i64]), None).await;
    let read = read.map_err(|error| error.to_string())?;
    let status = read["status"].as_str();
    status.map(str::to_owned).ok_or_else(|| format!("{url} was answered without its state"))
}

/// Whether a pull request from `branch` of the repo at `repo_url` was merged.
pub async fn branch_merged(
    credentials: &Credentials,
    scope: &AccountScope,
    repo_url: &str,
    branch: &str,
) -> Result<bool, String> {
    let Some((pr, repo)) = branch_merged_target(repo_url) else { return Ok(false) };
    let service = service(credentials, scope, &pr).await?;
    let wanted = json!([repo, { "status": "merged", "sourceBranch": branch, "top": 10 }]);
    let found = service.call("listPullRequests", &wanted, None).await;
    let found = found.map_err(|error| error.to_string())?;
    Ok(found.as_array().is_some_and(|found| found.iter().any(|pr| pr["status"] == "merged")))
}

/// The pull requests of one repo.
pub struct RepoPullRequests {
    service: Service,
    repo: String,
}

impl RepoPullRequests {
    pub async fn open(
        credentials: &Credentials,
        scope: &AccountScope,
        repo_url: &str,
    ) -> Result<Self, String> {
        let target = branch_merged_target(repo_url).filter(|(pr, _)| pr.provider == "github");
        let (pr, repo) = target.ok_or_else(|| format!("{repo_url} is not a GitHub repo"))?;
        Ok(Self { service: service(credentials, scope, &pr).await?, repo })
    }

    /// `method` of the provider, with the arguments after the repo.
    pub async fn call(&self, method: &str, mut args: Vec<Value>) -> Result<Value, String> {
        args.insert(0, json!(self.repo));
        let answer = self.service.call(method, &Value::Array(args), None).await;
        answer.map_err(|error| error.to_string())
    }
}

/// The provider of `pr`, signed in as the account connected for its repo.
pub async fn service(
    credentials: &Credentials,
    scope: &AccountScope,
    pr: &PrIdentity,
) -> Result<Service, String> {
    let plan = pr_service_plan(&pr.provider, &pr.host, &pr.repo_path);
    let context = AccountContext { remote_url: plan.remote_url, ..AccountContext::default() };
    let service = match plan.service {
        PrServiceKind::Github { owner, repo } => {
            let found = credentials.github(scope, &context).await;
            let found = found.map_err(|error| error.to_string())?;
            Service::github(GitHubConfig {
                token: found
                    .ok_or("GitHub is not signed in on this server")?
                    .token
                    .expose()
                    .to_owned(),
                owner: owner.unwrap_or_default(),
                repo: repo.unwrap_or_default(),
                base_url: test_api(std::env::var(TEST_GITHUB_API).ok()),
            })
        }
        PrServiceKind::Ado { org_url, project, repo } => {
            let accounts = read_accounts(&scope.data_dir).await;
            let account = accounts.and_then(|accounts| picked_account(&accounts, &context));
            let account = account.map_err(|error| error.to_string())?;
            let token = credentials.ado_token(&scope.data_dir, account.as_ref()).await;
            let token = token.map_err(|error| error.to_string())?;
            Service::ado(&org_url, token.expose().to_owned(), project, repo, None)
        }
    };
    service.map_err(|error| error.to_string())
}
