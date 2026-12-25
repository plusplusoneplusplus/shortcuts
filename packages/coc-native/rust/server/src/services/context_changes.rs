//! `CreateContextItems`, `UpdateContextItem` and `DeleteContextItem`: the
//! repos and folders a project's chats work on, as coc's
//! `server/rpc/project-context-service.ts` changes them
//! (`repo_groups::context`, under the project lock). Each answers the whole
//! list afterwards.
//!
//! A request that starts a clone (`checkout`) is passed on to what runs those:
//! Node, or `project_clones.rs` without it.

use coc_api::v1::{
    CheckoutState, ContextItem, CreateContextItemsRequest, CreateContextItemsResponse, DeleteContextItemRequest,
    DeleteContextItemResponse, UpdateContextItemRequest, UpdateContextItemResponse,
};
use coc_native_core::ralph::json::Js;
use serde_json::json;

use super::project_changes::{invalid, or_null, run_op, strings, Changes};
use super::project_service::{context_items, not_found, Known};
use super::{node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::rpc::{self, Upstream};

const MAX_REPOS_PER_ADD: usize = 50;
/// Fields UpdateContextItem may write here.
const UPDATABLE: [&str; 5] = ["branch", "read_only", "note", "pinned_files", "checkout"];

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let changes = Changes { node: node.clone(), chats: chats.clone() };
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/CreateContextItems", move |request| {
        create(of.clone(), request)
    });
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/UpdateContextItem", move |request| {
        update(of.clone(), request)
    });
    registry.register_unary("coc.v1.ProjectService/DeleteContextItem", move |request| {
        delete(changes.clone(), request)
    });
}

/// Runs `change` on the project, tells Node and answers the project's items.
async fn changed(
    changes: Changes,
    project: String,
    change: impl FnOnce(&Known, &str) -> Result<(), Answer> + Send + 'static,
) -> Result<Vec<ContextItem>, Answer> {
    let id = project.clone();
    changes
        .alone(move |_, known| {
            known.group(&id).ok_or_else(|| not_found(&id))?;
            change(known, &id)
        })
        .await?;
    changes.announce(&project, "updated").await;
    context_items(changes.chats, changes.node, project).await
}

/// Runs an operation on one item, which answers whether the project has it.
fn on_item(
    known: &Known,
    op: &str,
    project: &str,
    item: &str,
    more: Option<(&str, Js)>,
) -> Result<(), Answer> {
    let mut input = vec![("itemId", Js::str(item))];
    input.extend(more);
    match run_op(known, op, project, input)? {
        Js::Bool(true) => Ok(()),
        Js::Bool(false) => {
            let message = format!("context item {item} not found");
            Err(ConnectError::new(Code::NotFound, message).into())
        }
        _ => Err(not_found(project)),
    }
}

async fn create(
    changes: Changes,
    req: CreateContextItemsRequest,
) -> Result<CreateContextItemsResponse, Answer> {
    let add = move |known: &Known, project: &str| {
        if !(1..=MAX_REPOS_PER_ADD).contains(&req.repos.len()) {
            return Err(invalid(format!("repos must hold 1 to {MAX_REPOS_PER_ADD} repos")));
        }
        let inputs = req.repos.iter().map(|repo| {
            Js::obj(vec![
                ("url", Js::str(&repo.url)),
                ("branch", or_null(&repo.branch)),
                ("readOnly", Js::Bool(repo.read_only)),
                ("note", or_null(&repo.note)),
            ])
        });
        let inputs = Js::Arr(inputs.collect());
        run_op(known, "addContextRepos", project, vec![("inputs", inputs)]).map(drop)
    };
    let items = changed(changes, req.project_id, add).await?;
    Ok(CreateContextItemsResponse { items })
}

async fn update(
    changes: Changes,
    req: UpdateContextItemRequest,
) -> Result<UpdateContextItemResponse, Answer> {
    let paths = req.update_mask.unwrap_or_default().paths;
    let has = |field: &str| paths.iter().any(|path| path == field);
    let item = req.item.ok_or_else(|| invalid("item is required"))?;
    if paths.is_empty() {
        return Err(invalid("update_mask names no fields"));
    }
    let unknown = paths.iter().map(String::as_str).filter(|path| !UPDATABLE.contains(path));
    let unknown: Vec<&str> = unknown.collect();
    if !unknown.is_empty() {
        return Err(invalid(format!("can't update {}", unknown.join(", "))));
    }
    if item.id.is_empty() {
        return Err(invalid("item.id is required"));
    }
    if has("checkout") {
        if paths.len() > 1 {
            return Err(invalid("checkout is updated on its own"));
        }
        if item.checkout() != CheckoutState::Cloning {
            return Err(invalid("checkout can only be set to CHECKOUT_STATE_CLONING"));
        }
        let items = start_clone(changes, req.project_id, &item.id).await?;
        return Ok(UpdateContextItemResponse { items });
    }
    let fields = [
        ("branch", "branch", or_null(&item.branch)),
        ("read_only", "readOnly", Js::Bool(item.read_only)),
        ("note", "note", or_null(&item.note)),
    ];
    let fields = fields.into_iter().filter(|(field, ..)| has(field));
    let fields: Vec<_> = fields.map(|(_, key, value)| (key, value)).collect();
    let pins = has("pinned_files").then(|| strings(item.pinned_files));
    let change = move |known: &Known, project: &str| {
        if !fields.is_empty() {
            let input = Some(("input", Js::obj(fields)));
            on_item(known, "updateContextItem", project, &item.id, input)?;
        }
        match pins {
            Some(pins) => {
                on_item(known, "setContextPins", project, &item.id, Some(("pins", pins)))
            }
            None => Ok(()),
        }
    };
    Ok(UpdateContextItemResponse { items: changed(changes, req.project_id, change).await? })
}

/// Answers once the clone runs; the item shows how it ends.
async fn start_clone(
    changes: Changes,
    project: String,
    item: &str,
) -> Result<Vec<ContextItem>, Answer> {
    let id = project.clone();
    let there = changes.alone(move |_, known| {
        known.group(&id).ok_or_else(|| not_found(&id))?;
        Ok(())
    });
    there.await?;
    let body = json!({ "projectId": project, "itemId": item });
    let started = rpc::query(&changes.node, "project-clone", &body).await;
    started.map_err(|error| node_query_failed("starting the clone", error))?;
    context_items(changes.chats, changes.node, project).await
}

async fn delete(
    changes: Changes,
    req: DeleteContextItemRequest,
) -> Result<DeleteContextItemResponse, Answer> {
    let item = req.item_id;
    let remove = move |known: &Known, project: &str| {
        on_item(known, "removeContextItem", project, &item, None)
    };
    Ok(DeleteContextItemResponse { items: changed(changes, req.project_id, remove).await? })
}
