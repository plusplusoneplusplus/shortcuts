//! A schedule and what fired it to the queue task that runs it.
//!
//! Ported from coc's `schedule-task-builder.ts`. The context is
//! `{ repoId, schedule, fire?, defaultModel? }`.

use super::fire::payload_block;
use crate::ralph::json::Js;

fn chat_mode(schedule: &Js) -> Option<&'static str> {
    match schedule.prop("mode") {
        Js::Str(mode) => match mode.as_str() {
            "ask" | "plan" | "sentinel" => Some("ask"),
            "autopilot" => Some("autopilot"),
            "ralph" => Some("ralph"),
            _ => None,
        },
        _ => None,
    }
}

/// Which task a schedule runs as; `None` for a target type CoC does not know.
pub fn execution_kind(schedule: &Js) -> Option<&'static str> {
    let target_type = schedule.prop("targetType");
    if !target_type.truthy() || target_type == Js::str("prompt") {
        return Some(if chat_mode(schedule) == Some("ralph") { "ralph" } else { "prompt" });
    }
    (target_type == Js::str("script")).then_some("script")
}

/// The folder a run writes to: the schedule's, else the workspace's tasks.
pub fn output_folder(repo_id: &str, schedule: &Js) -> String {
    let folder = schedule.prop("outputFolder");
    if folder.truthy() {
        folder.js_string()
    } else {
        format!("~/.coc/repos/{repo_id}/tasks")
    }
}

/// The instruction prompt: output folder, instruction file, the repo event's
/// identifying fields (which CoC derived itself), then the fire text wrapped
/// as untrusted data.
pub fn prompt(repo_id: &str, schedule: &Js, fire: &Js) -> String {
    let event = fire.prop("event");
    let event_line = if event.truthy() {
        let field = |key: &str| event.prop(key).js_string();
        format!(
            "\n\nThis run was started by the repo event {}.{} on {} #{} ({}).",
            field("event"),
            field("action"),
            field("repo"),
            field("number"),
            field("url")
        )
    } else {
        String::new()
    };
    format!(
        "Output folder: {}\n\nFollow the instruction {}.{event_line}{}",
        output_folder(repo_id, schedule),
        schedule.prop("target").js_string(),
        payload_block(fire)
    )
}

struct Context {
    repo_id: Js,
    schedule: Js,
    prompt: String,
}

impl Context {
    fn new(ctx: &Js) -> Self {
        let (repo_id, schedule) = (ctx.prop("repoId"), ctx.prop("schedule"));
        let prompt = prompt(&repo_id.js_string(), &schedule, &ctx.prop("fire"));
        Self { repo_id, schedule, prompt }
    }

    fn mode(&self) -> Js {
        Js::str(chat_mode(&self.schedule).unwrap_or("autopilot"))
    }

    fn chat_context(&self) -> Js {
        Js::obj(vec![
            ("files", Js::Arr(vec![self.schedule.prop("target")])),
            ("scheduleId", self.schedule.prop("id")),
            ("scheduleParams", self.schedule.prop("params")),
        ])
    }

    fn display_name(&self, tag: &str) -> Js {
        Js::Str(format!("[{tag}] {}", self.schedule.prop("name").js_string()))
    }
}

/// The task of a prompt schedule that starts a new chat.
pub fn prompt_task(ctx: &Js) -> Js {
    let run = Context::new(ctx);
    Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", run.mode()),
                ("workspaceId", run.repo_id.clone()),
                ("prompt", Js::str(run.prompt.as_str())),
                ("provider", run.schedule.prop("provider")),
                ("context", run.chat_context()),
                ("workingDirectory", Js::str("")),
            ]),
        ),
        ("config", Js::obj(vec![("model", ctx.prop("defaultModel"))])),
        ("displayName", run.display_name("Schedule")),
        ("repoId", run.repo_id.clone()),
    ])
}

/// The task of a run that continues an earlier run's chat (`one-per-item`):
/// the same prompt as a follow-up turn. The chat keeps its provider and model.
pub fn follow_up_task(ctx: &Js, process_id: &Js) -> Js {
    let run = Context::new(ctx);
    Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("processId", process_id.clone()),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", run.mode()),
                ("workspaceId", run.repo_id.clone()),
                ("prompt", Js::str(run.prompt.as_str())),
                ("processId", process_id.clone()),
                ("context", run.chat_context()),
            ]),
        ),
        ("config", Js::Obj(Vec::new())),
        ("displayName", run.display_name("Schedule")),
        ("repoId", run.repo_id.clone()),
    ])
}

/// The task of a script schedule. `kind` is the queue's script task kind.
pub fn script_task(ctx: &Js, kind: &Js) -> Js {
    let (repo_id, schedule) = (ctx.prop("repoId"), ctx.prop("schedule"));
    let directory = match schedule.prop("params").prop("workingDirectory") {
        Js::Undef | Js::Null => Js::str(""),
        directory => directory,
    };
    Js::obj(vec![
        ("type", kind.clone()),
        ("priority", Js::str("normal")),
        (
            "payload",
            Js::obj(vec![
                ("kind", kind.clone()),
                ("script", schedule.prop("target")),
                ("workingDirectory", directory),
                ("scheduleId", schedule.prop("id")),
            ]),
        ),
        ("config", Js::Obj(Vec::new())),
        (
            "displayName",
            Js::Str(format!("[Schedule:script] {}", schedule.prop("name").js_string())),
        ),
        ("repoId", repo_id),
    ])
}
