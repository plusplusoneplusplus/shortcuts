//! `pull-requests-service.ts`: the Azure DevOps REST calls behind the pull
//! request adapter, with the TypeScript service's error wrapping and
//! null-handling. Everything is `serde_json::Value`: the adapter reads only
//! the fields it maps.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::OnceCell;

use crate::providers::CancellationToken;

use super::contracts::*;
use super::rest::*;

pub type Cancel<'a> = Option<&'a CancellationToken>;

pub fn check(cancel: Cancel<'_>) -> Res<()> {
    match cancel {
        Some(token) if token.is_cancelled() => Err(Fail::Aborted),
        _ => Ok(()),
    }
}

pub struct PullRequestsRest {
    connection: Connection,
    project: Option<String>,
    git: OnceCell<Arc<AreaApi>>,
    build: OnceCell<Arc<AreaApi>>,
    policy: OnceCell<Arc<AreaApi>>,
}

fn list(value: Option<Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

impl PullRequestsRest {
    pub fn new(connection: Connection, project: Option<String>) -> Self {
        PullRequestsRest {
            connection,
            project,
            git: OnceCell::new(),
            build: OnceCell::new(),
            policy: OnceCell::new(),
        }
    }

    async fn git(&self) -> Res<Arc<AreaApi>> {
        self.git
            .get_or_try_init(|| async {
                self.connection
                    .area(GIT_AREA_ID)
                    .await
                    .map_err(Fail::wrapper("Failed to get Git API client"))
            })
            .await
            .cloned()
    }

    async fn build(&self) -> Res<Arc<AreaApi>> {
        self.build.get_or_try_init(|| self.connection.area(BUILD_AREA_ID)).await.cloned()
    }

    fn proj(&self) -> Value {
        json!(self.project)
    }

    fn repo_params(&self, repo: &str) -> Value {
        json!({"project": self.proj(), "repositoryId": repo})
    }

    fn pr_params(&self, repo: &str, id: i64) -> Value {
        json!({"project": self.proj(), "repositoryId": repo, "pullRequestId": id})
    }

    pub async fn list_pull_requests(
        &self,
        repo: &str,
        criteria: Value,
        top: Option<usize>,
        skip: Option<usize>,
    ) -> Res<Vec<Value>> {
        let api = self.git().await?;
        let params = json!({
            "project": self.proj(), "repositoryId": repo, "searchCriteria": criteria,
            "$skip": skip, "$top": top,
        });
        api.json("git.getPullRequests", params, None, Some(&GIT_PULL_REQUEST), true)
            .await
            .map(list)
            .map_err(Fail::wrapper(format!("Failed to list pull requests for repo {repo}")))
    }

    pub async fn get_pull_request_by_id(&self, id: i64) -> Res<Value> {
        let api = self.git().await?;
        let params = json!({"project": self.proj(), "pullRequestId": id});
        match api.json("git.getPullRequestById", params, None, Some(&GIT_PULL_REQUEST), false).await
        {
            Ok(Some(value)) if !value.is_null() => Ok(value),
            Ok(_) => Err(Fail::NotFound(format!("ADO pull request #{id} not found"))),
            Err(e) => Err(Fail::wrap(format!("Failed to get pull request {id}"), e)),
        }
    }

    pub async fn create_pull_request(&self, repo: &str, payload: Value) -> Res<Value> {
        let api = self.git().await?;
        api.json(
            "git.createPullRequest",
            self.repo_params(repo),
            Some(payload),
            Some(&GIT_PULL_REQUEST),
            false,
        )
        .await
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(Fail::wrapper(format!("Failed to create pull request in repo {repo}")))
    }

    pub async fn update_pull_request(&self, repo: &str, id: i64, update: Value) -> Res<Value> {
        let api = self.git().await?;
        api.json(
            "git.updatePullRequest",
            self.pr_params(repo, id),
            Some(update),
            Some(&GIT_PULL_REQUEST),
            false,
        )
        .await
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(Fail::wrapper(format!("Failed to update pull request {id}")))
    }

    pub async fn create_thread(&self, repo: &str, id: i64, thread: Value) -> Res<Value> {
        let api = self.git().await?;
        api.json(
            "git.createThread",
            self.pr_params(repo, id),
            Some(thread),
            Some(&GIT_THREAD),
            false,
        )
        .await
        .map(|v| v.unwrap_or(Value::Null))
        .map_err(Fail::wrapper(format!("Failed to create thread on PR {id}")))
    }

    pub async fn get_threads(&self, repo: &str, id: i64) -> Res<Vec<Value>> {
        let api = self.git().await?;
        api.json("git.getThreads", self.pr_params(repo, id), None, Some(&GIT_THREAD), true)
            .await
            .map(list)
            .map_err(Fail::wrapper(format!("Failed to get threads for PR {id}")))
    }

    pub async fn update_thread(
        &self,
        repo: &str,
        id: i64,
        thread_id: i64,
        update: Value,
    ) -> Res<Value> {
        let api = self.git().await?;
        let mut params = self.pr_params(repo, id);
        params["threadId"] = json!(thread_id);
        api.json("git.updateThread", params, Some(update), Some(&GIT_THREAD), false)
            .await
            .map(|v| v.unwrap_or(Value::Null))
            .map_err(Fail::wrapper(format!("Failed to update thread {thread_id} on PR {id}")))
    }

    pub async fn create_comment(
        &self,
        repo: &str,
        id: i64,
        thread_id: i64,
        comment: Value,
    ) -> Res<Value> {
        let api = self.git().await?;
        let mut params = self.pr_params(repo, id);
        params["threadId"] = json!(thread_id);
        api.json("git.createComment", params, Some(comment), None, false)
            .await
            .map(|v| v.unwrap_or(Value::Null))
            .map_err(Fail::wrapper(format!("Failed to reply on thread {thread_id} of PR {id}")))
    }

    async fn put_reviewer(
        &self,
        repo: &str,
        id: i64,
        reviewer_id: &str,
        body: Value,
        failure: String,
    ) -> Res<Value> {
        let api = self.git().await?;
        let mut params = self.pr_params(repo, id);
        params["reviewerId"] = json!(reviewer_id);
        api.json("git.createPullRequestReviewer", params, Some(body), None, false)
            .await
            .map(|v| v.unwrap_or(Value::Null))
            .map_err(Fail::wrapper(failure))
    }

    pub async fn set_reviewer_vote(
        &self,
        repo: &str,
        id: i64,
        reviewer_id: &str,
        vote: i64,
    ) -> Res<Value> {
        self.put_reviewer(
            repo,
            id,
            reviewer_id,
            json!({"vote": vote}),
            format!("Failed to vote on PR {id}"),
        )
        .await
    }

    pub async fn set_reviewer_required(
        &self,
        repo: &str,
        id: i64,
        reviewer_id: &str,
        is_required: bool,
        vote: i64,
    ) -> Res<Value> {
        let body = json!({"vote": vote, "isRequired": is_required});
        self.put_reviewer(
            repo,
            id,
            reviewer_id,
            body,
            format!("Failed to update a reviewer on PR {id}"),
        )
        .await
    }

    pub async fn add_reviewers(
        &self,
        repo: &str,
        id: i64,
        reviewers: Vec<Value>,
    ) -> Res<Vec<Value>> {
        let api = self.git().await?;
        api.json(
            "git.createPullRequestReviewers",
            self.pr_params(repo, id),
            Some(Value::Array(reviewers)),
            None,
            true,
        )
        .await
        .map(list)
        .map_err(Fail::wrapper(format!("Failed to add reviewers to PR {id}")))
    }

    pub async fn get_reviewers(&self, repo: &str, id: i64) -> Res<Vec<Value>> {
        let api = self.git().await?;
        api.json("git.getPullRequestReviewers", self.pr_params(repo, id), None, None, true)
            .await
            .map(list)
            .map_err(Fail::wrapper(format!("Failed to get reviewers for PR {id}")))
    }

    pub async fn get_build_timeline(&self, build_id: i64) -> Res<Option<Value>> {
        let api = self.build().await?;
        let params = json!({"project": self.proj(), "buildId": build_id});
        api.json("build.getBuildTimeline", params, None, None, false).await
    }

    pub async fn get_build_log_lines(&self, build_id: i64, log_id: i64) -> Res<Vec<String>> {
        let api = self.build().await?;
        let params = json!({"project": self.proj(), "buildId": build_id, "logId": log_id});
        let lines = api.json("build.getBuildLogLines", params, None, None, true).await?;
        Ok(list(lines).into_iter().filter_map(|line| line.as_str().map(str::to_string)).collect())
    }

    /// Best effort: any failure is an empty list; only cancellation is an error.
    pub async fn get_policy_evaluations(
        &self,
        project_id: &str,
        id: i64,
        cancel: Cancel<'_>,
    ) -> Res<Vec<Value>> {
        check(cancel)?;
        let read = async {
            let api =
                self.policy.get_or_try_init(|| self.connection.area(POLICY_AREA_ID)).await?.clone();
            check(cancel)?;
            let project = self.project.clone().unwrap_or_else(|| project_id.to_string());
            let params = json!({
                "project": project,
                "artifactId": format!("vstfs:///CodeReview/CodeReviewId/{project_id}/{id}"),
            });
            api.json("policy.getPolicyEvaluations", params, None, None, true).await
        };
        match read.await {
            Ok(result) => Ok(list(result)),
            Err(Fail::Aborted) => Err(Fail::Aborted),
            Err(_) => {
                check(cancel)?;
                Ok(Vec::new())
            }
        }
    }

    pub async fn get_pull_request_iterations(
        &self,
        repo: &str,
        id: i64,
        strict: bool,
        cancel: Cancel<'_>,
    ) -> Res<Vec<Value>> {
        check(cancel)?;
        let api = self.git().await?;
        check(cancel)?;
        let mut params = self.pr_params(repo, id);
        params["includeCommits"] = json!(false);
        let result = api
            .json("git.getPullRequestIterations", params, None, Some(&GIT_ITERATION), true)
            .await;
        let failure = match result {
            Ok(Some(value)) if !value.is_null() => return Ok(list(Some(value))),
            Ok(_) if !strict => return Ok(Vec::new()),
            Ok(_) => Fail::plain("PR iterations are unavailable"),
            Err(e) => e,
        };
        check(cancel)?;
        if strict {
            return Err(failure);
        }
        Err(Fail::Wrapped {
            message: format!("Failed to get iterations for PR {id}: {}", failure.text()),
            cause: None,
        })
    }

    pub async fn get_pull_request_iteration_changes(
        &self,
        repo: &str,
        id: i64,
        iteration_id: i64,
        top: Option<usize>,
        skip: Option<usize>,
    ) -> Res<Value> {
        let api = self.git().await?;
        let mut params = self.pr_params(repo, id);
        params["iterationId"] = json!(iteration_id);
        params["$top"] = json!(top);
        params["$skip"] = json!(skip);
        match api
            .json(
                "git.getPullRequestIterationChanges",
                params,
                None,
                Some(&GIT_ITERATION_CHANGES),
                false,
            )
            .await
        {
            Ok(Some(value)) if !value.is_null() => Ok(value),
            Ok(_) => Ok(json!({"changeEntries": []})),
            Err(e) => Err(Fail::Wrapped {
                message: format!(
                    "Failed to get iteration changes for PR {id}, iteration {iteration_id}: {}",
                    e.text()
                ),
                cause: None,
            }),
        }
    }

    pub async fn get_ref_tip(&self, repo: &str, reference: &str) -> Res<String> {
        let api = self.git().await?;
        let filter = reference.strip_prefix("refs/").unwrap_or(reference);
        let params = json!({"project": self.proj(), "repositoryId": repo, "filter": filter});
        let refs = api.json("git.getRefs", params, None, Some(&GIT_REF), true).await?;
        list(refs)
            .iter()
            .find(|candidate| get_str(candidate, "name") == Some(reference))
            .and_then(|found| get_str(found, "objectId"))
            .filter(|tip| !tip.is_empty())
            .map(str::to_string)
            .ok_or_else(|| Fail::Wrapped {
                message: "PR branch tip is unavailable".into(),
                cause: None,
            })
    }

    /// The pull requests that merged `sha` or whose merge commit it is (Azure
    /// DevOps finds open ones only by their merge commit), each once.
    pub async fn get_pull_requests_for_commit(&self, repo: &str, sha: &str) -> Res<Vec<Value>> {
        let api = self.git().await?;
        let body = json!({"queries": [
            {"type": "commit", "items": [sha]},
            {"type": "lastMergeCommit", "items": [sha]},
        ]});
        let answer = api
            .json("git.getPullRequestQuery", self.repo_params(repo), Some(body), None, false)
            .await
            .map_err(Fail::wrapper(format!("Failed to find pull requests for commit {sha}")))?
            .unwrap_or(Value::Null);
        Ok(pull_requests_in_query(&answer))
    }

    pub async fn get_pull_request_commits(&self, repo: &str, id: i64) -> Res<Vec<Value>> {
        let api = self.git().await?;
        api.json(
            "git.getPullRequestCommits",
            self.pr_params(repo, id),
            None,
            Some(&GIT_COMMIT_REF),
            true,
        )
        .await
        .map(list)
        .map_err(Fail::wrapper(format!("Failed to get commits for PR {id}")))
    }

    pub async fn get_pull_request_statuses(
        &self,
        repo: &str,
        id: i64,
        strict: bool,
        cancel: Cancel<'_>,
    ) -> Res<Vec<Value>> {
        check(cancel)?;
        let api = self.git().await?;
        check(cancel)?;
        let result = api
            .json(
                "git.getPullRequestStatuses",
                self.pr_params(repo, id),
                None,
                Some(&GIT_PULL_REQUEST_STATUS),
                true,
            )
            .await;
        let failure = match result {
            Ok(Some(value)) if !value.is_null() => return Ok(list(Some(value))),
            Ok(_) if !strict => return Ok(Vec::new()),
            Ok(_) => Fail::plain("PR statuses are unavailable"),
            Err(e) => e,
        };
        check(cancel)?;
        if strict {
            Err(failure)
        } else {
            Ok(Vec::new())
        }
    }

    pub async fn get_commit_statuses(
        &self,
        repo: &str,
        commit_id: &str,
        strict: bool,
        cancel: Cancel<'_>,
    ) -> Res<Vec<Value>> {
        check(cancel)?;
        let api = self.git().await?;
        check(cancel)?;
        const PAGE_SIZE: usize = 1000;
        let read = async {
            let mut statuses = Vec::new();
            loop {
                check(cancel)?;
                let params = json!({
                    "project": self.proj(), "commitId": commit_id, "repositoryId": repo,
                    "top": strict.then_some(PAGE_SIZE), "skip": strict.then_some(statuses.len()),
                    "latestOnly": true,
                });
                let result =
                    api.json("git.getStatuses", params, None, Some(&GIT_STATUS), true).await?;
                check(cancel)?;
                let result = match result {
                    Some(value) if !value.is_null() => Some(list(Some(value))),
                    _ if strict => return Err(Fail::plain("Commit statuses are unavailable")),
                    _ => None,
                };
                let page = result.as_ref().map_or(0, Vec::len);
                statuses.extend(result.unwrap_or_default());
                if !strict || page < PAGE_SIZE {
                    return Ok(statuses);
                }
            }
        };
        match read.await {
            Err(Fail::Aborted) => Err(Fail::Aborted),
            Err(e) if strict => Err(e),
            Err(_) => Ok(Vec::new()),
            Ok(statuses) => Ok(statuses),
        }
    }

    fn item_params(&self, repo: &str, path: &str, commit_id: &str) -> Value {
        json!({
            "project": self.proj(), "repositoryId": repo, "path": path,
            "includeContentMetadata": false, "latestProcessedChange": false, "download": false,
            "versionDescriptor": {"version": commit_id, "versionType": 2},
        })
    }

    pub async fn get_file_content(
        &self,
        repo: &str,
        path: &str,
        commit_id: &str,
        strict: bool,
    ) -> Res<String> {
        let api = self.git().await?;
        match api.raw("git.getItemText", self.item_params(repo, path, commit_id)).await {
            Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
            Err(e) if strict => Err(e),
            Err(_) => Ok(String::new()),
        }
    }

    pub async fn get_file_bytes(&self, repo: &str, path: &str, commit_id: &str) -> Res<Vec<u8>> {
        let api = self.git().await?;
        api.raw("git.getItemContent", self.item_params(repo, path, commit_id)).await
    }
}

/// The pull requests in a pull request query's answer: `results` holds one map
/// per query, from each commit to its pull requests. Each once, in order.
pub(crate) fn pull_requests_in_query(answer: &Value) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    for result in answer.get("results").and_then(Value::as_array).into_iter().flatten() {
        for prs in result.as_object().into_iter().flat_map(|m| m.values()) {
            for pr in prs.as_array().into_iter().flatten() {
                let id = pr.get("pullRequestId").and_then(Value::as_i64);
                if id.is_none_or(|id| seen.insert(id)) {
                    let typed = format_response(Some(pr.clone()), Some(&GIT_PULL_REQUEST), false);
                    found.push(typed.unwrap_or_else(|| pr.clone()));
                }
            }
        }
    }
    found
}
