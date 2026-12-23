//! `coc queue`: submit, list, cancel and show the queue tasks of a running CoC
//! server, as `packages/coc/src/commands/queue.ts` does. The server is asked
//! through its public API ([`super::api`]).

use std::io::{IsTerminal, Read};

use coc_native_core::executors::{js_trim, js_trim_end};
use coc_native_core::forge_skills::node_path::resolve;
use coc_native_core::ralph::json::Js;
use coc_native_core::terminal_sessions::iso_string;

use super::api::{Api, Failure};
use super::console::ask;
use super::parser::Parsed;
use super::{err, out, pad_end, units};

const DEFAULT_SERVER_URL: &str = "http://localhost:4000";
const DEFAULT_LIST_LIMIT: f64 = 20.0;
/// The largest time a `Date` can hold.
const LAST_DATE: f64 = 8.64e15;
const CHAT: &str = "ChatService";

pub fn run(command: &str, parsed: &Parsed) -> u8 {
    let done = Queue::open(parsed).and_then(|queue| match command {
        "submit" => queue.submit(),
        "list" => queue.list(),
        "cancel" => queue.cancel(),
        _ => queue.status(),
    });
    match done {
        Ok(text) => {
            out(&text);
            0
        }
        Err(error) => {
            err(&error.to_string());
            1
        }
    }
}

struct Queue<'a> {
    api: Api,
    parsed: &'a Parsed,
}

/// The text of an option, trimmed; `None` when that leaves nothing.
fn given<'a>(parsed: &'a Parsed, option: &str) -> Option<&'a str> {
    parsed.text(option).map(js_trim).filter(|text| !text.is_empty())
}

/// An option that takes one of a few words.
fn word<'a>(parsed: &'a Parsed, option: &str, allowed: &[&str]) -> Result<Option<&'a str>, String> {
    match given(parsed, option) {
        Some(text) if !allowed.contains(&text) => {
            Err(format!("Invalid {option}: '{text}'. Valid values: {}", allowed.join(", ")))
        }
        text => Ok(text),
    }
}

/// `queue_<task id>`, the chat of a queue task.
fn chat_of(task: &str) -> Js {
    Js::Str(if task.starts_with("queue_") { task.into() } else { format!("queue_{task}") })
}

/// The task as the server keeps it: the message's `details`, and its id.
fn row(task: &Js) -> Js {
    let mut row = task.prop("details");
    if !matches!(row, Js::Obj(_)) {
        row = Js::obj(vec![]);
    }
    row.set("id", Js::Str(cell(&task.prop("id"))));
    row
}

/// `typeof value === 'string' ? value : ''`.
fn cell(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

fn created_at(value: &Js) -> String {
    match value {
        Js::Num(ms) if ms.abs() <= LAST_DATE => iso_string(*ms),
        _ => String::new(),
    }
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

fn not_found() -> Failure {
    Failure::Refused("Task not found".into())
}

impl<'a> Queue<'a> {
    fn open(parsed: &'a Parsed) -> Result<Self, Failure> {
        let saved = std::env::var("COC_SERVER_URL").ok();
        let saved = saved.as_deref().map(js_trim).filter(|url| !url.is_empty());
        let url = given(parsed, "server-url").or(saved).unwrap_or(DEFAULT_SERVER_URL);
        Ok(Self { api: Api::new(url)?, parsed })
    }

    /// Whether `-o json` asks for JSON; `text` is the other format's name.
    fn json(&self, text: &str) -> Result<bool, String> {
        Ok(word(self.parsed, "output", &[text, "json"])? == Some("json"))
    }

    fn submit(&self) -> Result<String, Failure> {
        let request = self.request(prompt(self.parsed.arg(0))?)?;
        let created = self.api.call(CHAT, "CreateChat", &Js::obj(vec![("task", request)]))?;
        let chat = created.prop("chat");
        let task = match chat.prop("queue") {
            Js::Obj(entries) => row(&Js::Obj(entries)),
            _ => {
                let id = cell(&chat.prop("id"));
                Js::obj(vec![("id", Js::str(id.strip_prefix("queue_").unwrap_or(&id)))])
            }
        };
        let id = task.prop("id");
        if !self.json("text")? {
            return Ok(format!("Task queued: {}", cell(&id)));
        }
        let status = match task.prop("status") {
            Js::Str(status) => status,
            _ => "queued".into(),
        };
        Ok(Js::obj(vec![("taskId", id), ("status", Js::Str(status))]).to_json())
    }

    /// The task to queue.
    fn request(&self, prompt: String) -> Result<Js, Failure> {
        if js_trim(&prompt).is_empty() {
            return Err(
                "Prompt is required. Pass a message argument or provide stdin input.".into()
            );
        }
        let parsed = self.parsed;
        let mode = word(parsed, "mode", &["ask", "autopilot"])?.unwrap_or("autopilot");
        let provider = word(parsed, "provider", &["copilot", "codex", "claude", "freehand"])?;
        let priority = word(parsed, "priority", &["low", "normal", "high"])?.unwrap_or("normal");
        let tier = word(parsed, "effort-tier", &["low", "medium", "high"])?;
        let effort = word(parsed, "reasoning-effort", &["low", "medium", "high", "xhigh"])?;
        let workspace = match given(parsed, "workspace-id") {
            Some(id) => id.to_owned(),
            None => self.workspace_here()?,
        };

        let mut payload = Js::obj(vec![
            ("kind", Js::str("chat")),
            ("prompt", Js::Str(prompt)),
            ("mode", Js::str(mode)),
            ("workspaceId", Js::Str(workspace)),
        ]);
        let mut config = Js::obj(vec![]);
        let set = |target: &mut Js, key: &str, value: Option<&str>| {
            if let Some(value) = value {
                target.set(key, Js::str(value));
            }
        };
        set(&mut payload, "provider", provider);
        set(&mut config, "effortTier", tier);
        set(&mut config, "model", given(parsed, "model"));
        set(&mut config, "reasoningEffort", effort);
        let mut request = Js::obj(vec![
            ("type", Js::str("chat")),
            ("priority", Js::str(priority)),
            ("payload", payload),
        ]);
        if config != Js::obj(vec![]) {
            request.set("config", config);
        }
        set(&mut request, "displayName", given(parsed, "display-name"));
        Ok(request)
    }

    /// The registered repo that holds the current folder.
    fn workspace_here(&self) -> Result<String, Failure> {
        let cwd = std::env::current_dir().map_err(|error| error.to_string())?;
        let cwd = cwd.to_string_lossy();
        let listed = self.api.call("ProjectService", "ListRepos", &Js::obj(vec![]))?;
        let repos = listed.prop("repos");
        let repos =
            items(&repos).iter().map(|repo| (cell(&repo.prop("id")), cell(&repo.prop("rootPath"))));
        repo_holding(&cwd, repos.collect()).ok_or_else(|| {
            "No registered CoC workspace matches the current directory. Pass --workspace-id to choose one explicitly.".into()
        })
    }

    fn list(&self) -> Result<String, Failure> {
        let tasks = self.tasks()?;
        Ok(if self.json("table")? { Js::Arr(tasks).to_json() } else { table(&tasks) })
    }

    fn tasks(&self) -> Result<Vec<Js>, Failure> {
        let statuses = ["queued", "running", "completed", "failed", "cancelled"];
        let status = word(self.parsed, "status", &statuses)?;
        let limit = limit(self.parsed.text("limit"))?;
        let repo = match (given(self.parsed, "workspace-id"), given(self.parsed, "repo-id")) {
            (Some(_), Some(_)) => {
                return Err("Pass either --workspace-id or --repo-id, not both.".into())
            }
            (workspace, repo) => workspace.or(repo),
        };
        let mut ask = Js::obj(vec![]);
        if let Some(repo) = repo {
            ask.set("repoId", Js::str(repo));
        }
        let ended = status.filter(|status| !matches!(*status, "queued" | "running"));
        if let Some(status) = ended {
            ask.set("includeHistory", Js::Bool(true));
            ask.set("historyLimit", Js::Num(limit));
            ask.set("historyStatuses", Js::Arr(vec![Js::str(status)]));
        }
        let queue = self.api.call(CHAT, "GetQueue", &ask)?.prop("queue");
        let mut tasks: Vec<Js> = if ended.is_some() {
            items(&queue.prop("history")).iter().map(row).collect()
        } else {
            // A queued item is a task or a pause.
            let queued = queue.prop("queued");
            let queued = items(&queued).iter().map(|item| item.prop("task"));
            let queued = queued.filter(|task| matches!(task, Js::Obj(_)));
            let running = queue.prop("running");
            queued.chain(items(&running).iter().cloned()).map(|task| row(&task)).collect()
        };
        tasks.retain(|task| {
            task.prop("kind") != Js::str("pause-marker")
                && status.is_none_or(|status| task.prop("status") == Js::str(status))
        });
        tasks.truncate(limit as usize);
        Ok(tasks)
    }

    fn task_id(&self) -> Result<&str, Failure> {
        let id = self.parsed.arg(0).map(js_trim).filter(|id| !id.is_empty());
        id.ok_or_else(|| "Task ID is required.".into())
    }

    fn cancel(&self) -> Result<String, Failure> {
        let id = self.task_id()?;
        let mut ask = Js::obj(vec![("id", chat_of(id))]);
        if let Some(reason) = given(self.parsed, "reason") {
            ask.set("reason", Js::str(reason));
        }
        self.api.call(CHAT, "StopChat", &ask)?;
        Ok(format!("Cancelled: {id}"))
    }

    fn status(&self) -> Result<String, Failure> {
        let ask =
            Js::obj(vec![("id", chat_of(self.task_id()?)), ("includeQueueTask", Js::Bool(true))]);
        let found = match self.api.call(CHAT, "GetChat", &ask) {
            Err(Failure::NotFound(_)) => return Err(not_found()),
            found => found?,
        };
        let task = match found.prop("chat").prop("queue") {
            Js::Obj(entries) => row(&Js::Obj(entries)),
            _ => return Err(not_found()),
        };
        if self.json("text")? {
            return Ok(task.to_json());
        }
        let text = |key: &str| cell(&task.prop(key));
        Ok([
            format!("ID:      {}", text("id")),
            format!("Status:  {}", text("status")),
            format!("Type:    {}", text("type")),
            format!("Name:    {}", text("displayName")),
            format!("Created: {}", created_at(&task.prop("createdAt"))),
        ]
        .join("\n"))
    }
}

/// The message, else what the person types, else stdin.
fn prompt(message: Option<&str>) -> Result<String, String> {
    if let Some(message) = message.filter(|message| !js_trim(message).is_empty()) {
        return Ok(message.to_owned());
    }
    let failed = |error: std::io::Error| error.to_string();
    if std::io::stdin().is_terminal() {
        return ask("Prompt: ").map_err(failed);
    }
    let mut bytes = Vec::new();
    std::io::stdin().lock().read_to_end(&mut bytes).map_err(failed)?;
    Ok(js_trim_end(&String::from_utf8_lossy(&bytes)).to_owned())
}

fn limit(text: Option<&str>) -> Result<f64, String> {
    let Some(text) = text.filter(|text| !text.is_empty()) else { return Ok(DEFAULT_LIST_LIMIT) };
    let limit = Js::str(text).to_number();
    if limit.is_finite() && limit.fract() == 0.0 && limit > 0.0 {
        return Ok(limit);
    }
    Err(format!("Invalid limit: '{text}'. Limit must be a positive integer."))
}

/// The repo with the longest root that is `cwd` or holds it.
fn repo_holding(cwd: &str, repos: Vec<(String, String)>) -> Option<String> {
    let compared = |path: &str| {
        let path = resolve(cwd, &[path]);
        let root = resolve(&path, &[if cfg!(windows) { "\\" } else { "/" }]);
        let end = path.trim_end_matches(['/', '\\']).len().max(root.len()).min(path.len());
        let path = &path[..end];
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    };
    let here = compared(cwd);
    let mut roots: Vec<(String, String)> = repos
        .into_iter()
        .filter(|(_, root)| !js_trim(root).is_empty())
        .map(|(id, root)| (id, compared(&root)))
        .collect();
    roots.sort_by_key(|(_, root)| std::cmp::Reverse(units(root)));
    let below = |root: &str| {
        here.strip_prefix(root)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with(std::path::MAIN_SEPARATOR))
    };
    roots.into_iter().find(|(_, root)| below(root)).map(|(id, _)| id)
}

fn table(tasks: &[Js]) -> String {
    let headers = ["ID", "Type", "Status", "Priority", "Display Name", "Created At"];
    let rows: Vec<[String; 6]> = tasks
        .iter()
        .map(|task| {
            let text = |key: &str| cell(&task.prop(key));
            let created = created_at(&task.prop("createdAt"));
            [
                text("id"),
                text("type"),
                text("status"),
                text("priority"),
                text("displayName"),
                created,
            ]
        })
        .collect();
    let widths: [usize; 6] = std::array::from_fn(|column| {
        let cells = rows.iter().map(|row| units(&row[column]));
        cells.chain([units(headers[column])]).max().unwrap_or(0)
    });
    let line = |cells: &[String; 6]| {
        let cells = cells.iter().zip(widths).map(|(cell, width)| pad_end(cell, width));
        cells.collect::<Vec<_>>().join("  ")
    };
    let mut lines =
        vec![line(&headers.map(str::to_owned)), line(&widths.map(|width| "-".repeat(width)))];
    lines.extend(rows.iter().map(line));
    lines.join("\n")
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn picks_the_innermost_repo_around_the_folder() {
        let repos = || {
            [("root", "/repo"), ("sub", "/repo/sub/"), ("near", "/repo/su"), ("none", " ")]
                .map(|(id, root)| (id.to_owned(), root.to_owned()))
                .to_vec()
        };
        assert_eq!(repo_holding("/repo/sub/src", repos()).as_deref(), Some("sub"));
        assert_eq!(repo_holding("/repo/sub", repos()).as_deref(), Some("sub"));
        assert_eq!(repo_holding("/repo/other", repos()).as_deref(), Some("root"));
        assert_eq!(repo_holding("/repository", repos()), None);
    }

    #[test]
    fn takes_only_whole_positive_limits() {
        assert_eq!(limit(None), Ok(20.0));
        assert_eq!(limit(Some("")), Ok(20.0));
        assert_eq!(limit(Some(" 5 ")), Ok(5.0));
        assert_eq!(limit(Some("0x10")), Ok(16.0));
        for wrong in ["0", "-1", "1.5", "many", " "] {
            assert!(limit(Some(wrong)).is_err(), "{wrong}");
        }
    }
}
