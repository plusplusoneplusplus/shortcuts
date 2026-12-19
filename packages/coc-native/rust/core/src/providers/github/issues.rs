//! GitHub Issues as `WorkItemsService`: the Rust form of
//! `github-issues-adapter.ts`.

use serde_json::Value;

use super::pull_requests::{date, GitHubConfig};
use super::rest::{array_of, fi64, field, fstr, id_string, jnum, jstr, jstrs, obj, Api};
use crate::github::{GitHubClient, Json};
use crate::providers::error::ProviderResult;
use crate::providers::service::WorkItemsService;
use crate::providers::types::*;
use crate::providers::util::iso;

fn map_user(user: Option<&Value>) -> Identity {
    let user = user.filter(|u| u.is_object());
    let get = |k: &str| user.and_then(|u| fstr(u, k));
    Identity {
        id: user.and_then(|u| field(u, "id")).and_then(id_string).unwrap_or_default(),
        display_name: get("name").or_else(|| get("login")).unwrap_or("").to_string(),
        login: None,
        email: get("email").map(str::to_string),
        avatar_url: get("avatar_url").map(str::to_string),
    }
}

fn map_issue(issue: &Value, owner: &str, repo: &str) -> WorkItem {
    WorkItem {
        id: Id::Num(fi64(issue, "id").unwrap_or(0)),
        title: fstr(issue, "title").unwrap_or("").to_string(),
        kind: "Issue".to_string(),
        state: fstr(issue, "state").unwrap_or("").to_string(),
        assignees: array_of(issue, "assignees").iter().map(|u| map_user(Some(u))).collect(),
        author: map_user(issue.get("user")),
        description: fstr(issue, "body").unwrap_or("").to_string(),
        priority: None,
        labels: array_of(issue, "labels")
            .iter()
            .map(|l| fstr(l, "name").unwrap_or("").to_string())
            .collect(),
        created_at: date(issue, "created_at"),
        updated_at: date(issue, "updated_at"),
        closed_at: fstr(issue, "closed_at").filter(|s| !s.is_empty()).and_then(iso),
        url: fstr(issue, "html_url").unwrap_or("").to_string(),
        repository_id: Some(format!("{owner}/{repo}")),
        project_id: None,
        raw: Some(issue.clone()),
    }
}

fn map_comment(c: &Value) -> Comment {
    Comment {
        id: Id::Num(fi64(c, "id").unwrap_or(0)),
        author: map_user(c.get("user")),
        body: fstr(c, "body").unwrap_or("").to_string(),
        created_at: date(c, "created_at"),
        updated_at: Some(date(c, "updated_at")),
        url: fstr(c, "html_url").map(str::to_string),
    }
}

/// `Promise.all` over a dynamic list: every future runs together, results
/// keep input order, and the first failure (by completion) is returned.
async fn join_all<T>(
    futures: Vec<impl std::future::Future<Output = ProviderResult<T>>>,
) -> ProviderResult<Vec<T>> {
    let mut slots: Vec<Option<std::pin::Pin<Box<_>>>> =
        futures.into_iter().map(|f| Some(Box::pin(f))).collect();
    let mut results: Vec<Option<T>> = (0..slots.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut pending = false;
        for (slot, result) in slots.iter_mut().zip(results.iter_mut()) {
            if let Some(future) = slot {
                match future.as_mut().poll(cx) {
                    std::task::Poll::Ready(Ok(value)) => {
                        *result = Some(value);
                        *slot = None;
                    }
                    std::task::Poll::Ready(Err(error)) => return std::task::Poll::Ready(Err(error)),
                    std::task::Poll::Pending => pending = true,
                }
            }
        }
        if pending {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(Ok(()))
        }
    })
    .await?;
    Ok(results.into_iter().flatten().collect())
}

/// GitHub Issues treated as work items over the REST API.
pub struct GitHubIssues {
    api: Api,
    owner: String,
    repo: String,
}

impl GitHubIssues {
    pub fn new(config: GitHubConfig) -> ProviderResult<Self> {
        let api = Api::new(config.client_options())?;
        Ok(Self { api, owner: config.owner, repo: config.repo })
    }

    pub fn with_client(client: GitHubClient, owner: &str, repo: &str) -> Self {
        Self {
            api: Api::from_client(client),
            owner: owner.to_string(),
            repo: repo.to_string(),
        }
    }

    fn params(&self, rest: Vec<(&str, Option<Json>)>) -> Json {
        let mut entries = vec![
            ("owner".to_string(), jstr(&self.owner)),
            ("repo".to_string(), jstr(&self.repo)),
        ];
        if let Json::Obj(more) = obj(rest) {
            entries.extend(more);
        }
        Json::Obj(entries)
    }

    fn number(id: &Id) -> Json {
        Json::Num(id.as_number().map(|n| n as f64).unwrap_or(f64::NAN))
    }
}

impl WorkItemsService for GitHubIssues {
    async fn get_work_item(&self, id: &Id, _project_id: Option<&str>) -> ProviderResult<WorkItem> {
        let data = self
            .api
            .json("issues.get", self.params(vec![("issue_number", Some(Self::number(id)))]))
            .await?;
        Ok(map_issue(&data, &self.owner, &self.repo))
    }

    async fn get_work_items(
        &self,
        ids: &[Id],
        _project_id: Option<&str>,
    ) -> ProviderResult<Vec<WorkItem>> {
        join_all(ids.iter().map(|id| self.get_work_item(id, None)).collect()).await
    }

    async fn create_work_item(
        &self,
        _project_id: &str,
        _work_item_type: &str,
        input: &CreateWorkItemInput,
    ) -> ProviderResult<WorkItem> {
        let data = self
            .api
            .json(
                "issues.create",
                self.params(vec![
                    ("title", Some(jstr(&input.title))),
                    ("body", input.description.as_deref().map(jstr)),
                    ("assignees", Some(jstrs(input.assignee_ids.as_deref().unwrap_or(&[])))),
                    ("labels", Some(jstrs(input.labels.as_deref().unwrap_or(&[])))),
                ]),
            )
            .await?;
        Ok(map_issue(&data, &self.owner, &self.repo))
    }

    async fn update_work_item(
        &self,
        id: &Id,
        update: &UpdateWorkItemInput,
        _project_id: Option<&str>,
    ) -> ProviderResult<WorkItem> {
        let state = match update.state.as_deref() {
            Some("closed") => Some("closed"),
            Some("open") => Some("open"),
            _ => None,
        };
        let data = self
            .api
            .json(
                "issues.update",
                self.params(vec![
                    ("issue_number", Some(Self::number(id))),
                    ("title", update.title.as_deref().map(jstr)),
                    ("body", update.description.as_deref().map(jstr)),
                    ("state", state.map(jstr)),
                    ("assignees", Some(jstrs(update.assignee_ids.as_deref().unwrap_or(&[])))),
                    ("labels", Some(jstrs(update.labels.as_deref().unwrap_or(&[])))),
                ]),
            )
            .await?;
        Ok(map_issue(&data, &self.owner, &self.repo))
    }

    async fn search_work_items(
        &self,
        query: &str,
        _project_id: Option<&str>,
        top: Option<usize>,
    ) -> ProviderResult<Vec<WorkItem>> {
        let q = format!("{query} repo:{}/{} is:issue", self.owner, self.repo);
        let data = self
            .api
            .json(
                "search.issuesAndPullRequests",
                obj(vec![
                    ("q", Some(jstr(&q))),
                    ("per_page", Some(jnum(top.unwrap_or(30) as i64))),
                ]),
            )
            .await?;
        Ok(array_of(&data, "items").iter().map(|i| map_issue(i, &self.owner, &self.repo)).collect())
    }

    async fn get_comments(
        &self,
        work_item_id: &Id,
        _project_id: Option<&str>,
    ) -> ProviderResult<Vec<Comment>> {
        let data = self
            .api
            .json(
                "issues.listComments",
                self.params(vec![("issue_number", Some(Self::number(work_item_id)))]),
            )
            .await?;
        Ok(data.as_array().map(Vec::as_slice).unwrap_or(&[]).iter().map(map_comment).collect())
    }

    async fn add_comment(
        &self,
        work_item_id: &Id,
        body: &str,
        _project_id: Option<&str>,
    ) -> ProviderResult<Comment> {
        let data = self
            .api
            .json(
                "issues.createComment",
                self.params(vec![
                    ("issue_number", Some(Self::number(work_item_id))),
                    ("body", Some(jstr(body))),
                ]),
            )
            .await?;
        Ok(map_comment(&data))
    }
}
