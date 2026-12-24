//! `coc.v1.FileService` notes roots, answered for `file_service`: `ListRoots`,
//! and `CreateRoot` and `DeleteRoot` while this process owns the settings
//! files (`COC_STORE_OWNER_SETTINGS=server`; otherwise they go to Node).
//!
//! Node's handlers are `listRoots`, `createRoot` and `deleteRoot` in coc's
//! `server/rpc/file-service.ts` over coc-native's `createNotesRootOps`
//! (`src/notes-roots.ts`); the rules are `coc_native_core::notes_roots`, the
//! code both run. The roots added are the repo's `additionalNotesRoots`
//! preference, changed with the same compare-and-swap as Node's
//! `updateRepoPreferences`; Node then hears `repo-preferences-changed`. The
//! workspace comes from Node's list (`ProjectService.ListRepos`) and the data
//! folder from its `data-dir` query.

use std::sync::{Arc, OnceLock};

use coc_api::v1::{
    CreateRootRequest, CreateRootResponse, DeleteRootRequest, DeleteRootResponse,
    ListRootsRequest, ListRootsResponse, Root, RootInfo, RootKind,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::notes_files::RootRequest;
use coc_native_core::notes_roots::{
    add_notes_root, list_notes_roots, remove_notes_root, HostFs, NotesRootEntry, NotesRootError,
    NotesRootErrorKind, DEFAULT_ROOT_ID, MAX_ADDITIONAL_NOTES_ROOTS,
};
use coc_native_core::preferences::{
    read_repo_preferences, try_update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::storage_snapshot::layout::repo_data_path;
use serde_json::json;

use super::file_service::{blocking, invalid, required};
use super::{failed, failed_unknown, node_query_failed, Answer, Code, ConnectError, Registry};
use crate::rpc::{self, Upstream};
use crate::services::ServiceContext;

pub const LIST_ROOTS: &str = "coc.v1.FileService/ListRoots";
pub const CREATE_ROOT: &str = "coc.v1.FileService/CreateRoot";
pub const DELETE_ROOT: &str = "coc.v1.FileService/DeleteRoot";

pub(super) const PREFERENCE: &str = "additionalNotesRoots";

pub fn register(registry: &mut Registry, context: &ServiceContext, roots: Roots) {
    let list = roots.clone();
    registry.register_unary(LIST_ROOTS, move |req| list.clone().list(req));
    if context.stores.settings.is_some() {
        let create = roots.clone();
        registry.register_unary(CREATE_ROOT, move |req| create.clone().create(req));
        registry.register_unary(DELETE_ROOT, move |req| roots.clone().delete(req));
    }
}

#[derive(Clone)]
pub struct Roots {
    pub(super) node: Upstream,
    /// Kept once Node has said it: it can't change while Node runs.
    data_dir: Arc<OnceLock<String>>,
}

/// One workspace as `createNotesRootOps` sees it.
pub(super) struct Workspace {
    id: String,
    pub(super) root: String,
    data_dir: String,
}

impl Workspace {
    fn preferences(&self) -> String {
        repo_data_path(&self.data_dir, &self.id, "preferences.json")
    }
}

impl Roots {
    pub fn new(node: Upstream) -> Self {
        Self { node, data_dir: Arc::default() }
    }

    /// The notes root `name` of workspace `id`, to resolve.
    pub(super) async fn notes_request(&self, id: &str, name: &str) -> Result<RootRequest, Answer> {
        let workspace = self.workspace(id).await?;
        let root = Some(name.to_owned());
        blocking(move || {
            let preferences =
                read_repo_preferences(&workspace.preferences(), &ToolPolicy::current());
            Ok(RootRequest {
                root,
                additional_roots: Some(strings(preferences.get(PREFERENCE))),
                data_dir: workspace.data_dir,
                workspace_id: workspace.id,
                workspace_root: Some(workspace.root),
            })
        })
        .await
    }

    async fn list(self, req: ListRootsRequest) -> Result<ListRootsResponse, Answer> {
        notes_kind(req.kind)?;
        let id = required(&req.id, "id")?;
        let workspace = self.workspace(id).await?;
        let entries = blocking(move || {
            let preferences = read_repo_preferences(&workspace.preferences(), &ToolPolicy::current());
            let added = strings(preferences.get(PREFERENCE));
            Ok(host_path(|np| {
                list_notes_roots(
                    np,
                    &HostFs,
                    &workspace.data_dir,
                    &workspace.id,
                    &workspace.root,
                    &added,
                )
            }))
        })
        .await?;
        Ok(ListRootsResponse {
            roots: entries.into_iter().map(|entry| info(id, entry)).collect(),
            max_additional: MAX_ADDITIONAL_NOTES_ROOTS as i32,
        })
    }

    async fn create(self, req: CreateRootRequest) -> Result<CreateRootResponse, Answer> {
        notes_kind(req.kind)?;
        let id = required(&req.id, "id")?.to_owned();
        let path = required(&req.path, "path")?.to_owned();
        let workspace = self.workspace(&id).await?;
        let added = self
            .change(workspace, move |_, existing| {
                let added = add_notes_root(&path, existing)?;
                let mut roots = existing.to_vec();
                roots.push(added.clone());
                Ok((roots, added))
            })
            .await?;
        let entry =
            NotesRootEntry { root_id: added.clone(), label: added, is_default: false, is_protected: None };
        Ok(CreateRootResponse { root: Some(info(&id, entry)) })
    }

    async fn delete(self, req: DeleteRootRequest) -> Result<DeleteRootResponse, Answer> {
        let root = req.root.unwrap_or_default();
        notes_kind(root.kind)?;
        let id = required(&root.id, "root.id")?;
        if root.name.is_empty() || root.name == DEFAULT_ROOT_ID {
            return Err(invalid("Cannot remove the default managed root."));
        }
        let workspace = self.workspace(id).await?;
        let name = root.name.clone();
        self.change(workspace, move |workspace, existing| {
            let removed = host_path(|np| {
                remove_notes_root(
                    np,
                    &HostFs,
                    &workspace.data_dir,
                    &workspace.id,
                    &workspace.root,
                    &name,
                    existing,
                )
            })?;
            Ok((existing.iter().filter(|root| **root != removed).cloned().collect(), ()))
        })
        .await?;
        Ok(DeleteRootResponse {})
    }

    /// Node's `workspace`: the registered workspace `id`, else `Workspace not
    /// found`; and the data folder.
    pub(super) async fn workspace(&self, id: &str) -> Result<Workspace, Answer> {
        let repo = rpc::registered_repo(self.node.addr, id, false)
            .await
            .map_err(|error| node_query_failed("asking Node for the workspace", error))?;
        let Some(repo) = repo else {
            return Err(ConnectError::new(Code::NotFound, "Workspace not found").into());
        };
        Ok(Workspace { id: repo.id, root: repo.root_path, data_dir: self.data_dir().await? })
    }

    pub(super) async fn data_dir(&self) -> Result<String, Answer> {
        if let Some(data_dir) = self.data_dir.get() {
            return Ok(data_dir.clone());
        }
        let answer = rpc::query(&self.node, "data-dir", &json!({}))
            .await
            .map_err(|error| node_query_failed("asking Node for the data folder", error))?;
        let Some(data_dir) = answer["dataDir"].as_str().filter(|dir| !dir.is_empty()) else {
            return Err(failed("asking Node for the data folder", "no dataDir in its answer"));
        };
        Ok(self.data_dir.get_or_init(|| data_dir.to_owned()).clone())
    }

    /// `updateRepoPreferences` of the added roots: `edit` answers the new list
    /// (and what to answer), or refuses and nothing is written. Runs on a task
    /// of its own, so a saved change is always told to Node.
    async fn change<T: Send + 'static>(
        &self,
        workspace: Workspace,
        edit: impl FnOnce(&Workspace, &[String]) -> Result<(Vec<String>, T), NotesRootError>
            + Send
            + 'static,
    ) -> Result<T, Answer> {
        let node = self.node.clone();
        let saved = tokio::spawn(async move {
            let id = workspace.id.clone();
            let saved = blocking(move || {
                let mut answer = None;
                let file = workspace.preferences();
                let saved = try_update_repo_preferences(&file, &ToolPolicy::current(), |prefs| {
                    let existing = strings(prefs.get(PREFERENCE));
                    let (roots, value) = edit(&workspace, &existing)?;
                    prefs.set(PREFERENCE, Val::Arr(roots.into_iter().map(Val::Str).collect()));
                    answer = Some(value);
                    Ok(())
                });
                Ok(saved.map(|refused| refused.map(|()| answer)))
            })
            .await?;
            let saved = match saved {
                Ok(Ok(Some(value))) => value,
                Ok(Ok(None)) => return Err(failed_unknown("saving the notes roots", "no answer")),
                Ok(Err(refused)) => return Err(refusal(refused)),
                Err(error) => return Err(failed_unknown("saving the notes roots", error)),
            };
            rpc::send_event(&node, "repo-preferences-changed", &json!({ "workspaceId": id })).await;
            Ok(saved)
        });
        saved.await.unwrap_or_else(|error| Err(failed_unknown("saving the notes roots", error)))
    }
}

fn notes_kind(kind: i32) -> Result<(), Answer> {
    if kind != RootKind::Notes as i32 {
        return Err(invalid("only notes roots are named"));
    }
    Ok(())
}

/// coc's `toNotesRootInfo`: the default root has the empty name.
fn info(id: &str, entry: NotesRootEntry) -> RootInfo {
    RootInfo {
        root: Some(Root {
            kind: RootKind::Notes as i32,
            id: id.to_owned(),
            name: if entry.is_default { String::new() } else { entry.root_id },
        }),
        label: entry.label,
        is_default: entry.is_default,
        protected: entry.is_protected.unwrap_or(false),
    }
}

/// `NOTES_ROOT_CODES`.
fn refusal(error: NotesRootError) -> Answer {
    let code = match error.kind {
        NotesRootErrorKind::NotFound => Code::NotFound,
        NotesRootErrorKind::Invalid => Code::InvalidArgument,
        NotesRootErrorKind::Exists => Code::AlreadyExists,
    };
    ConnectError::new(code, error.message).into()
}

/// The string items of a preference list; `[]` when it is not a list.
pub(super) fn strings(value: Option<&Val>) -> Vec<String> {
    match value {
        Some(Val::Arr(items)) => {
            items.iter().filter_map(Val::as_str).map(str::to_owned).collect()
        }
        _ => Vec::new(),
    }
}

/// This host's `path` flavour, as the addon's notes roots bindings use it.
fn host_path<T>(work: impl FnOnce(NodePath) -> T) -> T {
    let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_default();
    work(NodePath::new(cfg!(windows), &cwd))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_infos_are_cocs() {
        let entry = |root_id: &str, is_default, is_protected| NotesRootEntry {
            root_id: root_id.into(),
            label: "L".into(),
            is_default,
            is_protected,
        };
        let default = info("w", entry("default", true, None));
        assert_eq!(default.root.unwrap().name, "");
        assert!(!default.protected);
        let task = info("w", entry("task:x", false, Some(true)));
        assert_eq!(task.root.unwrap().name, "task:x");
        assert!(task.protected);
    }

    #[test]
    fn refusals_keep_nodes_codes() {
        let code = |kind| match refusal(NotesRootError { kind, message: "m".into() }) {
            Answer::Error(error) => error.code,
            other => panic!("{other:?}"),
        };
        assert_eq!(code(NotesRootErrorKind::NotFound), Code::NotFound);
        assert_eq!(code(NotesRootErrorKind::Invalid), Code::InvalidArgument);
        assert_eq!(code(NotesRootErrorKind::Exists), Code::AlreadyExists);
    }
}
