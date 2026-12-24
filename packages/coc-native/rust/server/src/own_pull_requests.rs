//! What the `create_pull_request` tool asks of the server when no Node server
//! runs (`own_turn_tools`): the repos a chat may open one from, which chat it
//! belongs to, the sandbox that follows it and the mark a refused sign-in
//! leaves on the chat. Coc's `llm-tools/create-pull-request-tool.ts`.
//!
//! [`crate::pull_request_opener`] opens it, and [`crate::pr_watches`] watches
//! it. Without the watches none is offered.

use coc_native_core::llm_tools::run_ready;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::get_workspaces_json;

use crate::chat_database::ChatDatabase;
use crate::own_sandboxes::OwnSandboxes;
use crate::own_turn_tools::Turn;
use crate::services::opened_pull_requests::{bind_one, project_repos};
use crate::services::sandbox_reads::{rule, sandbox_record};
use crate::services::sandbox_service::{blocking, NoHost};
use crate::stores::Stores;

pub struct PullRequests {
    stores: Stores,
    sandboxes: Option<OwnSandboxes>,
}

fn given(args: &[Js], at: usize) -> Option<&Js> {
    args.get(at).filter(|arg| !arg.is_nullish())
}

impl PullRequests {
    pub fn new(stores: Stores, sandboxes: Option<OwnSandboxes>) -> Self {
        Self { stores, sandboxes }
    }

    /// The answer to one of the tool's questions; `None` for another's.
    pub async fn answer(&self, turn: &Turn, op: &str, args: &[Js]) -> Option<Result<Js, String>> {
        let workspace = turn.workspace.clone().unwrap_or_default();
        let sandbox = workspace.strip_prefix("sandbox-").unwrap_or_default().to_owned();
        let flag = |at: usize| args.get(at).is_some_and(Js::truthy);
        Some(match op {
            "workspaces.list" => self.workspaces().await,
            "projects.members" => match self.chats() {
                Ok(chats) => project_repos(chats, workspace).await,
                Err(error) => Err(error),
            },
            "sandboxes.record" => self.sandbox(sandbox).await,
            "sandboxes.selectRepo" => self.sandbox(sandbox).await.and_then(|record| {
                let name = given(args, 0).cloned().unwrap_or(Js::Undef);
                rule("pullRequests.selectRepo", Js::obj(vec![("record", record), ("name", name)]))
            }),
            // It is open by now: what fails from here on is only logged.
            "sandboxes.recordPullRequest" => {
                let [repo, pull_request] = args else { return None };
                let recorded = match &self.sandboxes {
                    Some(own) => own.opened(&sandbox, repo.clone(), pull_request.clone()).await,
                    None => Err("this server does not keep the sandboxes".to_owned()),
                };
                logged("a sandbox does not follow its new pull request", recorded)
            }
            "pullRequests.bind" => {
                let [repo, origin, number, _] = args else { return None };
                let origin = given(args, 1).map(|_| origin.js_string());
                let target = (repo.js_string(), origin, number.js_string());
                let bound = match self.chats() {
                    Ok(chats) => bind_one(chats, target, turn.chat.clone(), flag(3)).await,
                    Err(error) => Err(error),
                };
                Ok(bound.unwrap_or_else(|error| {
                    eprintln!("[coc-server] a new pull request is not bound to its chat: {error}");
                    Js::Undef
                }))
            }
            "authRefusal.post" => {
                let [provider, step] = args else { return None };
                let asked = Js::obj(vec![("provider", provider.clone()), ("step", step.clone())]);
                let none = Js::Obj(Vec::new());
                let reason = run_ready("decisions.authRefusalReason", &asked, &none, &NoHost);
                let reason = reason?.map_err(|error| error.message);
                let posted = match reason {
                    Ok(reason) => {
                        let args = Js::obj(vec![("reason", reason)]);
                        self.mark("decisions.postAuthRefusal", args, turn).await
                    }
                    Err(error) => Err(error),
                };
                logged("a refused pull request is not marked on its chat", posted)
            }
            "authRefusal.clear" => {
                let none = Js::Obj(Vec::new());
                let cleared = self.mark("decisions.clearAuthRefusal", none, turn).await;
                logged("the mark of a refused pull request stays on its chat", cleared)
            }
            "triggers.available" => Ok(Js::Bool(false)),
            "triggers.autoArm" => Ok(Js::Undef),
            "triggers.autoArmOn" => self.watches_by_default(),
            _ => return None,
        })
    }

    fn chats(&self) -> Result<&ChatDatabase, String> {
        self.stores.chats.as_ref().ok_or_else(|| "the chat database is not here".to_owned())
    }

    async fn workspaces(&self) -> Result<Js, String> {
        let database = self.chats()?.get().ok_or("the chat database is not open")?;
        blocking(move || {
            let all = get_workspaces_json(&database).map_err(|error| error.to_string())?;
            Js::parse(&all).ok_or_else(|| "the workspaces are not JSON".to_owned())
        })
        .await
    }

    async fn sandbox(&self, id: String) -> Result<Js, String> {
        let database = self.chats()?.get().ok_or("the chat database is not open")?;
        blocking(move || sandbox_record(&database, &id)).await
    }

    /// Runs `op` on the decisions of the turn's chat.
    async fn mark(&self, op: &str, args: Js, turn: &Turn) -> Result<(), String> {
        let tools = self.stores.agent_tools.as_ref().ok_or("the agents' tools are not here")?;
        let context = Js::obj(vec![("processId", Js::str(&turn.chat))]);
        tools.run_shared(op, &args, context).await.map(|_| ()).map_err(|error| error.message)
    }

    /// `pullRequests.autoRepairProjectThreads`, which is on unless turned off.
    fn watches_by_default(&self) -> Result<Js, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        let config = live.ok_or("the settings are not open here")?.config;
        let set = config.prop("pullRequests").prop("autoRepairProjectThreads");
        Ok(Js::Bool(set != Js::Bool(false)))
    }
}

fn logged(what: &str, done: Result<(), String>) -> Result<Js, String> {
    if let Err(error) = done {
        eprintln!("[coc-server] {what}: {error}");
    }
    Ok(Js::Undef)
}
