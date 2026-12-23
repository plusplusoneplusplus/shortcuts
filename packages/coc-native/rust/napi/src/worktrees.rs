//! N-API binding for the git worktrees of isolated runs (`core::worktrees`),
//! which `src/worktrees.ts` wraps. Records and answers cross as JSON text, as
//! in `workspaces.rs`; everything runs on the blocking pool.

use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::safe_directory;
use coc_native_core::ralph::json::Js;
use coc_native_core::worktrees::Worktrees;
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};
use crate::workspaces::{answer, blocking, parse};

#[napi]
pub struct NativeWorktrees {
    worktrees: Worktrees,
}

#[napi]
impl NativeWorktrees {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, data_dir: String) -> Result<Self> {
        let worktrees =
            Worktrees::new(database.database.clone(), data_dir).map_err(to_napi_error)?;
        Ok(Self { worktrees })
    }

    /// A workspace's records, newest first.
    #[napi]
    pub fn list(&self, workspace_id: String) -> String {
        answer(self.worktrees.list(&workspace_id).map(Js::Arr))
    }

    /// Makes a worktree of the repo at `repo_root` (see `Worktrees::create`).
    #[napi]
    pub async fn create(&self, repo_root: String, input_json: String) -> Result<String> {
        let (worktrees, input) = (self.worktrees.clone(), parse(&input_json)?);
        let safe_directory = safe_directory::entry_for(&repo_root).await;
        blocking(move || worktrees.create(&RepoGit::open(repo_root, safe_directory), &input)).await
    }

    /// Removes a worktree's checkout and keeps its branch; `repo_root` is the
    /// workspace's folder, when it is known.
    #[napi]
    pub async fn remove(
        &self,
        workspace_id: String,
        id: String,
        repo_root: Option<String>,
    ) -> Result<String> {
        let worktrees = self.worktrees.clone();
        let safe_directory = match &repo_root {
            Some(root) => safe_directory::entry_for(root).await,
            None => None,
        };
        blocking(move || {
            let repo = repo_root.map(|root| RepoGit::open(root, safe_directory));
            worktrees.remove(&workspace_id, &id, repo.as_ref())
        })
        .await
    }
}
