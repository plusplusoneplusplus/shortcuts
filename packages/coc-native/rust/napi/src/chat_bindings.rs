//! N-API bindings for `store::chat_bindings` and `store::job_modes`; wrapped
//! by `src/chat-bindings.ts`. Synchronous on the writer connection, so calls
//! join an enclosing transaction.

use coc_native_core::store::chat_bindings::{BoundTo, ChatBinding, ChatBindings};
use coc_native_core::store::job_modes;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

/// A chat bound to a commit or a pull request.
#[napi(object)]
pub struct NativeChatBinding {
    pub key: String,
    pub task_id: String,
    pub created_at: String,
}

fn binding(b: ChatBinding) -> NativeChatBinding {
    NativeChatBinding { key: b.key, task_id: b.task_id, created_at: b.created_at }
}

/// The chats bound to commits, or to pull requests, one per key and scope.
#[napi]
pub struct NativeChatBindings {
    store: ChatBindings,
}

#[napi]
impl NativeChatBindings {
    #[napi(constructor)]
    pub fn new(
        database: &NativeDatabaseHandle,
        #[napi(ts_arg_type = "'commit' | 'pullRequest'")] bound_to: String,
    ) -> Result<Self> {
        let to = match bound_to.as_str() {
            "commit" => BoundTo::Commit,
            "pullRequest" => BoundTo::PullRequest,
            other => {
                let message = format!("unknown chat binding table {other}");
                return Err(Error::new(Status::InvalidArg, message));
            }
        };
        Ok(Self { store: ChatBindings::new(database.database.clone(), to) })
    }

    #[napi]
    pub fn list(&self, scope: String) -> Result<Vec<NativeChatBinding>> {
        let rows = self.store.list(&scope).map_err(to_napi_error)?;
        Ok(rows.into_iter().map(binding).collect())
    }

    #[napi]
    pub fn list_by_task(&self, scope: String, task_id: String) -> Result<Vec<NativeChatBinding>> {
        let rows = self.store.list_by_task(&scope, &task_id).map_err(to_napi_error)?;
        Ok(rows.into_iter().map(binding).collect())
    }

    #[napi]
    pub fn get(&self, scope: String, key: String) -> Result<Option<NativeChatBinding>> {
        Ok(self.store.get(&scope, &key).map_err(to_napi_error)?.map(binding))
    }

    #[napi]
    pub fn bind(&self, scope: String, key: String, task_id: String, now: String) -> Result<()> {
        self.store.bind(&scope, &key, &task_id, &now).map_err(to_napi_error)
    }

    #[napi]
    pub fn unbind(&self, scope: String, key: String) -> Result<bool> {
        self.store.unbind(&scope, &key).map_err(to_napi_error)
    }

    #[napi]
    pub fn rebind(&self, scope: String, from: String, to: String) -> Result<bool> {
        self.store.rebind(&scope, &from, &to).map_err(to_napi_error)
    }

    #[napi]
    pub fn migrate(&self, scope: String, legacy: Vec<String>) -> Result<()> {
        self.store.migrate(&scope, &legacy).map_err(to_napi_error)
    }
}

/// One chat job of a queue snapshot.
#[napi(object)]
pub struct QueueChatJob {
    pub process_id: String,
    /// The workspace the job was queued for.
    pub owner: Option<String>,
    /// Its payload is a Ralph task's.
    pub ralph: bool,
    /// The payload's mode.
    pub mode: Option<String>,
}

/// The mode of each job, in order; `null` when it is unknown.
#[napi(ts_return_type = "Array<'ask' | 'autopilot' | 'ralph' | null>")]
pub fn queue_chat_job_modes(
    database: Option<&NativeDatabaseHandle>,
    jobs: Vec<QueueChatJob>,
) -> Result<Vec<Option<&'static str>>> {
    let jobs: Vec<_> = jobs
        .into_iter()
        .map(|job| job_modes::ChatJob {
            process_id: job.process_id,
            owner: job.owner,
            ralph: job.ralph,
            mode: job.mode,
        })
        .collect();
    let database = database.map(|handle| &handle.database);
    job_modes::chat_job_modes(database, &jobs).map_err(to_napi_error)
}
