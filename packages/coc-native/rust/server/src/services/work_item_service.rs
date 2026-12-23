//! `coc.v1.WorkItemService` reads answered by this front: `ListWorkItems` and
//! `GetWorkItem`, over the My Work notes (`Action Items.md`, `Follow Ups.md`).
//!
//! The notes are parsed by `coc_native_core::workspaces::my_work`, the code
//! the Node server runs through the addon; the rest follows coc's
//! `server/rpc/work-item-service.ts`. The files are read again on every call.
//! The methods that change a note stay in Node, which also writes these files
//! for the note editor. The `data-dir` query's answer is the one thing kept
//! between calls, because the data folder can't change while Node runs.

use std::sync::{Arc, OnceLock};

use coc_api::v1::{
    GetWorkItemRequest, GetWorkItemResponse, ListWorkItemsRequest, ListWorkItemsResponse, WorkItem,
    WorkItemStatus, WorkItemType,
};
use coc_api_core::paging;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::workspaces::my_work;
use serde_json::json;

use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::rpc::{query, Upstream};

pub const SERVICE: &str = "WorkItemService";
pub const LIST: &str = "coc.v1.WorkItemService/ListWorkItems";
pub const GET: &str = "coc.v1.WorkItemService/GetWorkItem";

/// The only repo id that has work items.
const MY_WORK: &str = "my_work";
/// The default page size, and the largest.
const PAGE_SIZE: u64 = 200;
/// Node's query for its data directory (`server/front-events.ts`).
const DATA_DIR_QUERY: &str = "data-dir";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let service = Service { node: context.node.clone(), data_dir: Arc::default() };
    let of = service.clone();
    registry.register_unary(LIST, move |request: ListWorkItemsRequest| {
        let service = of.clone();
        async move { list(service.items(&request.repo_id).await?, &request) }
    });
    registry.register_unary(GET, move |request: GetWorkItemRequest| {
        let service = service.clone();
        async move { get(service.items(&request.repo_id).await?, &request.id) }
    });
}

#[derive(Clone)]
struct Service {
    node: Upstream,
    /// Kept once Node has said it: it can't change while Node runs, and this
    /// process ends with Node.
    data_dir: Arc<OnceLock<String>>,
}

impl Service {
    async fn data_dir(&self) -> Result<String, Answer> {
        if let Some(data_dir) = self.data_dir.get() {
            return Ok(data_dir.clone());
        }
        let answer = query(&self.node, DATA_DIR_QUERY, &json!({})).await;
        let answer = answer.map_err(|error| node_query_failed("asking Node for the data folder", error))?;
        let data_dir = answer["dataDir"].as_str().filter(|dir| !dir.is_empty());
        let data_dir = data_dir.ok_or(Answer::Decline)?;
        Ok(self.data_dir.get_or_init(|| data_dir.to_owned()).clone())
    }

    /// Every item of `repo_id`: action items, then follow-ups.
    async fn items(&self, repo_id: &str) -> Result<Vec<WorkItem>, Answer> {
        if repo_id != MY_WORK {
            let named = if repo_id.is_empty() { "an empty repo id" } else { repo_id };
            return Err(ConnectError::new(
                Code::NotFound,
                format!("no work items for {named}: only \"{MY_WORK}\" has them"),
            )
            .into());
        }
        let data_dir = self.data_dir().await?;
        let read = tokio::task::spawn_blocking(move || my_work::list(&data_dir)).await;
        let tasks = read
            .map_err(|error| failed("reading My Work", error))?
            .map_err(|error| failed("reading My Work", format!("{error:?}")))?;
        let lists = [tasks.prop("actionItems"), tasks.prop("followUps")];
        Ok(lists.iter().flat_map(tasks_of).map(work_item).collect())
    }
}

fn tasks_of(list: &Js) -> &[Js] {
    match list {
        Js::Arr(tasks) => tasks,
        _ => &[],
    }
}

/// One checkbox line as a work item (`myWorkItem`).
fn work_item(task: &Js) -> WorkItem {
    let text = |key: &str| match task.get(key) {
        Some(Js::Str(text)) => text.clone(),
        _ => String::new(),
    };
    let done = task.prop("checked").truthy();
    WorkItem {
        id: text("id"),
        repo_id: MY_WORK.to_owned(),
        title: text("text"),
        r#type: WorkItemType::Task.into(),
        status: if done { WorkItemStatus::Done } else { WorkItemStatus::Created }.into(),
        tags: tasks_of(&task.prop("tags")).iter().map(Js::js_string).collect(),
        created_at: format!("{}T00:00:00Z", text("addedAt")).parse().ok(),
        external_url: text("sourceUrl"),
        due: text("due"),
        person: text("person"),
        archived: false,
    }
}

fn invalid(message: &str) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

fn list(
    mut items: Vec<WorkItem>,
    request: &ListWorkItemsRequest,
) -> Result<ListWorkItemsResponse, Answer> {
    if !request.statuses.is_empty() {
        items.retain(|item| request.statuses.contains(&item.status));
    }
    let wanted = js_trim(&request.query).to_lowercase();
    if !wanted.is_empty() {
        items.retain(|item| item.title.to_lowercase().contains(&wanted));
    }
    let offset = paging::parse_offset_token(&request.page_token.clone().into_bytes())
        .ok_or_else(|| invalid("bad page_token"))?;
    let size = u64::try_from(request.page_size).unwrap_or(0);
    let size = paging::page_size(size, PAGE_SIZE, PAGE_SIZE);
    let total = items.len();
    let page = paging::offset_page(total as u64, offset, size);
    Ok(ListWorkItemsResponse {
        work_items: items.drain(page.start as usize..page.end as usize).collect(),
        next_page_token: if page.more { page.end.to_string() } else { String::new() },
        total: i32::try_from(total).unwrap_or(i32::MAX),
    })
}

fn get(items: Vec<WorkItem>, id: &str) -> Result<GetWorkItemResponse, Answer> {
    // Node looks at the id only once there is an item to compare it with.
    if id.is_empty() && !items.is_empty() {
        return Err(invalid("id is required"));
    }
    match items.into_iter().find(|item| item.id == id) {
        Some(item) => Ok(GetWorkItemResponse { work_item: Some(item) }),
        None => Err(ConnectError::new(Code::NotFound, format!("Task not found: {id}")).into()),
    }
}
