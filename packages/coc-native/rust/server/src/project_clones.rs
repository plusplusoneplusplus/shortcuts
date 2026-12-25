//! CoC's own checkouts of the repos a project names by URL, when no Node server
//! runs ([`crate::own_answers`]): coc's `ProjectRepoClones` in
//! `server/workspaces/project-repo-clones.ts`. A repo without a checkout here
//! gets one before a chat of the project runs ([`crate::turn_context`]), or
//! when the user asks for it (`project-clone`).
//!
//! One clone per repo, shared by every project that names it. It signs in as
//! the account connected for the repo; when that account is signed out it
//! fails, and never tries another sign-in.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_base::logging::hostname;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_skills::node_path;
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::lock::lock;
use coc_native_core::repo_groups::ops;
use coc_native_core::repo_groups::values::{is_group_id, redact_url_credentials};
use coc_native_core::store::process_ops::{get_workspaces_json, register_workspace_json};
use coc_native_core::workspace_id::compute_workspace_id;
use futures_util::future::{join_all, BoxFuture, FutureExt, Shared};
use serde_json::{json, Value};
use tokio::sync::Notify;

use crate::chat_database::ChatDatabase;
use crate::credentials::{with_no_other_sign_in, AccountScope, Credentials, TokenStoreScope};
use crate::own_changes::OwnChanges;
use crate::services::sandbox_messages::items;
use crate::services::sandbox_service::blocking;

/// The id of the repo's workspace, once it is there.
type Job = Shared<BoxFuture<'static, Result<String, String>>>;

#[derive(Clone)]
pub struct ProjectClones(Arc<Inner>);

struct Inner {
    chats: Option<ChatDatabase>,
    data_dir: String,
    credentials: Credentials,
    changes: Arc<OwnChanges>,
    state: Mutex<State>,
    /// A repo was registered since [`ProjectClones::took_new`] was asked.
    new: AtomicBool,
    registered: Notify,
}

/// By the repo's key.
#[derive(Default)]
struct State {
    running: HashMap<String, Job>,
    failed: BTreeMap<String, String>,
}

impl ProjectClones {
    pub fn new(chats: Option<ChatDatabase>, data_dir: &str, changes: Arc<OwnChanges>) -> Self {
        Self(Arc::new(Inner {
            chats,
            data_dir: data_dir.to_owned(),
            credentials: Credentials::default(),
            changes,
            state: Mutex::default(),
            new: AtomicBool::new(false),
            registered: Notify::new(),
        }))
    }

    /// The clones that run now or failed last, by the repo's key.
    pub fn states(&self) -> Value {
        let state = self.0.state();
        let failed = state.failed.iter();
        let failed =
            failed.map(|(key, error)| (key, json!({ "status": "failed", "error": error })));
        let running = state.running.keys().map(|key| (key, json!({ "status": "cloning" })));
        Value::Object(failed.chain(running).map(|(key, state)| (key.clone(), state)).collect())
    }

    /// Whether a repo was registered since the last time this was asked.
    pub fn took_new(&self) -> bool {
        self.0.new.swap(false, Ordering::Relaxed)
    }

    /// Done once a repo was registered.
    pub async fn registered(&self) {
        self.0.registered.notified().await;
    }

    /// Starts the clone of the project's item `item` (`repo:<key>`), if it is a
    /// repo without a checkout here. How it ends shows on the item.
    pub async fn start(&self, project: &str, item: &str) -> Result<(), String> {
        let repos = self.0.run("read", project, vec![]).await?.prop("remoteRepos");
        for repo in items(&repos).iter().filter(|repo| !repo.prop("workspaceId").truthy()) {
            let url = repo.prop("url").js_string();
            let Some((key, _)) = self.parsed(project, &url).await else { continue };
            if item.strip_prefix("repo:") == Some(&key) {
                let job = self.job(project, &key, url);
                let (this, project) = (self.clone(), project.to_owned());
                tokio::spawn(async move { this.linked(&project, &key, job).await });
                break;
            }
        }
        Ok(())
    }

    /// Gives every repo of the project `id` a checkout here, unless its chats
    /// run on another server; answers the `name` and `error` of those that
    /// could not be cloned. Nothing for a repo that is no project.
    pub async fn ensure(&self, id: &str) -> Result<Value, String> {
        if !is_group_id(id) {
            return Ok(json!([]));
        }
        let group = self.0.run("read", id, vec![]).await?;
        if group.prop("runOn").truthy() {
            return Ok(json!([]));
        }
        let repos = group.prop("remoteRepos");
        let missing = items(&repos).iter().filter(|repo| !repo.prop("workspaceId").truthy());
        let clones = missing.map(|repo| self.checked_out(id, repo.prop("url").js_string()));
        let failures: Vec<Value> = join_all(clones).await.into_iter().flatten().collect();
        Ok(json!(failures))
    }

    /// Why the repo at `url` has no checkout. One whose URL can't be read is
    /// left out, as the project's page shows it.
    async fn checked_out(&self, project: &str, url: String) -> Option<Value> {
        let (key, name) = self.parsed(project, &url).await?;
        let linked = self.linked(project, &key, self.job(project, &key, url)).await;
        linked.err().map(|error| json!({ "name": name, "error": error }))
    }

    /// The key and name of the repo at `url`.
    async fn parsed(&self, project: &str, url: &str) -> Option<(String, String)> {
        let repo = self.0.run("parseContextUrl", project, vec![("url", Js::str(url))]);
        let repo = repo.await.ok()?;
        Some((repo.prop("key").js_string(), repo.prop("name").js_string()))
    }

    /// The project names the checkout that `job` makes of the repo `key`.
    async fn linked(&self, project: &str, key: &str, job: Job) -> Result<(), String> {
        let linked = match job.await {
            Ok(workspace) => {
                let link = vec![("key", Js::str(key)), ("workspaceId", Js::Str(workspace))];
                self.0.run("linkClone", project, link).await.map(drop)
            }
            Err(error) => Err(error),
        };
        self.0.tell(project);
        linked
    }

    /// The one clone of the repo `key`, started when none runs. It goes on when
    /// nobody waits for it any more.
    fn job(&self, project: &str, key: &str, url: String) -> Job {
        let mut state = self.0.state();
        if let Some(job) = state.running.get(key) {
            return job.clone();
        }
        let (own, project, of) = (self.0.clone(), project.to_owned(), key.to_owned());
        let done = tokio::spawn(async move {
            own.tell(&project);
            let (inner, id) = (own.clone(), project.clone());
            let work = tokio::spawn(async move { inner.check_out(&id, &url).await });
            let done = work.await.unwrap_or_else(|error| Err(error.to_string()));
            let mut state = own.state();
            state.running.remove(&of);
            if let Err(error) = &done {
                state.failed.insert(of, error.clone());
            }
            drop(state);
            own.tell(&project);
            done
        });
        let job = async move { done.await.unwrap_or_else(|error| Err(error.to_string())) };
        let job = job.boxed().shared();
        state.running.insert(key.to_owned(), job.clone());
        state.failed.remove(key);
        job
    }
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The pages see how far the project's repos are.
    fn tell(&self, project: &str) {
        self.changes.tell("project-changed", &json!({ "projectId": project, "action": "updated" }));
    }

    /// One operation on the project, with the repos there are now.
    async fn run(&self, op: &str, project: &str, more: Vec<(&str, Js)>) -> Result<Js, String> {
        let database = self.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or("the chat database is not open")?;
        let data_dir = self.data_dir.clone();
        let mut input = vec![("op", Js::str(op)), ("groupId", Js::str(project))];
        input.extend(more);
        let mut input = Js::obj(input);
        blocking(move || {
            let failed = |error: coc_native_core::repo_groups::GroupError| {
                error.to_js().prop("message").js_string()
            };
            let _held = lock(&data_dir).map_err(failed)?;
            let repos = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            input.set("workspaces", Js::parse(&repos).ok_or("the saved repos are not readable")?);
            ops::run(&data_dir, &input, &iso_from_millis(now_millis())).map_err(failed)
        })
        .await
    }

    /// The registered checkout of the repo: the user's own clone, an earlier one
    /// of CoC, or a new one.
    async fn check_out(&self, project: &str, url: &str) -> Result<String, String> {
        let plan = self.run("clonePlan", project, vec![("url", Js::str(url))]).await?;
        let dest = plan.prop("dest").js_string();
        if let Js::Arr(args) = plan.prop("clone") {
            let args = args.iter().map(Js::js_string).collect();
            if let Err(error) = self.clone(project, url, args, &dest).await {
                let left = vec![("dest", Js::str(&dest))];
                if let Err(error) = self.run("cleanFailedClone", project, left).await {
                    eprintln!("[coc-server] cannot remove what a failed clone left: {error}");
                }
                // Git and the network can say the URL again, with what is in it.
                return Err(redact_url_credentials(&error));
            }
        }
        if let Js::Str(known) = plan.prop("workspaceId") {
            return Ok(known);
        }
        let id = compute_workspace_id(Some(&hostname()), &dest);
        let workspace = json!({
            "id": id, "name": plan.prop("name").js_string(), "rootPath": dest, "remoteUrl": url,
        });
        let database = self.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or("the chat database is not open")?;
        let workspace = workspace.to_string();
        blocking(move || {
            register_workspace_json(&database, &workspace).map_err(|error| error.to_string())
        })
        .await?;
        self.new.store(true, Ordering::Relaxed);
        self.registered.notify_one();
        Ok(id)
    }

    /// Only the size of the repo and the network say how long it takes.
    async fn clone(
        &self,
        project: &str,
        url: &str,
        args: Vec<String>,
        dest: &str,
    ) -> Result<(), String> {
        let env = self.sign_in(project, url).await?;
        let parent = node_path::dirname(dest);
        let safe_directory = safe_directory::entry_for(&parent).await;
        blocking(move || {
            let options = ExecOptions { timeout_ms: 0, env, ..ExecOptions::exec() };
            let cloned = RepoGit::open(parent, safe_directory).exec(&args, &options);
            cloned.map(drop).map_err(|error| error.to_string())
        })
        .await
    }

    /// What signs Git in as the account connected for the repo; nothing when no
    /// account is.
    async fn sign_in(&self, project: &str, url: &str) -> Result<Vec<(String, String)>, String> {
        let data_dir = Path::new(&self.data_dir).to_path_buf();
        let token_store = TokenStoreScope::of(&data_dir)
            .map_err(|error| format!("cannot open where the GitHub tokens are: {error}"))?;
        let scope = AccountScope { data_dir, token_store, context: None };
        let context = AccountContext {
            remote_url: url.to_owned(),
            project_id: Some(project.to_owned()),
            ..AccountContext::default()
        };
        let found = self.credentials.find(&scope, &context).await;
        let found = found.map_err(|error| error.to_string())?;
        Ok(with_no_other_sign_in(found.map(|found| found.git_env(url)).unwrap_or_default()))
    }
}
