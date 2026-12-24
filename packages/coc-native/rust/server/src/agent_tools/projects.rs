//! What the project tools (`update_project_instructions`, `add_project_repo`,
//! `set_thread_reminder`, `set_thread_resolved`, `project_threads`,
//! `list_projects`, `propose_linked_pull_requests`, `move_thread`) read and change in a project's file, under the
//! lock Node's changes take too, and the request of a project thread to be resolved. The
//! threads in sandboxes are Node's to list, and it posts the card that asks the
//! user for a repo.

use coc_native_core::chat_tools::thread_resolve::ThreadResolveRequests;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::{members_of, read};
use coc_native_core::repo_groups::lock::lock;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repo_groups::{ops, GroupError};
use coc_native_core::sandboxes::local_files::LocalFile;
use coc_native_core::sandboxes::run_reports;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::store::relay::person_wrote_last;
use serde_json::json;

use super::{head, off_thread, parsed, text, AgentTools, BoundHost, ToolError, ToolResult};
use crate::rpc;

fn refused(error: GroupError) -> ToolError {
    ToolError::new(error.to_js().prop("message").js_string())
}

impl AgentTools {
    /// Tells Node of a change; `changed` is nothing when the project is gone.
    async fn announce_project(&self, project: String, changed: Js) -> ToolResult {
        if changed == Js::Undef {
            return Err(ToolError::new("Project not found"));
        }
        let changed = json!({ "projectId": project, "action": "updated" });
        rpc::send_event(self.node()?, "project-changed", &changed).await;
        Ok(Js::Undef)
    }

    /// Adds a repo CoC already has to the project: a registered one as a
    /// member, else by its URL.
    pub(crate) async fn add_to_project(&self, project: String, approval: Js) -> ToolResult {
        let given = |key: &'static str| {
            let value = approval.prop(key);
            value.truthy().then_some((key, value))
        };
        let read_only = approval.prop("readOnly");
        let Some(id) = text(&approval, "workspaceId") else {
            let repo = [("url", approval.prop("location")), ("readOnly", read_only)];
            let repo = repo.into_iter().chain(given("branch")).chain(given("note")).collect();
            let inputs = Js::Arr(vec![Js::obj(repo)]);
            let added = self
                .change_project(project.clone(), "addContextRepos", |_| {
                    Ok(vec![("inputs", inputs)])
                })
                .await?;
            return self.announce_project(project, added).await;
        };
        let note = given("note").map(|(_, note)| note);
        let rules = rpc::query(self.node()?, "project-rules", &json!({})).await;
        let rules = rules
            .map_err(|error| ToolError::new(format!("the CoC server did not answer: {error}")))?;
        let exclusive = Js::Bool(rules["exclusiveWriter"] == true);
        let update = move |project: &Js| {
            let mut members = members_of(project);
            if members.contains(&id) {
                let message = format!("\"{id}\" is already a member of this project");
                return Err(GroupError::Validation(message));
            }
            members.push(id.clone());
            let mut updates = vec![
                ("members", Js::Arr(members.into_iter().map(Js::Str).collect())),
                ("readOnly", Js::obj(vec![(id.as_str(), read_only)])),
            ];
            updates.extend(note.map(|note| ("descriptions", Js::obj(vec![(id.as_str(), note)]))));
            Ok(vec![("updates", Js::obj(updates)), ("exclusiveWriter", exclusive)])
        };
        let added = self.change_project(project.clone(), "update", update).await?;
        self.announce_project(project, added).await
    }

    /// Runs one of `repo_groups`'s changes of `project`, with an input that may
    /// depend on its file; nothing when the project is gone.
    async fn change_project(
        &self,
        project: String,
        op: &'static str,
        input: impl FnOnce(&Js) -> Result<Vec<(&'static str, Js)>, GroupError> + Send + 'static,
    ) -> ToolResult {
        let data_dir = self.data_dir()?;
        let changed = self.database(move |database| {
            let workspaces = parsed(&get_workspaces_json(database)?);
            let now = iso_from_millis(now_millis());
            Ok(lock(&data_dir).and_then(|_held| {
                let current = read(&data_dir, &project, false).unwrap_or(Js::Undef);
                let mut change = input(&current)?;
                change.extend([
                    ("op", Js::str(op)),
                    ("groupId", Js::Str(project)),
                    ("workspaces", workspaces),
                ]);
                ops::run(&data_dir, &Js::obj(change), &now)
            }))
        });
        changed.await?.map_err(refused)
    }
}

impl BoundHost<'_> {
    /// `None`: not an operation answered here.
    pub(super) async fn project_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let first = args.first().cloned().unwrap_or(Js::Undef);
        Some(match op {
            "instructions.read" => self.instructions().await,
            "instructions.write" => self.write_instructions(first).await,
            "threads.mark" => self
                .project(self.own_project())
                .await
                .map(|project| project.prop("threadMarks").prop(&first.js_string())),
            "threads.setMark" => {
                self.change("threads", vec![("input", Js::obj(vec![("mark", first)]))]).await
            }
            // Of the project last read with `projects.other`.
            "threads.marks" => {
                let shown = super::lock(&self.shown_project).clone();
                self.project(shown.unwrap_or_else(|| self.own_project())).await
            }
            "thread.requestResolve" => {
                let (chat, at) = (self.chat.clone(), first.js_string());
                let asked = self.host.tools.database(move |database| {
                    ThreadResolveRequests::new(database.clone())?.request(&chat, &at)
                });
                asked.await.map(|()| Js::Undef)
            }
            "thread.dropResolve" => {
                let chat = self.chat.clone();
                let dropped = self.host.tools.database(move |database| {
                    ThreadResolveRequests::new(database.clone())?.cancel(&chat)
                });
                dropped.await.map(Js::Bool)
            }
            "workspaces.registered" => {
                let known = self.workspaces().await;
                known.map(|known| match known {
                    Js::Arr(known) => Js::Bool(known.iter().any(|w| w.prop("id") == first)),
                    _ => Js::Bool(false),
                })
            }
            "projects.resolveAccess" => {
                let home = coc_base::paths::home_dir().unwrap_or_default();
                let machine = vec![
                    ("request", first),
                    ("hostname", Js::Str(coc_base::logging::hostname())),
                    ("home", Js::Str(home.to_string_lossy().into_owned())),
                ];
                self.change("resolveAccess", machine).await
            }
            "projects.isRegistered" => {
                self.change("isRegisteredAccess", vec![("approval", first)]).await
            }
            "projects.applyAccess" => {
                self.host.tools.add_to_project(self.own_project(), first).await
            }
            "questions.open" => {
                let chat = self.chat.clone();
                let head = self.host.tools.database(move |database| head(database, &chat)).await;
                head.map(|head| head.map_or(Js::Undef, |head| head.prop("pendingAskUser")))
            }
            "linkedPlans.repo" | "linkedPlans.add" => self.linked_plan(op, args).await,
            "threadMoves.files" | "threadMoves.begin" => self.thread_move(op, args).await,
            "projects.other" => self.other_project(first.js_string()).await,
            "projects.orchestrator" => self.orchestrator(first.js_string()).await,
            _ => return None,
        })
    }

    /// Every registered repo and project.
    pub(super) async fn workspaces(&self) -> ToolResult {
        let read = self.host.tools.database(get_workspaces_json);
        Ok(parsed(&read.await?))
    }

    async fn linked_plan(&self, op: &str, args: &[Js]) -> ToolResult {
        let plans = self.host.tools.linked_plans()?;
        let arg = |at: usize| args.get(at).cloned().unwrap_or(Js::Undef);
        let (project, given) = (arg(0).js_string(), arg(1));
        let done = match op {
            "linkedPlans.repo" => {
                plans.repo(&project, given.truthy().then(|| given.js_string())).await
            }
            _ => plans.add(project, given).await.map(|()| Js::Undef),
        };
        done.map_err(ToolError::new)
    }

    async fn thread_move(&self, op: &str, args: &[Js]) -> ToolResult {
        let moves = self.host.tools.thread_moves()?;
        let chat = self.chat.clone();
        let asked = move |database: &Database| {
            person_wrote_last(database, &chat, run_reports::receipt_prefix())
        };
        if !self.host.tools.database(asked).await? {
            return Err(ToolError::new(
                "A thread moves only when the user asks for it, and the last message here is not theirs. Ask them",
            ));
        }
        let arg = |at: usize| args.get(at).cloned().unwrap_or(Js::Undef);
        let (project, thread) = (arg(0).js_string(), arg(1).js_string());
        if op == "threadMoves.files" {
            let (_, files) = moves.local_files(&project, &thread).await.map_err(ToolError::new)?;
            let file = |file: LocalFile| {
                let too_big = Js::Bool(file.too_big());
                Js::obj(vec![("path", Js::Str(file.path)), ("tooBig", too_big)])
            };
            return Ok(Js::Arr(files.into_iter().map(file).collect()));
        }
        let leave_out = match arg(3) {
            Js::Arr(paths) => paths.iter().map(Js::js_string).collect(),
            _ => Vec::new(),
        };
        let begun = moves.begin(&project, &thread, &arg(2).js_string(), leave_out).await;
        begun.map(|_| Js::Undef).map_err(ToolError::new)
    }

    fn own_project(&self) -> String {
        self.context.prop("projectId").js_string()
    }

    /// The project's file, or nothing.
    async fn project(&self, id: String) -> ToolResult {
        let data_dir = self.data_dir()?;
        off_thread(move || read(&data_dir, &id, false).unwrap_or(Js::Undef)).await
    }

    async fn instructions(&self) -> ToolResult {
        let project = self.project(self.own_project()).await?;
        match project {
            Js::Undef => Err(ToolError::new("Project not found")),
            project => Ok(project.prop("instructions")),
        }
    }

    async fn write_instructions(&self, instructions: Js) -> ToolResult {
        let instructions = if instructions.truthy() { instructions } else { Js::Null };
        let updates = Js::obj(vec![("instructions", instructions)]);
        let written = self.change("update", vec![("updates", updates)]).await?;
        self.announce(written).await
    }

    async fn announce(&self, changed: Js) -> ToolResult {
        self.host.tools.announce_project(self.own_project(), changed).await
    }

    /// Runs one of `repo_groups`'s changes of the chat's project; nothing when
    /// the project is gone.
    async fn change(&self, op: &'static str, input: Vec<(&'static str, Js)>) -> ToolResult {
        self.host.tools.change_project(self.own_project(), op, |_| Ok(input)).await
    }

    async fn other_project(&self, id: String) -> ToolResult {
        if !is_group_id(&id) || self.project(id.clone()).await? == Js::Undef {
            return Ok(Js::Undef);
        }
        let orchestrator = self.orchestrator(id.clone()).await?;
        *super::lock(&self.shown_project) = Some(id);
        Ok(Js::obj(vec![("orchestratorProcessId", orchestrator)]))
    }

    /// The project's own chat. One that has no record yet may wait in Node's queue.
    async fn orchestrator(&self, id: String) -> ToolResult {
        if !is_group_id(&id) {
            return Ok(Js::Undef);
        }
        let Some(chat) = text(&self.project(id.clone()).await?, "orchestratorProcessId") else {
            return Ok(Js::Undef);
        };
        let of = chat.clone();
        match self.host.tools.database(move |database| head(database, &of)).await? {
            Some(record) if record.prop("metadata").prop("workspaceId") == Js::str(&id) => {
                Ok(Js::Str(chat))
            }
            Some(_) => Ok(Js::Undef),
            None => self.host.node("projects.orchestrator", vec![Js::Str(id)]).await,
        }
    }
}
