//! What a turn gets for the chats around its own when no Node server runs
//! (`own_answers`): the tools that start and message chats and list the
//! servers and projects, those of the chats of a project, the list of threads
//! that the project's own chat starts each turn with, and what these tools
//! look up that no store answers. Coc's `chat-turn-context-builder.ts`,
//! `prompt-builder.ts` and `send-to-conversation-tool.ts`.
//!
//! What they start and send is in [`crate::own_messages`]. Not done here yet, so
//! a call for it says so: a message with images to a chat of this server.

use std::sync::{Arc, OnceLock};

use coc_native_core::agent_rules::models::{merge_effort_tiers, resolve_for_provider};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::executors::orchestrator_profile::EXCLUDED_LLM_TOOLS;
use coc_native_core::executors::turn_context::project_threads_digest_full;
use coc_native_core::llm_tools::{self, Host, HostFuture, ToolError};
use coc_native_core::processes::relay_sender::is_orchestrator;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_project;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    get_conversation_turns_json, get_process_head_json, update_process_json,
};
use serde_json::{json, Value};

use crate::agent_tools::summaries;
use crate::chat_database::ChatDatabase;
use crate::own_changes::OwnChanges;
use crate::own_providers::OwnProviders;
use crate::own_turn_tools::{Offered, Turn};
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::services::sandbox_reads::sandbox_record;
use crate::services::sandbox_service::{blocking, NoHost};
use crate::services::sandbox_threads::{own_threads, reporting_thread, thread_elsewhere};
use crate::services::Registry;
use crate::stores::Stores;
use crate::turn_end::to_value;

/// Where a chat is among the projects.
#[derive(Clone, Default)]
pub struct Place {
    /// The project's own chat, which starts its threads.
    pub orchestrator: bool,
    /// In the folder of a project, or in a sandbox.
    in_project: bool,
    /// The project of a thread, when it is one of this server.
    project: Option<String>,
    /// The thread's project is on another server.
    to_origin: bool,
    in_sandbox: bool,
    /// The repos that can still be added to its sandbox.
    repos: Vec<String>,
}

impl Place {
    /// Of the chat with the record `head` in `workspace`.
    pub fn of(database: &Database, head: &Js, workspace: Option<&str>) -> Result<Self, String> {
        let Some(workspace) = workspace else { return Ok(Self::default()) };
        let orchestrator = is_orchestrator(head);
        if is_group_id(workspace) {
            let project = (!orchestrator).then(|| workspace.to_owned());
            return Ok(Self { orchestrator, in_project: true, project, ..Self::default() });
        }
        let Some(sandbox) = workspace.strip_prefix("sandbox-") else {
            return Ok(Self { orchestrator, ..Self::default() });
        };
        let record = sandbox_record(database, sandbox)?;
        let (local, origin) = (record.prop("local").truthy(), record.prop("origin"));
        let project = match origin.prop("project") {
            Js::Str(project) if local => Some(project),
            _ => None,
        };
        let repos = match record.prop("available") {
            Js::Arr(repos) if record.prop("status") == Js::str("ready") => repos,
            _ => Vec::new(),
        };
        Ok(Self {
            orchestrator,
            in_project: true,
            project,
            to_origin: !local && origin.prop("server").truthy(),
            in_sandbox: true,
            repos: repos.iter().map(|repo| repo.prop("name").js_string()).collect(),
        })
    }

    fn is_thread(&self) -> bool {
        self.in_project && !self.orchestrator
    }

    /// Which of a tool's definitions the turn gets, and what is filled in.
    pub fn options(&self) -> Js {
        let own = Js::Bool(self.is_thread());
        let repos = Js::Arr(self.repos.iter().map(Js::str).collect());
        Js::obj(vec![("projectThread", own.clone()), ("ownThread", own), ("repos", repos)])
    }

    /// The tools the chat never gets.
    pub fn excluded(&self) -> &'static [&'static str] {
        if self.orchestrator {
            EXCLUDED_LLM_TOOLS
        } else {
            &[]
        }
    }

    /// The tools for the chats, projects and servers around, on the server with
    /// this identity and name. `asked` when the
    /// turn has a message that a chat app may have sent.
    pub fn messages(
        &self,
        chat: &str,
        workspace: Option<&str>,
        (identity, name): (&str, &str),
        asked: bool,
    ) -> Vec<Offered> {
        let of = |mut context: Value| {
            if let Some(workspace) = workspace {
                context["workspaceId"] = json!(workspace);
            }
            context
        };
        let yes = [
            "post",
            "cancel",
            "ralph",
            "trackJobs",
            "validateProvider",
            "projects",
            "remoteProjects",
            "threads",
            "remoteThread",
            "reporting",
            "threadModel",
            "runOn",
            "servers",
            "remotePost",
            "remoteCancel",
            "remoteAuto",
            "remoteValidate",
        ];
        let mut can: Value = yes.iter().map(|what| ((*what).to_owned(), json!(true))).collect();
        can["origin"] = json!(asked);
        let mut send =
            of(json!({ "parentProcessId": chat, "serverIdentity": identity, "can": can }));
        if self.is_thread() {
            let mut thread = json!({ "toOrigin": self.to_origin });
            if let Some(project) = &self.project {
                thread["projectId"] = json!(project);
            }
            send["projectThread"] = thread;
        }
        let mut tools = vec![("send_message", send.clone())];
        if !self.is_thread() {
            tools.push(("cancel_thread", send));
        }
        tools.extend([
            ("list_workspaces", of(json!({}))),
            ("list_projects", of(json!({ "can": { "projects": true } }))),
            ("list_remote_servers", of(json!({ "serverName": name }))),
            ("update_remote_server", json!({})),
        ]);
        // One in a sandbox could close or delete its own.
        if !self.in_sandbox {
            tools.push(("manage_sandbox", json!({})));
        }
        if !self.repos.is_empty() {
            tools.push(("add_sandbox_repo", of(json!({}))));
        }
        tools
    }

    /// The tools of the chats of a project, which no setting turns off. `whole`
    /// is false for the chats with tools of their own, `asks` when the user can
    /// be asked, `linked` while linked pull requests are on, `moves` while
    /// threads can be moved.
    pub fn tools(
        &self,
        chat: &str,
        workspace: &str,
        whole: bool,
        asks: bool,
        linked: bool,
        moves: bool,
    ) -> Vec<Offered> {
        let (of_chat, of_project) =
            (json!({ "processId": chat }), json!({ "projectId": workspace }));
        let mut tools = Vec::new();
        if self.orchestrator && whole {
            let own = json!({
                "projectId": workspace, "orchestratorProcessId": chat, "can": { "summaries": true },
            });
            tools.push(("project_threads", own));
        }
        if self.in_project || self.orchestrator {
            let decisions = ["request_decision", "close_decision"];
            tools.extend(decisions.map(|tool| (tool, of_chat.clone())));
        }
        if self.orchestrator {
            let marks = ["set_thread_reminder", "set_thread_resolved"];
            tools.extend(marks.map(|tool| (tool, of_project.clone())));
        }
        if self.is_thread() {
            let own = json!({ "processId": chat, "ownThread": true });
            tools.push(("set_thread_resolved", own));
        }
        if self.orchestrator && whole {
            tools.push(("update_project_instructions", of_project));
            let own = json!({ "projectId": workspace, "processId": chat, "can": { "ask": asks } });
            tools.push(("add_project_repo", own));
            if linked {
                let own = json!({ "projectId": workspace, "processId": chat });
                tools.push(("propose_linked_pull_requests", own));
            }
            if moves {
                let own = json!({ "projectId": workspace, "processId": chat });
                tools.push(("move_thread", own));
            }
        }
        tools
    }
}

/// What the tools above look up, and the list of a project's threads.
#[derive(Clone)]
pub struct Projects {
    pub stores: Stores,
    pub data_dir: String,
    pub providers: Arc<OwnProviders>,
    pub changes: Arc<OwnChanges>,
    /// The calls this process serves, known once it does.
    pub served: Arc<OnceLock<Registry>>,
}

/// An argument that is there.
fn given(args: &[Js], at: usize) -> Option<&Js> {
    args.get(at).filter(|arg| !arg.is_nullish())
}

impl Projects {
    /// The answer to a tool's question; `None` for one that is not known here.
    pub async fn answer(&self, turn: &Turn, op: &str, args: &[Js]) -> Option<Result<Js, String>> {
        let first = args.first().map(Js::js_string).unwrap_or_default();
        let project = turn.workspace.as_deref().unwrap_or_default();
        Some(match op {
            "chats.autoCompactTokens" => self
                .config()
                .map(|all| all.prop("chat").prop("orchestratorThreadAutoCompactTokens")),
            "threads.list" => self.threads(&first).await.map(Js::Arr),
            "threads.sandboxLinks" => self.threads(project).await.map(Js::Arr),
            "threads.remote" => {
                // Asked with a chat's id alone, it is about the turn's project.
                let (project, target) = match given(args, 1) {
                    Some(target) => (first, target.clone()),
                    None => (project.to_owned(), Js::obj(vec![("processId", Js::Str(first))])),
                };
                self.read(move |database| thread_elsewhere(database, &project, &target)).await
            }
            "threads.reporting" => {
                self.reporting(first, given(args, 1).cloned().unwrap_or(Js::Undef)).await
            }
            "threads.projectChat" => match &turn.place.project {
                Some(project) => {
                    self.project(project).await.map(|project| project.prop("orchestratorProcessId"))
                }
                None => Ok(Js::Undef),
            },
            "projects.threadModel" => {
                self.project(&first).await.map(|project| project.prop("models").prop("threads"))
            }
            "projects.runOn" => {
                self.project(&first).await.map(|project| project.prop("runOn").prop("serverId"))
            }
            "servers.projectDefault" => {
                self.project(project).await.map(|project| project.prop("runOn").prop("serverId"))
            }
            "threads.start" => self.start_thread(args.first()?).await,
            "origin.send" => {
                let content = args.get(1).map(Js::js_string).unwrap_or_default();
                self.to_origin(turn, first, content).await
            }
            "projects.register" => self.register(args.first()?).await,
            "projects.abandon" => {
                let text = |at: usize| args.get(at).map(Js::js_string).unwrap_or_default();
                self.abandon(&first, &text(1), &text(2)).await
            }
            "projects.sendRemote" => Ok(self.send_remote(args.first()?).await),
            "ralph.launch" => Ok(self.launch_ralph(args.first()?).await),
            "projects.orchestrator" => self.queued_orchestrator(&first).await,
            "providers.autoRouting" => self
                .config()
                .map(|all| all.prop("features").prop("autoAgentProviderRouting"))
                .map(|on| Js::Bool(on == Js::Bool(true))),
            "providers.validate" => self.providers.unavailable(&first).and_then(|answer| {
                match answer["unavailable"].as_str() {
                    Some(why) => Err(why.to_owned()),
                    None => Ok(Js::Undef),
                }
            }),
            "providers.fits" => {
                let model = args.get(1).unwrap_or(&Js::Undef);
                resolve_for_provider(&Js::Str(first), model)
                    .map(|known| Js::Bool(!known.prop("coerced").truthy()))
            }
            "providers.tier" => {
                let tier = args.get(1).map(Js::js_string).unwrap_or_default();
                self.tier(&first, &tier)
            }
            "messaging.origin" => {
                let asked = self.stores.messaging.as_ref().zip(turn.relay.as_deref());
                let origin = asked.and_then(|(app, request)| app.origin(&turn.chat, request));
                Ok(origin.unwrap_or(Js::Undef))
            }
            "jobs.track" => {
                let job = args.first().unwrap_or(&Js::Undef);
                let tracked = match &self.stores.messaging {
                    Some(messaging) => messaging.track(job).await,
                    None => Err("messaging is not here".into()),
                };
                // The chat is on its way already.
                if let Err(error) = tracked {
                    eprintln!("[coc-server] a job's end will not be told: {error}");
                }
                Ok(Js::Undef)
            }
            // What the open pages of other servers show is known to Node only.
            "dashboard.workspaces" | "dashboard.searchChats" => Ok(Js::Undef),
            _ => return None,
        })
    }

    /// The project's threads for the start of a turn of its own chat, or only
    /// what changed since the list the chat's session already has. The rules
    /// are those of coc's `projectThreadsTurnDigest`. Empty when they can't be
    /// listed: the turn goes on without.
    pub async fn digest(&self, chat: &str, project: &str, carries_history: bool) -> String {
        let ctx = json!({
            "projectId": project, "orchestratorProcessId": chat, "can": { "summaries": true },
        });
        let host = Lists { projects: self, project };
        let listed = llm_tools::run("threads.list", &Js::Undef, &Js::from_value(&ctx), &host).await;
        let rows = match listed {
            Ok(rows) => rows,
            Err(error) => {
                eprintln!(
                    "[coc-server] the threads of {project} are not listed: {}",
                    error.message
                );
                return String::new();
            }
        };
        let (chat, given) = (chat.to_owned(), rows.clone());
        let told =
            move |database: &Database| tell_threads(database, &chat, &given, carries_history);
        self.read(told).await.unwrap_or_else(|error| {
            eprintln!("[coc-server] the last list of threads was not used: {error}");
            list_rule("threads.digest", &rows, Vec::new(), now_millis())
                .map(|text| text.js_string())
                .unwrap_or_default()
        })
    }

    fn config(&self) -> Result<Js, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        live.map(|live| live.config).ok_or_else(|| "the settings are not open here".into())
    }

    pub(crate) async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.stores.chats.as_ref().and_then(ChatDatabase::get);
        let database = database.ok_or("the chat database is not open")?;
        blocking(move || work(&database)).await
    }

    /// The project's file; `Undef` when there is none.
    pub(crate) async fn project(&self, id: &str) -> Result<Js, String> {
        if !is_group_id(id) {
            return Ok(Js::Undef);
        }
        let (data_dir, id) = (self.data_dir.clone(), id.to_owned());
        blocking(move || Ok(read_project(&data_dir, &id, false).unwrap_or(Js::Undef))).await
    }

    /// The project's threads in sandboxes.
    pub(crate) async fn threads(&self, project: &str) -> Result<Vec<Js>, String> {
        let (Some(chats), Some(starts)) = (&self.stores.chats, &self.stores.thread_starts) else {
            return Err("this server does not keep the threads in sandboxes".into());
        };
        let (rows, moved) = own_threads(chats, starts, project).await?;
        if moved {
            self.threads_moved(project);
        }
        Ok(rows)
    }

    pub(crate) fn threads_moved(&self, project: &str) {
        self.changes.tell("sandbox-saved", &json!({ "workspaceId": project }));
    }

    async fn reporting(&self, project: String, target: Js) -> Result<Js, String> {
        let of = project.clone();
        let found = self.read(move |database| reporting_thread(database, &of, &target)).await?;
        let Some((id, reopened)) = found else { return Ok(Js::Undef) };
        if reopened {
            if let Some(starts) = &self.stores.thread_starts {
                starts.reports().changed(&id, false);
            }
            self.threads_moved(&project);
        }
        Ok(Js::Str(id))
    }

    /// The project's own chat, when it has no record yet but its task waits or
    /// runs.
    async fn queued_orchestrator(&self, id: &str) -> Result<Js, String> {
        let chat = self.project(id).await?.prop("orchestratorProcessId").js_string();
        let (Some(task), Some(queues)) = (chat.strip_prefix(QUEUE_PREFIX), &self.stores.queue)
        else {
            return Ok(Js::Undef);
        };
        let live = |task: &Js| {
            task.prop("repoId") == Js::str(id)
                && ["queued", "running"].iter().any(|state| task.prop("status") == Js::str(*state))
        };
        let found = queues.read(None, |queue| queue.tasks.task(task).is_some_and(live));
        Ok(if found.contains(&true) { Js::Str(chat) } else { Js::Undef })
    }

    /// The model and effort of a provider's tier, and the model it can run.
    fn tier(&self, provider: &str, tier: &str) -> Result<Js, String> {
        let stored = self.config()?.prop("models").prop("providers").prop(provider);
        let provider = Js::str(provider);
        let tier = merge_effort_tiers(&provider, &stored.prop("effortTiers")).prop(tier);
        if !tier.truthy() {
            return Ok(Js::Undef);
        }
        let known = resolve_for_provider(&provider, &tier.prop("model"))?;
        Ok(tier.spread(vec![("resolved", known.prop("model")), ("coerced", known.prop("coerced"))]))
    }
}

/// What the list of a project's threads is made of.
struct Lists<'a> {
    projects: &'a Projects,
    project: &'a str,
}

impl Host for Lists<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move {
            let filter = args.into_iter().next().unwrap_or(Js::Undef);
            let answer = match op {
                "threads.marks" => self.projects.project(self.project).await,
                "threads.list" => self.projects.threads(self.project).await.map(Js::Arr),
                "chats.summaries" => {
                    let read = move |database: &Database| {
                        summaries(database, &filter).map_err(|error| error.to_string())
                    };
                    self.projects.read(read).await
                }
                _ => Err(format!("unknown operation {op}")),
            };
            answer.map_err(ToolError::new)
        })
    }
}

/// One of the rules that word a list of threads.
fn list_rule(op: &str, rows: &Js, mut more: Vec<(&str, Js)>, now: i64) -> Result<Js, String> {
    more.extend([("rows", rows.clone()), ("now", Js::Num(now as f64))]);
    let done = llm_tools::run_ready(op, &Js::obj(more), &Js::obj(Vec::new()), &NoHost);
    done.ok_or_else(|| format!("{op} had to wait"))?.map_err(|error| error.message)
}

/// Words the list and keeps what it says for the chat's next turn.
fn tell_threads(
    database: &Database,
    chat: &str,
    rows: &Js,
    carries_history: bool,
) -> Result<String, String> {
    let now = now_millis();
    let entries = list_rule("threads.digestEntries", rows, Vec::new(), now)?;
    let parse = |json: &str| serde_json::from_str::<Value>(json).map_err(|error| error.to_string());
    let told = database.transaction_with(|| {
        let head =
            get_process_head_json(database, chat, true).map_err(|error| error.to_string())?;
        let mut metadata = match &head {
            Some(head) => parse(head)?["metadata"].take(),
            None => Value::Null,
        };
        let turns =
            get_conversation_turns_json(database, chat).map_err(|error| error.to_string())?;
        let turns = parse(&turns)?.as_array().cloned().unwrap_or_default();
        let saved = metadata.get("projectThreadsDigest");
        let compaction = metadata.get("compaction");
        let full = project_threads_digest_full(saved, carries_history, &turns, compaction);
        let (text, state) = if full {
            let state = json!({
                "entries": to_value(&entries),
                "fullAt": iso_from_millis(now),
                "fullTurnCount": turns.len(),
            });
            (list_rule("threads.digest", rows, Vec::new(), now)?, state)
        } else {
            let mut state = saved.cloned().unwrap_or_default();
            let previous = Js::from_value(&state["entries"]);
            let text = list_rule("threads.digestDelta", rows, vec![("previous", previous)], now)?;
            state["entries"] = to_value(&entries);
            (text, state)
        };
        let text = text.js_string();
        if head.is_some() && (full || !text.is_empty()) {
            if !metadata.is_object() {
                metadata = json!({ "type": "chat" });
            }
            metadata["projectThreadsDigest"] = state;
            let change = json!({ "metadata": metadata }).to_string();
            update_process_json(database, chat, &change, &["metadata".to_owned()])
                .map_err(|error| error.to_string())?;
        }
        Ok::<_, String>(text)
    });
    told.map_err(|error| error.to_string())?
}
