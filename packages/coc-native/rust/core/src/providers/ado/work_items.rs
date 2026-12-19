//! `workitems-service.ts` and `ado-work-items-adapter.ts`: Azure DevOps work
//! items behind [`WorkItemsService`].

use serde_json::{json, Value};
use tokio::sync::OnceCell;

use crate::providers::error::ProviderResult;
use crate::providers::service::WorkItemsService;
use crate::providers::types::*;
use crate::providers::util::{epoch_iso, iso};
use crate::providers::ProviderError;

use super::adapter::map_identity;
use super::contracts::*;
use super::rest::*;
use std::sync::Arc;

const MAX_BULK_IDS: usize = 200;

pub struct AdoWorkItems {
    connection: Connection,
    client: OnceCell<Arc<AreaApi>>,
}

fn id_number(id: &Id) -> Value {
    match id.as_number() {
        Some(n) => json!(n),
        None => Value::Null,
    }
}

fn document(fields: Vec<(&str, Value)>) -> Value {
    Value::Array(
        fields
            .into_iter()
            .map(|(key, value)| json!({"op": "add", "path": format!("/fields/{key}"), "value": value}))
            .collect(),
    )
}

fn missing(what: &str) -> ProviderError {
    ProviderError::other(format!("Cannot read properties of null (reading '{what}')"))
}

impl AdoWorkItems {
    pub fn new(org_url: &str, token: String) -> Result<Self, ProviderError> {
        let connection = Connection::new(org_url, &token).map_err(ProviderError::other)?;
        Ok(AdoWorkItems { connection, client: OnceCell::new() })
    }

    async fn client(&self) -> Res<Arc<AreaApi>> {
        self.client
            .get_or_try_init(|| async {
                self.connection
                    .area(WIT_AREA_ID)
                    .await
                    .map_err(Fail::wrapper("Failed to get WorkItemTracking API client"))
            })
            .await
            .cloned()
    }

    async fn fetch_one(&self, id: &Id, project: Option<&str>) -> Res<Value> {
        let api = self.client().await?;
        let n = id_number(id);
        let params = json!({"project": project, "id": n});
        let wrap = Fail::wrapper(format!("Failed to get work item {}", n_text(&n)));
        api.json("wit.getWorkItem", params, None, None, false)
            .await
            .map(|v| v.unwrap_or(Value::Null))
            .map_err(wrap)
    }

    async fn fetch_many(&self, ids: &[Value], project: Option<&str>) -> Res<Vec<Value>> {
        if ids.len() > MAX_BULK_IDS {
            return Err(Fail::Wrapped {
                message: format!(
                    "Cannot fetch more than {MAX_BULK_IDS} work items at once (got {}). Chunk the IDs before calling this method.",
                    ids.len()
                ),
                cause: None,
            });
        }
        let api = self.client().await?;
        let joined = ids.iter().map(n_text).collect::<Vec<_>>();
        let params = json!({"project": project, "ids": joined.join(",")});
        api.json("wit.getWorkItems", params, None, None, true)
            .await
            .map(|v| match v {
                Some(Value::Array(items)) => items,
                _ => Vec::new(),
            })
            .map_err(Fail::wrapper(format!("Failed to get work items [{}]", joined.join(", "))))
    }
}

fn n_text(value: &Value) -> String {
    match value {
        Value::Null => "NaN".to_string(),
        other => other.to_string(),
    }
}

/// `new Date(value)` or `None` when it is absent or not a date.
fn date(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).and_then(iso)
}

pub fn map_work_item(wi: &Value, project_id: Option<&str>) -> WorkItem {
    let empty = json!({});
    let fields = get(wi, "fields").unwrap_or(&empty);
    let text = |key: &str| get_str(fields, key).unwrap_or("").to_string();
    let truthy = |key: &str| {
        get(fields, key).filter(|v| !matches!(v, Value::Bool(false)) && v.as_str() != Some(""))
    };
    WorkItem {
        id: Id::Num(get_i64(wi, "id").unwrap_or(0)),
        title: text("System.Title"),
        kind: text("System.WorkItemType"),
        state: text("System.State"),
        assignees: truthy("System.AssignedTo")
            .map(|a| vec![map_identity(Some(a))])
            .unwrap_or_default(),
        author: map_identity(get(fields, "System.CreatedBy")),
        description: text("System.Description"),
        priority: get_i64(fields, "Microsoft.VSTS.Common.Priority"),
        labels: Vec::new(),
        created_at: date(truthy("System.CreatedDate")).unwrap_or_else(epoch_iso),
        updated_at: date(truthy("System.ChangedDate")).unwrap_or_else(epoch_iso),
        closed_at: date(truthy("Microsoft.VSTS.Common.ClosedDate")),
        url: get_path(wi, &["_links", "html", "href"])
            .or_else(|| get(wi, "url"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        repository_id: None,
        project_id: get_str(fields, "System.TeamProject")
            .map(str::to_string)
            .or(project_id.map(str::to_string)),
        raw: Some(wi.clone()),
    }
}

fn map_comment(c: &Value) -> Comment {
    Comment {
        id: Id::Num(get_i64(c, "id").unwrap_or(0)),
        author: map_identity(get(c, "createdBy")),
        body: get_str(c, "text").unwrap_or("").to_string(),
        created_at: date(get(c, "createdDate")).unwrap_or_else(epoch_iso),
        updated_at: date(get(c, "modifiedDate")),
        url: get_str(c, "url").map(str::to_string),
    }
}

fn single(value: Value, project: Option<&str>) -> ProviderResult<WorkItem> {
    if value.is_null() {
        return Err(missing("fields"));
    }
    Ok(map_work_item(&value, project))
}

impl WorkItemsService for AdoWorkItems {
    async fn get_work_item(&self, id: &Id, project_id: Option<&str>) -> ProviderResult<WorkItem> {
        single(self.fetch_one(id, project_id).await?, project_id)
    }

    async fn get_work_items(
        &self,
        ids: &[Id],
        project_id: Option<&str>,
    ) -> ProviderResult<Vec<WorkItem>> {
        let numbers: Vec<Value> = ids.iter().map(id_number).collect();
        let items = self.fetch_many(&numbers, project_id).await?;
        Ok(items.iter().map(|wi| map_work_item(wi, project_id)).collect())
    }

    async fn create_work_item(
        &self,
        project_id: &str,
        work_item_type: &str,
        input: &CreateWorkItemInput,
    ) -> ProviderResult<WorkItem> {
        let mut fields = vec![("System.Title", json!(input.title))];
        if let Some(description) = &input.description {
            fields.push(("System.Description", json!(description)));
        }
        if let Some(priority) = input.priority {
            fields.push(("Microsoft.VSTS.Common.Priority", json!(priority)));
        }
        let api = self.client().await?;
        let params = json!({"project": project_id, "type": work_item_type});
        let created = api
            .json("wit.createWorkItem", params, Some(document(fields)), None, false)
            .await
            .map_err(Fail::wrapper(format!("Failed to create {work_item_type} in {project_id}")))?;
        single(created.unwrap_or(Value::Null), Some(project_id))
    }

    async fn update_work_item(
        &self,
        id: &Id,
        update: &UpdateWorkItemInput,
        project_id: Option<&str>,
    ) -> ProviderResult<WorkItem> {
        let mut fields = Vec::new();
        if let Some(title) = &update.title {
            fields.push(("System.Title", json!(title)));
        }
        if let Some(description) = &update.description {
            fields.push(("System.Description", json!(description)));
        }
        if let Some(state) = &update.state {
            fields.push(("System.State", json!(state)));
        }
        if let Some(priority) = update.priority {
            fields.push(("Microsoft.VSTS.Common.Priority", json!(priority)));
        }
        let api = self.client().await?;
        let n = id_number(id);
        let params = json!({"project": project_id, "id": n});
        let updated = api
            .json("wit.updateWorkItem", params, Some(document(fields)), None, false)
            .await
            .map_err(Fail::wrapper(format!("Failed to update work item {}", n_text(&n))))?;
        single(updated.unwrap_or(Value::Null), project_id)
    }

    async fn search_work_items(
        &self,
        query: &str,
        project_id: Option<&str>,
        top: Option<usize>,
    ) -> ProviderResult<Vec<WorkItem>> {
        let api = self.client().await?;
        let project = project_id.filter(|p| !p.is_empty());
        let params = json!({"project": project, "team": Value::Null, "$top": top});
        let result = api
            .json(
                "wit.queryByWiql",
                params,
                Some(json!({"query": query})),
                Some(&WIQL_RESULT),
                false,
            )
            .await
            .map_err(Fail::wrapper("Failed to execute WIQL query"))?
            .ok_or_else(|| missing("workItems"))?;
        let ids: Vec<Value> = get(&result, "workItems")
            .and_then(Value::as_array)
            .map(|refs| refs.iter().filter_map(|r| get(r, "id").cloned()).collect())
            .unwrap_or_default();
        let mut items = Vec::new();
        for chunk in ids.chunks(MAX_BULK_IDS) {
            items.extend(self.fetch_many(chunk, project_id).await?);
        }
        Ok(items.iter().map(|wi| map_work_item(wi, project_id)).collect())
    }

    async fn get_comments(
        &self,
        work_item_id: &Id,
        project_id: Option<&str>,
    ) -> ProviderResult<Vec<Comment>> {
        let api = self.client().await?;
        let n = id_number(work_item_id);
        let params = json!({"project": project_id.unwrap_or(""), "workItemId": n});
        let list = api
            .json("wit.getComments", params, None, Some(&WIT_COMMENT_LIST), false)
            .await
            .map_err(Fail::wrapper(format!("Failed to get comments for work item {}", n_text(&n))))?
            .ok_or_else(|| missing("comments"))?;
        Ok(get(&list, "comments")
            .and_then(Value::as_array)
            .map(|comments| comments.iter().map(map_comment).collect())
            .unwrap_or_default())
    }

    async fn add_comment(
        &self,
        work_item_id: &Id,
        body: &str,
        project_id: Option<&str>,
    ) -> ProviderResult<Comment> {
        let api = self.client().await?;
        let n = id_number(work_item_id);
        let params = json!({"project": project_id.unwrap_or(""), "workItemId": n});
        let comment = api
            .json("wit.addComment", params, Some(json!({"text": body})), Some(&WIT_COMMENT), false)
            .await
            .map_err(Fail::wrapper(format!("Failed to add comment to work item {}", n_text(&n))))?
            .ok_or_else(|| missing("id"))?;
        Ok(map_comment(&comment))
    }
}
