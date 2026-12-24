//! `coc.v1.WorkItemService` answered by this front, over the My Work notes
//! (`Action Items.md`, `Follow Ups.md`).
//!
//! The notes are read and changed by `coc_native_core::workspaces::my_work`, the
//! code the Node server runs through the addon; the rest follows coc's
//! `server/rpc/work-item-service.ts`. The files are read again on every call,
//! since Node writes them too, for the note editor. The `data-dir` query's
//! answer is the one thing kept between calls, because the data folder can't
//! change while Node runs.

use std::sync::{Arc, OnceLock};

use coc_api::v1::{
    CreateWorkItemRequest, CreateWorkItemResponse, GetWorkItemRequest, GetWorkItemResponse,
    ListWorkItemsRequest, ListWorkItemsResponse, UpdateWorkItemRequest, UpdateWorkItemResponse,
    WorkItem, WorkItemStatus, WorkItemType,
};
use coc_api_core::paging;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::workspaces::my_work;
use serde_json::json;

use super::chat_list::checked;
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::rpc::{query, Upstream};

pub const SERVICE: &str = "WorkItemService";
pub const LIST: &str = "coc.v1.WorkItemService/ListWorkItems";
pub const GET: &str = "coc.v1.WorkItemService/GetWorkItem";

/// The only repo id that has work items.
pub(crate) const MY_WORK: &str = "my_work";
/// Fields UpdateWorkItem may write.
const UPDATABLE: [&str; 4] = ["title", "status", "due", "archived"];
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
    let of = service.clone();
    registry.register_unary(GET, move |request: GetWorkItemRequest| {
        let service = of.clone();
        async move { get(service.items(&request.repo_id).await?, &request.id) }
    });
    let of = service.clone();
    registry.register_unary("coc.v1.WorkItemService/CreateWorkItem", move |request| {
        create(of.clone(), request)
    });
    registry.register_unary("coc.v1.WorkItemService/UpdateWorkItem", move |request| {
        update(service.clone(), request)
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

    /// Runs an operation on the notes of `repo_id` (`my_work::run_on_disk`).
    async fn run(
        &self,
        repo_id: &str,
        op: &'static str,
        args: Vec<(&'static str, Js)>,
    ) -> Result<Js, Answer> {
        check_repo(repo_id)?;
        let data_dir = self.data_dir().await?;
        let run = tokio::task::spawn_blocking(move || my_work::run_today(&data_dir, op, args));
        run.await
            .map_err(|error| failed("My Work", error))?
            .map_err(|error| failed("My Work", format!("{error:?}")))
    }

    /// Every item of `repo_id`: action items, then follow-ups.
    async fn items(&self, repo_id: &str) -> Result<Vec<WorkItem>, Answer> {
        let tasks = self.run(repo_id, "list", vec![]).await?;
        let lists = [tasks.prop("actionItems"), tasks.prop("followUps")];
        Ok(lists.iter().flat_map(tasks_of).map(work_item).collect())
    }
}

fn check_repo(repo_id: &str) -> Result<(), Answer> {
    if repo_id == MY_WORK {
        return Ok(());
    }
    let named = if repo_id.is_empty() { "an empty repo id" } else { repo_id };
    let message = format!("no work items for {named}: only \"{MY_WORK}\" has them");
    Err(ConnectError::new(Code::NotFound, message).into())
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

fn invalid(message: impl Into<String>) -> Answer {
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
        None => Err(not_found(id)),
    }
}

fn not_found(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("Task not found: {id}")).into()
}

async fn create(
    service: Service,
    request: CreateWorkItemRequest,
) -> Result<CreateWorkItemResponse, Answer> {
    let title = js_trim(&request.title);
    if title.is_empty() {
        return Err(invalid("title is required"));
    }
    let args = vec![("text", Js::str(title)), ("person", Js::str(js_trim(&request.person)))];
    let added = service.run(&request.repo_id, "add", args).await?;
    let items = service.items(&request.repo_id).await?;
    let work_item = get(items, &added.prop("id").js_string())?.work_item;
    Ok(CreateWorkItemResponse { work_item })
}

async fn update(
    service: Service,
    request: UpdateWorkItemRequest,
) -> Result<UpdateWorkItemResponse, Answer> {
    let repo = &*request.repo_id;
    check_repo(repo)?;
    let item = request.work_item.ok_or_else(|| invalid("work_item is required"))?;
    let paths = checked(request.update_mask, &UPDATABLE)?;
    let has = |field: &str| paths.iter().any(|path| path == field);
    if has("archived") {
        if !item.id.is_empty() || paths.len() > 1 || !item.archived {
            let message = "archived on My Work takes an empty id and archived=true alone";
            return Err(invalid(message));
        }
        let archived = service.run(repo, "archive", vec![]).await?;
        let Js::Num(count) = archived else {
            return Err(failed("My Work", "the archive gave no count"));
        };
        return Ok(UpdateWorkItemResponse { archived_count: count as i32, work_item: None });
    }
    let mut patch = Vec::new();
    if has("title") {
        let title = js_trim(&item.title);
        if title.is_empty() {
            return Err(invalid("title is required"));
        }
        patch.push(("text", Js::str(title)));
    }
    if has("status") {
        patch.push(("checked", Js::Bool(item.status() == WorkItemStatus::Done)));
    }
    if has("due") {
        if !item.due.is_empty() && !is_iso_date(&item.due) {
            return Err(invalid("due must be a YYYY-MM-DD date or empty"));
        }
        let due = if item.due.is_empty() { Js::Null } else { Js::str(&item.due) };
        patch.push(("due", due));
    }
    if item.id.is_empty() {
        return Err(invalid("id is required"));
    }
    let args = vec![("id", Js::str(&item.id)), ("patch", Js::obj(patch))];
    match service.run(repo, "patch", args).await? {
        // The id follows the line's content, so the written line may have a
        // new one.
        Js::Bool(true) => Ok(UpdateWorkItemResponse::default()),
        _ => Err(not_found(&item.id)),
    }
}

/// `YYYY-MM-DD` in digits.
fn is_iso_date(text: &str) -> bool {
    let digit = |(at, byte): (usize, u8)| match at {
        4 | 7 => byte == b'-',
        _ => byte.is_ascii_digit(),
    };
    text.len() == 10 && text.bytes().enumerate().all(digit)
}
