//! `ListSavedEnvironments`, `CreateSavedEnvironment`, `UpdateSavedEnvironment`
//! and `DeleteSavedEnvironment`, as coc's `server/rpc/saved-environments.ts`
//! answers them, over `coc_native_core::saved_environments`.
//!
//! Secret values only come in: no answer, error or log line has one.

use std::collections::HashMap;

use coc_api::v1::{
    CreateSavedEnvironmentRequest, CreateSavedEnvironmentResponse, DeleteSavedEnvironmentRequest,
    DeleteSavedEnvironmentResponse, ListSavedEnvironmentsRequest, ListSavedEnvironmentsResponse,
    RepoSetup, SavedEnvironment, UpdateSavedEnvironmentRequest, UpdateSavedEnvironmentResponse,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::saved_environments as environments;
use coc_native_core::workspaces::OpError;

use super::project_changes::{invalid, run_op, strings, Changes};
use super::project_service::{date, string_list, text, with_database, Known};
use super::{failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::rpc::Upstream;

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let changes = Changes { node: node.clone(), chats: chats.clone() };
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/ListSavedEnvironments", move |request| {
        list(of.clone(), request)
    });
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/CreateSavedEnvironment", move |request| {
        create(of.clone(), request)
    });
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/UpdateSavedEnvironment", move |request| {
        update(of.clone(), request)
    });
    registry.register_unary("coc.v1.ProjectService/DeleteSavedEnvironment", move |request| {
        delete(changes.clone(), request)
    });
}

fn refused(error: OpError) -> Answer {
    match error.status {
        Some(404) => ConnectError::new(Code::NotFound, error.message).into(),
        Some(_) => invalid(error.message),
        None => failed("the saved environments", error.message),
    }
}

fn not_found(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("environment {id} not found")).into()
}

/// The projects that use the environment.
fn projects_of(known: &Known, id: &str) -> Vec<String> {
    let projects = known.all().iter().map(|workspace| text(workspace, "id"));
    projects
        .filter(|project| is_group_id(project))
        .filter(|project| known.group(project).is_some_and(|file| text(&file, "environmentId") == id))
        .collect()
}

fn answered(record: &Js, project_ids: Vec<String>) -> Result<SavedEnvironment, Answer> {
    let repos = record.prop("repos").spread_entries().into_iter();
    let variables = record.prop("variables").spread_entries().into_iter();
    Ok(SavedEnvironment {
        id: text(record, "id"),
        name: text(record, "name"),
        repos: repos
            .map(|(repo_url, setup)| RepoSetup {
                repo_url,
                command: text(&setup, "command"),
                copy: string_list(&setup, "copy"),
            })
            .collect(),
        variables: variables.map(|(name, value)| (name, value.js_string())).collect(),
        secret_names: string_list(record, "secretNames"),
        created_at: date(record, "createdAt")?,
        updated_at: date(record, "updatedAt")?,
        project_ids,
    })
}

pub(super) fn repo_setups(repos: Vec<RepoSetup>) -> Js {
    let mut setups = Js::obj(vec![]);
    for repo in repos {
        let setup = vec![("command", Js::Str(repo.command)), ("copy", strings(repo.copy))];
        setups.set(&repo.repo_url, Js::obj(setup));
    }
    setups
}

/// A `map` field, which arrives in no order, by name.
pub(super) fn values(map: HashMap<String, String>) -> Js {
    let mut entries: Vec<_> = map.into_iter().map(|(name, value)| (name, Js::Str(value))).collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    Js::Obj(entries)
}

/// `after`, with a null for each entry of `before` it no longer has.
fn replaced(before: &Js, after: Js) -> Js {
    let mut changes = Js::obj(vec![]);
    for (key, _) in before.spread_entries() {
        if after.get(&key).is_none() {
            changes.set(&key, Js::Null);
        }
    }
    for (key, value) in after.spread_entries() {
        changes.set(&key, value);
    }
    changes
}

async fn list(
    changes: Changes,
    _: ListSavedEnvironmentsRequest,
) -> Result<ListSavedEnvironmentsResponse, Answer> {
    with_database(&changes.chats, |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        let records = environments::list(&known.data_dir()).map_err(refused)?;
        let answers =
            records.iter().map(|record| answered(record, projects_of(&known, &text(record, "id"))));
        Ok(ListSavedEnvironmentsResponse { environments: answers.collect::<Result<_, _>>()? })
    })
    .await
}

async fn create(
    changes: Changes,
    req: CreateSavedEnvironmentRequest,
) -> Result<CreateSavedEnvironmentResponse, Answer> {
    let input = req.environment.ok_or_else(|| invalid("environment is required"))?;
    let input = Js::obj(vec![
        ("name", Js::Str(input.name)),
        ("repos", repo_setups(input.repos)),
        ("variables", values(input.variables)),
        ("secrets", values(req.secrets)),
    ]);
    let create = move |known: &Known| {
        let record = environments::create(&known.data_dir(), &input).map_err(refused)?;
        answered(&record, Vec::new())
    };
    let environment = changes.alone(move |_, known| create(known)).await?;
    Ok(CreateSavedEnvironmentResponse { environment: Some(environment) })
}

async fn update(
    changes: Changes,
    req: UpdateSavedEnvironmentRequest,
) -> Result<UpdateSavedEnvironmentResponse, Answer> {
    let input = req.environment.filter(|environment| !environment.id.is_empty());
    let input = input.ok_or_else(|| invalid("environment.id is required"))?;
    let paths = req.update_mask.unwrap_or_default().paths;
    let unknown = paths.iter().map(String::as_str);
    let unknown: Vec<&str> =
        unknown.filter(|path| !["name", "repos", "variables"].contains(path)).collect();
    if !unknown.is_empty() {
        return Err(invalid(format!("cannot update {}", unknown.join(", "))));
    }
    let mut secrets = Js::obj(vec![]);
    for name in &req.remove_secrets {
        secrets.set(name, Js::Null);
    }
    for (name, value) in values(req.set_secrets).spread_entries() {
        secrets.set(&name, value);
    }
    let update = move |known: &Known| {
        let (data_dir, id) = (known.data_dir(), input.id);
        let current = environments::get(&data_dir, &id).map_err(refused)?;
        let current = current.ok_or_else(|| not_found(&id))?;
        let has = |field: &str| paths.iter().any(|path| path == field);
        let mut update = vec![("secrets", secrets)];
        if has("name") {
            update.push(("name", Js::Str(input.name)));
        }
        if has("repos") {
            let repos = replaced(&current.prop("repos"), repo_setups(input.repos));
            update.push(("repos", repos));
        }
        if has("variables") {
            let variables = replaced(&current.prop("variables"), values(input.variables));
            update.push(("variables", variables));
        }
        let record = environments::update(&data_dir, &id, &Js::obj(update)).map_err(refused)?;
        answered(&record, projects_of(known, &id))
    };
    let environment = changes.alone(move |_, known| update(known)).await?;
    Ok(UpdateSavedEnvironmentResponse { environment: Some(environment) })
}

async fn delete(
    changes: Changes,
    req: DeleteSavedEnvironmentRequest,
) -> Result<DeleteSavedEnvironmentResponse, Answer> {
    // The projects are detached, and Node hears of them, also when a later
    // step fails.
    let detach = move |known: &Known| {
        let mut detached = Vec::new();
        for project in projects_of(known, &req.id) {
            let updates = Js::obj(vec![("environmentId", Js::Null)]);
            if let Err(error) = run_op(known, "update", &project, vec![("updates", updates)]) {
                return (detached, Err(error));
            }
            detached.push(project);
        }
        let removed = match environments::remove(&known.data_dir(), &req.id) {
            Ok(true) => Ok(()),
            Ok(false) => Err(not_found(&req.id)),
            Err(error) => Err(refused(error)),
        };
        (detached, removed)
    };
    let (detached, removed) = changes.alone(move |_, known| Ok(detach(known))).await?;
    for project in detached {
        changes.announce(&project, "updated").await;
    }
    removed.map(|()| DeleteSavedEnvironmentResponse {})
}
