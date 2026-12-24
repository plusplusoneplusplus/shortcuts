//! What the artifact, canvas and comment tools read and write: the records
//! under the data directory, each change under a lock Node's changes take too;
//! the diff comments in the chat database; and the web page comments, which
//! only a server that owns their store answers. Node hears of what the open
//! pages have to show.

use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_native_core::canvas::fsx::Failure;
use coc_native_core::canvas::ids::MAX_ARTIFACT_FILE_BYTES;
use coc_native_core::canvas::{js, CanvasStore};
use coc_native_core::canvas_extensions::generated::{list_generated_packages, read_source};
use coc_native_core::canvas_extensions::instances::{check_instance, InstanceCheck};
use coc_native_core::canvas_extensions::Owner;
use coc_native_core::comments::stored::{diff_comment_key, StoredComments, StoredKind};
use coc_native_core::comments::{page_service, JsJson};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_skills::node_path;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::ops;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::transcripts::json::Json;
use serde_json::json;

use super::{head, off_thread, parsed, text, AgentTools, BoundHost, ToolError, ToolResult};
use crate::kusto::to_js;
use crate::rpc;
use crate::services::comment_service::log_skipped;

const DIFF_TIMEOUT: Duration = Duration::from_secs(10);

fn failed(failure: Failure) -> ToolError {
    ToolError::new(failure.message)
}

/// The JSON text without the fields that are not set.
fn stored(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".to_owned())
}

fn to_json(value: &Js) -> Json {
    js::parse(&stored(value)).unwrap_or(Json::Null)
}

fn list(records: &[Json]) -> Js {
    Js::Arr(records.iter().map(to_js).collect())
}

/// Puts the replies `answered` adds, and that it resolves its comment, on the
/// comments as they are `now`.
fn with_replies(now: Vec<Json>, answered: &[Json]) -> Vec<Json> {
    let id = |value: &Json| js::str_of(js::get(value, "id")).map(str::to_owned);
    let replies = |comment: &Json| {
        js::get(comment, "replies").and_then(Json::as_array).unwrap_or_default().to_vec()
    };
    let merged = now.into_iter().map(|mut comment| {
        let Some(answer) = answered.iter().find(|answer| id(answer) == id(&comment)) else {
            return comment;
        };
        let mut all = replies(&comment);
        let known: Vec<_> = all.iter().map(id).collect();
        let new: Vec<Json> =
            replies(answer).into_iter().filter(|reply| !known.contains(&id(reply))).collect();
        if new.is_empty() {
            return comment;
        }
        all.extend(new);
        js::set(&mut comment, "replies", Json::Arr(all));
        for key in ["status", "updatedAt"] {
            let resolves = js::str_of(js::get(answer, "status")) == Some("resolved");
            if let Some(value) = js::get(answer, key).filter(|_| key != "status" || resolves) {
                js::set(&mut comment, key, value.clone());
            }
        }
        comment
    });
    merged.collect()
}

impl BoundHost<'_> {
    /// `None`: not an operation answered here.
    pub(super) async fn document_answer(&self, op: &str, args: &[Js]) -> Option<ToolResult> {
        let arg = |index: usize| args.get(index).cloned().unwrap_or(Js::Undef);
        let id = arg(0).js_string();
        Some(match op {
            "canvas.get" => {
                self.records(move |store, workspace| {
                    Ok(store.get_canvas(workspace, &id)?.map_or(Js::Undef, |record| to_js(&record)))
                })
                .await
            }
            "canvas.create" => {
                let owner = vec![
                    ("workspaceId", self.context.prop("workspaceId")),
                    ("processId", self.context.prop("processId")),
                    ("editor", Js::str("ai")),
                ];
                let input = to_json(&arg(0).spread(owner));
                self.records(move |store, _| {
                    store.create_canvas(&input, &now()).map(|record| to_js(&record))
                })
                .await
            }
            "canvas.update" => {
                let change = to_json(&arg(1).spread(vec![("editor", Js::str("ai"))]));
                self.records(move |store, workspace| {
                    let done = store.update_canvas(workspace, &id, &change, &now())?;
                    Ok(to_js(&done.to_json()))
                })
                .await
            }
            "canvas.comments" => {
                self.records(move |store, workspace| {
                    let comments = store.read_comments(workspace, &id)?;
                    Ok(comments.map_or(Js::Undef, |comments| list(&comments)))
                })
                .await
            }
            "canvas.saveComments" => {
                let answered = to_json(&arg(1)).as_array().unwrap_or_default().to_vec();
                self.records(move |store, workspace| {
                    store.update_comments::<Failure>(workspace, &id, |now| {
                        Ok(Some(Json::Arr(with_replies(now, &answered))))
                    })?;
                    Ok(Js::Undef)
                })
                .await
            }
            "files.read" => self.read_file(id, arg(1) == Js::str("base64")).await,
            "extensions.instance" => {
                let record = arg(0);
                let field = |key: &str| record.prop(key).js_string();
                let invalid =
                    || ToolError::new(format!("Invalid canvas extension record: {}", field("id")));
                match check_instance(&field("type"), &field("content")) {
                    InstanceCheck::Valid(instance) => Ok(to_js(&instance)),
                    InstanceCheck::NotExtension => {
                        Err(ToolError::new("Not a Copilot extension canvas"))
                    }
                    InstanceCheck::Syntax | InstanceCheck::Invalid => Err(invalid()),
                }
            }
            "extensions.packages" => self.packages().await,
            "git.exec" => self.git(arg(0)).await,
            "comments.resolved" => match self.host.node_turn {
                Some((turn, _)) => self.host.tools.mark_comment(turn, id),
                None => return None,
            },
            "diffComments.add" => self.add_diff_comment(arg(0), arg(1)).await,
            // Node keeps this list for its tests alone.
            "diffComments.added" => Ok(Js::Undef),
            _ => return None,
        })
    }

    /// Runs `work` on the records of the chat's workspace, off the async threads.
    async fn records(
        &self,
        work: impl FnOnce(&CanvasStore, &str) -> Result<Js, Failure> + Send + 'static,
    ) -> ToolResult {
        let (data_dir, workspace) = (self.data_dir()?, self.workspace());
        let done = off_thread(move || {
            // One for each call: a store does not lock out its own threads.
            let store = CanvasStore::new(&data_dir);
            let done = work(&store, &workspace);
            log_skipped(&store);
            done
        });
        done.await?.map_err(failed)
    }

    fn workspace(&self) -> String {
        self.context.prop("workspaceId").js_string()
    }

    async fn packages(&self) -> ToolResult {
        let data_dir = self.data_dir()?;
        let owner = Owner { workspace_id: self.workspace(), process_id: self.chat.clone() };
        let packages = off_thread(move || list_generated_packages(&data_dir, &owner)).await?;
        packages.map(|packages| list(&packages)).map_err(failed)
    }

    /// A file in the temp folder, the chat's repo or its project's repos, or the
    /// folder the chat works in.
    async fn read_file(&self, path: String, base64: bool) -> ToolResult {
        let (data_dir, workspace) = (self.data_dir()?, self.workspace());
        let chat = text(self.context, "processId");
        let read = self.host.tools.database(move |database| {
            let workspaces = parsed(&get_workspaces_json(database)?);
            let mut roots = vec![std::env::temp_dir().to_string_lossy().into_owned()];
            if is_group_id(&workspace) {
                let members = Js::obj(vec![
                    ("op", Js::str("resolveMembers")),
                    ("groupId", Js::str(&workspace)),
                    ("workspaces", workspaces.clone()),
                ]);
                if let Ok(Js::Arr(members)) = ops::run(&data_dir, &members, "") {
                    let members = members.iter().filter(|member| !member.prop("stale").truthy());
                    roots.extend(members.filter_map(|member| text(member, "rootPath")));
                }
            }
            if let Js::Arr(workspaces) = &workspaces {
                let own = workspaces.iter().find(|own| own.prop("id") == Js::str(&workspace));
                roots.extend(own.and_then(|own| text(own, "rootPath")));
            }
            if let Some(chat) = chat {
                let record = head(database, &chat)?;
                roots.extend(record.and_then(|record| text(&record, "workingDirectory")));
            }
            let cwd = std::env::current_dir().unwrap_or_default();
            let cwd = cwd.to_string_lossy();
            let roots: Vec<_> =
                roots.iter().map(|root| node_path::resolve(&cwd, &[root])).collect();
            Ok(read_source(Some(&path), &roots, u64::from(MAX_ARTIFACT_FILE_BYTES)))
        });
        let bytes = read.await?.map_err(failed)?;
        Ok(Js::Str(match base64 {
            true => STANDARD.encode(bytes),
            false => String::from_utf8_lossy(&bytes).into_owned(),
        }))
    }

    /// Runs a git command in the folder the chat works in.
    async fn git(&self, args: Js) -> ToolResult {
        let folder = self.context.prop("workingDirectory").js_string();
        let Js::Arr(args) = args else { return Err(ToolError::new("git needs its arguments")) };
        let args: Vec<String> = args.iter().map(Js::js_string).collect();
        let safe_directory = safe_directory::entry_for(&folder).await;
        let options =
            ExecOptions { timeout_ms: DIFF_TIMEOUT.as_millis() as u64, ..ExecOptions::exec() };
        let ran =
            off_thread(move || RepoGit::open(folder, safe_directory).exec(&args, &options)).await?;
        ran.map(Js::Str).map_err(|error| ToolError::new(error.to_string()))
    }

    async fn add_diff_comment(&self, context: Js, comment: Js) -> ToolResult {
        let workspace = self.workspace();
        let fields = JsJson::parse(&stored(&comment.spread(vec![("context", context)])));
        let fields = fields.map_err(|_| ToolError::new("the comment is not JSON"))?;
        let (id, ws) = (uuid::Uuid::new_v4().to_string(), workspace.clone());
        let added = self.host.tools.database(move |database| {
            let now = now_millis();
            let store = StoredComments::new(database.clone(), StoredKind::Diff);
            Ok(store.and_then(|store| store.add(&ws, "", fields, &id, &iso_from_millis(now), now)))
        });
        let added = added.await?.map_err(|error| ToolError::new(error.to_string()))?;
        let added_js = parsed(&added.stringify());
        let changed = json!({
            "workspaceId": workspace, "storageKey": diff_comment_key(&added),
            "action": "added", "commentId": added_js.prop("id").js_string(),
        });
        rpc::send_event(self.host.tools.node()?, "diff-comment-changed", &changed).await;
        Ok(added_js)
    }
}

fn now() -> String {
    iso_from_millis(now_millis())
}

impl AgentTools {
    /// `reply_page_comment`: the store runs the whole tool, so its read and
    /// write are one step.
    pub(super) async fn reply_page_comment(&self, args: &Js, context: &Js) -> ToolResult {
        let (workspace, chat) = (context.prop("workspaceId"), context.prop("processId"));
        let data_dir = self.data_dir()?;
        let call = Js::obj(vec![
            ("ws", workspace.clone()),
            ("chat", chat.clone()),
            ("args", args.clone()),
            ("nowMs", context.prop("nowMs")),
        ]);
        let call = JsJson::parse(&stored(&call)).map_err(|_| ToolError::new("not JSON"))?;
        let done = off_thread(move || page_service::call(&data_dir, "agentReply", &call)).await?;
        let result = parsed(&done.map_err(ToolError::new)?.stringify());
        if result.prop("success").truthy() {
            let changed = json!({
                "workspaceId": workspace.js_string(), "processId": chat.js_string(),
            });
            rpc::send_event(self.node()?, "page-comments-changed", &changed).await;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reply_keeps_what_was_said_meanwhile() {
        let parse = |text: &str| js::parse(text).unwrap().as_array().unwrap().to_vec();
        // As the agent read it, with its own reply.
        let answered = parse(
            r#"[{"id":"a","status":"resolved","updatedAt":"2","replies":[{"id":"1"},{"id":"ai"}]},
                {"id":"b","status":"open","updatedAt":"1","replies":[]}]"#,
        );
        let now = parse(
            r#"[{"id":"a","status":"open","updatedAt":"1","comment":"edited","replies":[{"id":"1"},{"id":"user"}]},
                {"id":"b","status":"resolved","updatedAt":"1","replies":[]},{"id":"new"}]"#,
        );
        let merged = Json::Arr(with_replies(now, &answered));
        let expected = r#"[{"id":"a","status":"resolved","updatedAt":"2","comment":"edited","replies":[{"id":"1"},{"id":"user"},{"id":"ai"}]},{"id":"b","status":"resolved","updatedAt":"1","replies":[]},{"id":"new"}]"#;
        assert_eq!(merged.stringify(), expected);
    }
}
