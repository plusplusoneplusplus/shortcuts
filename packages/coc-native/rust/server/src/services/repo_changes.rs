//! `CreateRepo`, `UpdateRepo` and `DeleteRepo`: registering a folder, changing
//! its fields and forgetting it, as coc's `server/rpc/project-service.ts` and
//! `server/workspaces/repo-registration.ts` do.
//!
//! Node hears of each change (`repo-changed`), since it runs the language
//! servers, caches git status and tells the open pages. A new repo's id is
//! made from the computer's name as Node reads it.

use std::path::Path;

use coc_api::v1::{
    CreateRepoRequest, CreateRepoResponse, DeleteRepoRequest, DeleteRepoResponse, Repo,
    UpdateRepoRequest, UpdateRepoResponse,
};
use coc_base::workspace::node_path_resolve;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_skills::node_path::{basename, is_absolute};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::schedules::js_trim;
use coc_native_core::store::process_ops::{register_workspace_json, update_workspace_json};
use coc_native_core::store::workspace::remove_workspace;
use coc_native_core::workspace_id::compute_workspace_id;
use serde_json::json;

use super::project_service::{full_repo, text, with_database, Known, WslHost, CLONES_QUERY};
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chats::GLOBAL_WORKSPACE;
use crate::rpc::{self, Upstream};

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let changes = Changes { node: node.clone(), chats: chats.clone() };
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/CreateRepo", move |req| of.clone().create(req));
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/UpdateRepo", move |req| of.clone().update(req));
    registry
        .register_unary("coc.v1.ProjectService/DeleteRepo", move |req| changes.clone().delete(req));
}

fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

pub(super) fn not_found(id: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("repo {id} not found")).into()
}

fn resolve(path: &str) -> String {
    node_path_resolve(cfg!(windows), path)
}

#[derive(Clone)]
struct Changes {
    node: Upstream,
    chats: ChatDatabase,
}

impl Changes {
    async fn announce(&self, id: &str, action: &str) {
        let body = json!({ "repoId": id, "action": action });
        rpc::send_event(&self.node, "repo-changed", &body).await;
    }

    async fn create(self, req: CreateRepoRequest) -> Result<CreateRepoResponse, Answer> {
        let root = js_trim(&req.root_path);
        if root.is_empty() {
            return Err(invalid("root_path is required"));
        }
        if !is_absolute(root) {
            return Err(invalid("root_path must be absolute"));
        }
        let root = resolve(root);
        let hostname = rpc::query(&self.node, CLONES_QUERY, &json!({}))
            .await
            .map_err(|error| node_query_failed("asking Node for this computer's name", error))?;
        let hostname = hostname["hostname"].as_str().map(str::to_owned);
        let hostname = hostname.ok_or_else(|| failed("reading this computer's name", "none"))?;
        let (own, added) = with_database(&self.chats, move |database, data_dir| {
            // A folder that is registered keeps its registration, unless the
            // request names an id.
            let id = js_trim(&req.id);
            if id.is_empty() {
                let known = Known::read(database, data_dir)?;
                let same = known.all().iter().find(|own| {
                    let folder = text(own, "rootPath");
                    !own.prop("virtual").truthy()
                        && !is_group_id(&text(own, "id"))
                        && !folder.is_empty()
                        && resolve(&folder) == root
                });
                if let Some(own) = same {
                    return Ok((own.clone(), false));
                }
            }
            let or = |given: &str, other: &dyn Fn() -> String| match given {
                "" => other(),
                given => given.to_owned(),
            };
            let folder_name = || or(&basename(&root), &|| root.clone());
            let remote_url = match req.remote_url.is_empty() {
                true => RepoGit::open(&*root, None).detect_remote_url(),
                false => Some(req.remote_url),
            };
            let mut own = vec![
                ("id", Js::Str(or(id, &|| compute_workspace_id(Some(&hostname), &root)))),
                ("name", Js::Str(or(js_trim(&req.name), &folder_name))),
                ("rootPath", Js::str(&root)),
            ];
            if !req.color.is_empty() {
                own.push(("color", Js::Str(req.color)));
            }
            own.extend(remote_url.map(|url| ("remoteUrl", Js::Str(url))));
            let own = Js::obj(own);
            register_workspace_json(database, &own.stringify().unwrap_or_default())
                .map_err(|error| failed("registering the repo", error))?;
            Ok((own, true))
        })
        .await?;
        if added {
            self.announce(&text(&own, "id"), "added").await;
        }
        let root = text(&own, "rootPath");
        let repo = Repo {
            missing: !Path::new(&root).exists(),
            copy_path: root,
            wsl: None,
            ..full_repo(&own, &[], &WslHost::of_this_process())?
        };
        Ok(CreateRepoResponse { repo: Some(repo) })
    }

    async fn update(self, req: UpdateRepoRequest) -> Result<UpdateRepoResponse, Answer> {
        let patch = req.repo.filter(|repo| !repo.id.is_empty());
        let patch = patch.ok_or_else(|| invalid("repo.id is required"))?;
        let mut updates = Js::obj(vec![]);
        let mut keys = Vec::new();
        for field in req.update_mask.unwrap_or_default().paths {
            let (key, value) = match &*field {
                "name" => ("name", Some(&patch.name)),
                "color" => ("color", Some(&patch.color)),
                "root_path" => ("rootPath", Some(&patch.root_path)),
                "remote_url" => ("remoteUrl", Some(&patch.remote_url)),
                "description" => ("description", patch.description.as_ref()),
                _ => return Err(invalid(format!("can't update {field}"))),
            };
            keys.push(key.to_owned());
            if let Some(value) = value {
                updates.set(key, Js::str(value));
            }
        }
        let id = patch.id.clone();
        with_database(&self.chats, move |database, _| {
            let updates = updates.stringify().unwrap_or_default();
            update_workspace_json(database, &patch.id, &updates, &keys)
                .map_err(|error| failed("changing the repo", error))?
                .ok_or_else(|| not_found(&patch.id))
        })
        .await?;
        self.announce(&id, "updated").await;
        with_database(&self.chats, move |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            let own = known.get(&id).ok_or_else(|| not_found(&id))?;
            let repo = full_repo(own, &known.groups(), &WslHost::of_this_process())?;
            Ok(UpdateRepoResponse { repo: Some(repo) })
        })
        .await
    }

    async fn delete(self, req: DeleteRepoRequest) -> Result<DeleteRepoResponse, Answer> {
        if req.id.is_empty() {
            return Err(invalid("id is required"));
        }
        let id = req.id.clone();
        with_database(&self.chats, move |database, _| {
            let removed = match is_group_id(&id) || id == GLOBAL_WORKSPACE {
                true => 0,
                false => remove_workspace(database, &id)
                    .map_err(|error| failed("removing the repo", error))?,
            };
            if removed == 0 {
                Err(not_found(&id))
            } else {
                Ok(())
            }
        })
        .await?;
        self.announce(&req.id, "removed").await;
        Ok(DeleteRepoResponse {})
    }
}
