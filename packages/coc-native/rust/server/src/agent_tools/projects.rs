//! What the project tools (`update_project_instructions`, `set_thread_reminder`,
//! `set_thread_resolved`, `project_threads`, `list_projects`) read and change in a
//! project's file, under the lock Node's changes take too. The threads in
//! sandboxes and the projects on other servers are Node's to list.

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read;
use coc_native_core::repo_groups::lock::lock;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repo_groups::{ops, GroupError};
use coc_native_core::store::process_ops::get_workspaces_json;
use serde_json::json;

use super::{head, off_thread, parsed, text, BoundHost, ToolError, ToolResult};
use crate::rpc;

fn refused(error: GroupError) -> ToolError {
    ToolError::new(error.to_js().prop("message").js_string())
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
                self.change("threads", ("input", Js::obj(vec![("mark", first)]))).await
            }
            // Of the project last read with `projects.other`.
            "threads.marks" => {
                let shown = super::lock(&self.shown_project).clone();
                self.project(shown.unwrap_or_else(|| self.own_project())).await
            }
            "projects.other" => self.other_project(first.js_string()).await,
            "projects.orchestrator" => self.orchestrator(first.js_string()).await,
            _ => return None,
        })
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
        if self.change("update", ("updates", updates)).await? == Js::Undef {
            return Err(ToolError::new("Project not found"));
        }
        let changed = json!({ "projectId": self.own_project(), "action": "updated" });
        rpc::send_event(self.host.tools.node()?, "project-changed", &changed).await;
        Ok(Js::Undef)
    }

    /// Runs one of `repo_groups`'s changes of the chat's project; nothing when
    /// the project is gone.
    async fn change(&self, op: &'static str, input: (&'static str, Js)) -> ToolResult {
        let (data_dir, project) = (self.data_dir()?, self.own_project());
        let changed = self.host.tools.database(move |database| {
            let workspaces = parsed(&get_workspaces_json(database)?);
            let change = Js::obj(vec![
                ("op", Js::str(op)),
                ("groupId", Js::Str(project)),
                ("workspaces", workspaces),
                input,
            ]);
            let now = iso_from_millis(now_millis());
            Ok(lock(&data_dir).and_then(|_held| ops::run(&data_dir, &change, &now)))
        });
        changed.await?.map_err(refused)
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
