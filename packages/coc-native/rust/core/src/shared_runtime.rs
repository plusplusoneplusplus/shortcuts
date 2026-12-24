//! Remaining browser/server lifecycle helpers. Provider I/O stays with the host.

use regress::Regex;
use serde_json::{json, Value};
use url::Url;

use crate::transcripts::js_trim;

/// How the status line of a chat starts whose turn left a command running.
pub(crate) const RESIDUAL_PREFIX: &str = "Reply finished \u{b7} still running: ";
pub const SANDBOX_CLOSED: &str =
    "This thread's sandbox was closed. Start a new thread to continue.";
pub const STOPPED_MESSAGE: &str = "This stopped chat cannot be continued because the saved SDK session could not be resumed. Start a new chat manually.";
/// The error of a turn whose agent never took the message.
pub const PROMPT_NOT_DELIVERED_REASON: &str = "Your message did not reach the agent: the turn ended before it took the message, also after one automatic retry.";
const COLORS: &[&str] = &["purple", "green", "amber", "blue", "red", "pink"];

pub fn constants() -> Value {
    let mut values = json!({
        "taskOrder":["chat","runWorkflow","runScript","prClassification","dreamRun"],
        "TaskDefs": {
            "chat": {"kind":"chat","label":"Chat","exclusive":false,"visible":true},
            "runWorkflow": {"kind":"run-workflow","label":"Run Workflow","exclusive":true,"visible":true},
            "runScript": {"kind":"run-script","label":"Run Script","exclusive":true,"visible":true},
            "prClassification": {"kind":"pr-classification","label":"PR Classification","exclusive":false,"visible":false},
            "dreamRun": {"kind":"dream-run","label":"Dream Run","exclusive":false,"visible":true}
        },
        "RESTART_RESUME_WAKEUP_PREFIX":"restart-resume_",
        "RESTART_RESUME_METADATA_KEY":"restartResume",
        "RESIDUAL_TASKS_STATUS_PREFIX":RESIDUAL_PREFIX,
        "ASK_USER_TEXTAREA_MAX_BYTES":32768,
        "CHAT_FOLDER_COLORS":COLORS,
        "DEFAULT_CHAT_FOLDER_COLOR":"blue",
        "MAX_CHAT_FOLDER_NAME_LENGTH":60,
        "SANDBOX_CLOSED_MESSAGE":SANDBOX_CLOSED,
        "STOPPED_CHAT_STRICT_RESUME_FAILED_REASON":"strict-resume-failed",
        "STOPPED_CHAT_STRICT_RESUME_FAILED_MESSAGE":STOPPED_MESSAGE,
        "PROMPT_NOT_DELIVERED_REASON":PROMPT_NOT_DELIVERED_REASON
    });
    let order = ["chat", "runWorkflow", "runScript", "prClassification", "dreamRun"];
    let valid: Vec<_> = order
        .iter()
        .map(|key| &values["TaskDefs"][key])
        .filter(|task| task["visible"] == true)
        .collect();
    let labels = valid
        .iter()
        .map(|task| (task["kind"].as_str().unwrap().to_string(), task["label"].clone()))
        .collect::<serde_json::Map<_, _>>();
    let kinds = valid.iter().map(|task| task["kind"].clone()).collect::<Vec<_>>();
    values["VISIBLE_TASK_TYPE_LABELS"] = Value::Object(labels);
    values["VALID_ENQUEUE_KIND_VALUES"] = Value::Array(kinds);
    values
}

fn text(value: &Value) -> &str {
    value.as_str().map(js_trim).unwrap_or("")
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|n| n != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}
fn regex(source: &str) -> Regex {
    Regex::new(source).expect("Runtime helper regex is valid")
}
fn replace_all(input: &str, source: &str, replacement: &str) -> String {
    let re = regex(source);
    let mut output = String::new();
    let mut start = 0;
    for hit in re.find_iter(input) {
        output.push_str(&input[start..hit.start()]);
        output.push_str(replacement);
        start = hit.end();
    }
    output.push_str(&input[start..]);
    output
}
fn bare(name: &str) -> &str {
    name.strip_prefix("mcp__coc_llm_tools__")
        .unwrap_or(name)
        .strip_prefix("coc_llm_tools-")
        .unwrap_or(name.strip_prefix("mcp__coc_llm_tools__").unwrap_or(name))
}
fn clip(input: &str, max: usize, ellipsis: bool) -> Vec<u16> {
    let mut units: Vec<_> = input.encode_utf16().collect();
    if units.len() <= max {
        return units;
    }
    let end = if ellipsis { max - 1 } else { max };
    units.truncate(end);
    if ellipsis {
        while units.last().is_some_and(|unit| {
            char::from_u32(*unit as u32).is_some_and(|ch| js_trim(&ch.to_string()).is_empty())
        }) {
            units.pop();
        }
        units.push(0x2026);
    }
    units
}
fn normalized(value: &Value) -> String {
    js_trim(&replace_all(value.as_str().unwrap_or(""), r"\s+", " ")).into()
}

fn read_context(value: &Value, pull_request: bool) -> Value {
    let Some(object) = value.as_object() else { return Value::Null };
    let key = if pull_request { "prId" } else { "commitHash" };
    let identifier = object.get(key).map_or(String::new(), |value| {
        if pull_request && value.is_number() {
            value.to_string()
        } else {
            text(value).into()
        }
    });
    if identifier.is_empty() {
        return Value::Null;
    }
    let mut result = serde_json::Map::new();
    result.insert(key.into(), Value::String(identifier));
    for key in
        if pull_request { &["repoId", "prTitle", "originId"][..] } else { &["commitMessage"][..] }
    {
        if let Some(value) = object.get(*key).filter(|value| !text(value).is_empty()) {
            result.insert((*key).into(), value.clone());
        }
    }
    if pull_request {
        if let Some(value) =
            object.get("prNumber").filter(|value| value.as_f64().is_some_and(f64::is_finite))
        {
            result.insert("prNumber".into(), value.clone());
        }
    }
    Value::Object(result)
}

fn restart_state(metadata: &Value) -> Value {
    let state = &metadata["restartResume"];
    if (state.is_object() || state.is_array())
        && state["wakeupId"].is_string()
        && state["firesAt"].is_string()
        && state["attempt"].is_number()
    {
        state.clone()
    } else {
        Value::Null
    }
}

fn plain_failure(value: &Value) -> Value {
    let Some(message) = value.as_str().filter(|s| !s.is_empty()) else { return value.clone() };
    let re = Regex::with_flags(r"^\s*(?:Error:\s*)?(?:[\w .-]*? error:\s*)?Working directory\s+(.+?)\s+does not exist or is not a directory\.?\s*$", "i").expect("valid sandbox error");
    if let Some(hit) = re.find(message) {
        let directory = &message[hit.group(1).unwrap()];
        if Regex::with_flags(r"[\\/]sandboxes[\\/]sb[0-9a-f]+(?:[\\/]|$)", "i")
            .expect("valid sandbox path")
            .find(directory)
            .is_some()
        {
            return Value::String(SANDBOX_CLOSED.into());
        }
    }
    value.clone()
}

fn tool_status(name: &Value, args: &Value) -> Value {
    let name = bare(name.as_str().unwrap_or(""));
    let silent = [
        "report_intent",
        "suggest_follow_ups",
        "react",
        "update_checklist",
        "update_todos",
        "TodoWrite",
        "todo_list",
        "TaskCreate",
        "TaskUpdate",
        "TaskList",
        "TaskGet",
        "task_complete",
        "read_bash",
        "write_bash",
        "stop_bash",
        "list_bash",
        "read_powershell",
        "write_powershell",
        "stop_powershell",
        "list_powershell",
    ];
    if name.is_empty() || silent.contains(&name) {
        return Value::Null;
    }
    let choose = |keys: &[&str]| {
        keys.iter()
            .find_map(|key| args.get(*key).filter(|v| !v.is_null()))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let description = normalized(&args["description"]);
    let description = regex(r"[.;:]+$")
        .find(&description)
        .map_or(description.clone(), |hit| description[..hit.start()].into());
    let status = if [
        "bash",
        "Bash",
        "powershell",
        "shell",
        "run_in_terminal",
        "exec_command",
        "command_execution",
    ]
    .contains(&name)
    {
        if !description.is_empty() {
            format!("Running: {description}")
        } else {
            let command = normalized(&choose(&["command", "cmd"]));
            let end =
                regex(r" (?:&&|\|\||;) ").find(&command).map_or(command.len(), |hit| hit.start());
            if end > 0 {
                format!("Running: {}", &command[..end])
            } else {
                "Running a command".into()
            }
        }
    } else if ["task", "Task", "Agent"].contains(&name) {
        if description.is_empty() {
            "Running a subagent".into()
        } else {
            format!("Subagent: {description}")
        }
    } else {
        let path = normalized(&choose(&["path", "file_path", "filePath", "notebook_path"]));
        let base = path.rsplit(['/', '\\']).find(|s| !s.is_empty()).unwrap_or(&path);
        if ["view", "Read", "read_file", "read"].contains(&name) {
            if path.is_empty() {
                "Reading files".into()
            } else {
                format!("Reading {base}")
            }
        } else if [
            "edit",
            "Edit",
            "str_replace",
            "str_replace_editor",
            "create",
            "Write",
            "write",
            "apply_patch",
            "MultiEdit",
            "NotebookEdit",
        ]
        .contains(&name)
        {
            if path.is_empty() {
                "Editing files".into()
            } else {
                format!("Editing {base}")
            }
        } else if ["grep", "Grep", "glob", "Glob", "rg", "search", "file_search"].contains(&name) {
            let pattern = normalized(&choose(&["pattern", "query"]));
            if pattern.is_empty() {
                "Searching files".into()
            } else {
                format!("Searching: {pattern}")
            }
        } else if ["web_fetch", "WebFetch", "fetch"].contains(&name) {
            let url = normalized(&args["url"]);
            if url.is_empty() {
                "Fetching a page".into()
            } else {
                let host = Url::parse(&url)
                    .ok()
                    .and_then(|url| {
                        url.host_str().map(|host| match url.port() {
                            Some(port) => format!("{host}:{port}"),
                            None => host.into(),
                        })
                    })
                    .unwrap_or(url);
                format!("Fetching {host}")
            }
        } else if !description.is_empty() {
            description
        } else {
            format!("Using {}", name.strip_prefix("mcp__").unwrap_or(name).replace("__", " "))
        }
    };
    json!(clip(&status, 120, true))
}

fn status(value: &Value) -> Option<&'static str> {
    match value.as_str()? {
        "done" | "completed" | "complete" => Some("done"),
        "in_progress" | "in-progress" | "active" => Some("in_progress"),
        "pending" | "blocked" | "todo" | "not_started" => Some("pending"),
        _ => None,
    }
}
fn parsed(value: &Value) -> Value {
    value.as_str().map_or_else(|| value.clone(), |s| serde_json::from_str(s).unwrap_or(Value::Null))
}
fn call_name(call: &Value) -> &str {
    bare(
        call.get("toolName")
            .filter(|v| !v.is_null())
            .or_else(|| call.get("name"))
            .and_then(Value::as_str)
            .unwrap_or(""),
    )
}
fn checklist_from_call(call: &Value) -> Value {
    if call["status"] != "completed" {
        return Value::Null;
    }
    let name = call_name(call);
    if !["update_checklist", "TodoWrite", "todo_list", "update_todos"].contains(&name) {
        return Value::Null;
    }
    let args = parsed(&call["args"]);
    let mut steps = Vec::new();
    let mut current = false;
    let items = args[if name == "update_checklist" {
        "steps"
    } else if name == "todo_list" {
        "items"
    } else {
        "todos"
    }]
    .as_array();
    for item in items.into_iter().flatten() {
        if name == "todo_list" && text(&item["text"]).is_empty() {
            continue;
        }
        let (label, state) = match name {
            "update_checklist" => (
                text(&item["text"]),
                item["status"].as_str().filter(|s| ["done", "in_progress", "pending"].contains(s)),
            ),
            "TodoWrite" => {
                let state = status(&item["status"]);
                let active = text(&item["activeForm"]);
                (
                    if state == Some("in_progress") && !active.is_empty() {
                        active
                    } else {
                        text(&item["content"])
                    },
                    state,
                )
            }
            "todo_list" => {
                let state = if truthy(&item["completed"]) {
                    "done"
                } else if current {
                    "pending"
                } else {
                    current = true;
                    "in_progress"
                };
                (text(&item["text"]), Some(state))
            }
            _ => {
                let title = text(&item["title"]);
                (
                    if title.is_empty() { text(&item["description"]) } else { title },
                    Some(status(&item["status"]).unwrap_or("pending")),
                )
            }
        };
        if !label.is_empty() {
            if let Some(state) = state {
                steps.push(json!({"text":label,"status":state}));
            }
        }
    }
    if steps.is_empty() {
        return Value::Null;
    }
    let mut result = json!({"steps":steps});
    if name == "update_checklist" && !text(&args["title"]).is_empty() {
        result["title"] = json!(text(&args["title"]));
    }
    result
}

fn has_args(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !js_trim(s).is_empty() && js_trim(s) != "{}")
        || value.as_object().is_some_and(|o| !o.is_empty())
        || value.as_array().is_some_and(|a| !a.is_empty())
}
fn ordered_calls(turn: &Value) -> Vec<Value> {
    let timeline: Vec<_> = turn["timeline"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("toolCall").filter(|v| truthy(v)))
        .collect();
    let source: Vec<_> = if timeline.is_empty() {
        turn["toolCalls"].as_array().into_iter().flatten().collect()
    } else {
        timeline
    };
    let mut calls: Vec<Value> = Vec::new();
    let mut keys = Vec::new();
    for (i, call) in source.into_iter().enumerate() {
        let key = call["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map_or_else(|| format!("#{i}"), Into::into);
        if let Some(index) = keys.iter().position(|old| old == &key) {
            let mut next = call.clone();
            if !has_args(&next["args"]) && has_args(&calls[index]["args"]) {
                next["args"] = calls[index]["args"].clone();
            }
            calls[index] = next;
        } else {
            keys.push(key);
            calls.push(call.clone());
        }
    }
    calls
}
fn latest_checklist(turns: &Value) -> Value {
    let mut list = Value::Null;
    let mut tasks: Vec<Value> = Vec::new();
    for turn in turns.as_array().into_iter().flatten() {
        if turn["role"] != "assistant" {
            continue;
        }
        if list["steps"]
            .as_array()
            .is_some_and(|steps| steps.iter().all(|step| step["status"] == "done"))
        {
            list = Value::Null;
            tasks.clear();
        }
        for call in ordered_calls(turn) {
            let snapshot = checklist_from_call(&call);
            if !snapshot.is_null() {
                list = snapshot;
                continue;
            }
            if call["status"] == "failed" {
                continue;
            }
            let args = parsed(&call["args"]);
            match call_name(&call) {
                "TaskCreate" if !text(&args["subject"]).is_empty() => {
                    let result = parsed(&call["result"]);
                    let id = result["task"]["id"]
                        .as_str()
                        .map(Into::into)
                        .or_else(|| {
                            result["task"]["id"]
                                .is_number()
                                .then(|| result["task"]["id"].to_string())
                        })
                        .or_else(|| {
                            call["result"].as_str().and_then(|s| {
                                regex(r"#\s*(\w+)")
                                    .find(s)
                                    .map(|hit| s[hit.group(1).unwrap()].into())
                            })
                        })
                        .unwrap_or_else(|| (tasks.len() + 1).to_string());
                    tasks.push(json!({"id":id,"subject":text(&args["subject"]),"activeForm":text(&args["activeForm"]),"status":"pending"}));
                }
                "TaskUpdate" => {
                    let id = args["taskId"].as_str().map_or_else(
                        || {
                            if args["taskId"].is_null() {
                                "".into()
                            } else {
                                args["taskId"].to_string()
                            }
                        },
                        Into::into,
                    );
                    let Some(index) = tasks.iter().position(|task| task["id"] == id) else {
                        continue;
                    };
                    if args["status"] == "deleted" {
                        tasks.remove(index);
                    } else {
                        for key in ["subject", "activeForm"] {
                            if !text(&args[key]).is_empty() {
                                tasks[index][key] = json!(text(&args[key]));
                            }
                        }
                        if let Some(state) = status(&args["status"]) {
                            tasks[index]["status"] = json!(state);
                        }
                    }
                }
                _ => continue,
            }
            list = if tasks.is_empty() {
                Value::Null
            } else {
                json!({"steps":tasks.iter().map(|task| json!({
                    "text":if task["status"] == "in_progress" && !text(&task["activeForm"]).is_empty() { &task["activeForm"] } else { &task["subject"] },
                    "status":task["status"]
                })).collect::<Vec<_>>()})
            };
        }
    }
    list
}

pub fn call(operation: &str, args: &Value) -> Result<Value, &'static str> {
    Ok(match operation {
        "getTaskDef" => constants()["TaskDefs"]
            .as_object()
            .unwrap()
            .values()
            .find(|entry| entry["kind"] == args[0])
            .cloned()
            .unwrap_or(Value::Null),
        "readCommitChatContext" => read_context(&args[0], false),
        "readPullRequestChatContext" => read_context(&args[0], true),
        "getStoppedChatResumeState" => args[0]["metadata"]["stoppedChatResume"]
            .as_object()
            .map(|_| args[0]["metadata"]["stoppedChatResume"].clone())
            .unwrap_or(Value::Null),
        "getStoppedChatResumeUnavailableMessage" => {
            let state = &args[0]["metadata"]["stoppedChatResume"];
            if state.is_object()
                && state["resumable"] == false
                && state["reason"] == "strict-resume-failed"
            {
                json!(if text(&state["message"]).is_empty() {
                    STOPPED_MESSAGE
                } else {
                    text(&state["message"])
                })
            } else {
                Value::Null
            }
        }
        "readRestartResumeState" => restart_state(&args[0]),
        "readPendingRestartResume" => {
            let state = restart_state(&args[0]);
            if !args[1].is_null() && args[1] != "failed" || truthy(&state["fired"]) {
                Value::Null
            } else {
                state
            }
        }
        "formatResidualTasksStatus" => {
            let tasks = args[0].as_array().ok_or("Expected residual task list")?;
            let names: Vec<_> = tasks
                .iter()
                .map(|task| {
                    let description = text(&task["description"]);
                    let kind = text(&task["type"]);
                    if !description.is_empty() {
                        description
                    } else if !kind.is_empty() {
                        kind
                    } else {
                        "task"
                    }
                })
                .collect();
            let shown = if names.is_empty() {
                "0 tasks".into()
            } else {
                names.iter().take(3).copied().collect::<Vec<_>>().join(", ")
            };
            let more =
                if names.len() > 3 { format!(" +{} more", names.len() - 3) } else { String::new() };
            json!(clip(&format!("{RESIDUAL_PREFIX}{shown}{more}"), 200, false))
        }
        "isResidualTasksStatus" => {
            json!(args[0].as_str().is_some_and(|s| s.starts_with(RESIDUAL_PREFIX)))
        }
        "plainChatFailure" => plain_failure(&args[0]),
        "isSandboxClosedFailure" => {
            json!(truthy(&args[0]) && plain_failure(&args[0]) == SANDBOX_CLOSED)
        }
        "normalizeChatFolderName" => {
            if !args[0].is_string() {
                json!({"ok":false,"error":"Body must contain name: string"})
            } else {
                let name = replace_all(args[0].as_str().unwrap(), r"[\r\n]+", " ");
                let name = js_trim(&name);
                if name.is_empty() {
                    json!({"ok":false,"error":"Folder name must not be empty"})
                } else if name.encode_utf16().count() > 60 {
                    json!({"ok":false,"error":"Folder name must be at most 60 characters"})
                } else {
                    json!({"ok":true,"value":name})
                }
            }
        }
        "normalizeChatFolderColor" => {
            if args[0].as_str().is_some_and(|s| COLORS.contains(&s)) {
                json!({"ok":true,"value":args[0]})
            } else {
                json!({"ok":false,"error":format!("Folder color must be one of: {}", COLORS.join(", "))})
            }
        }
        "textareaAnswerError" => {
            if !args[0].is_string() || args[0] == "" {
                json!("Textarea answers must be non-empty strings. Use Skip to discard a draft.")
            } else if args[0].as_str().unwrap().len() > 32768 {
                json!("Textarea answers must be at most 32 KiB of UTF-8 text.")
            } else {
                Value::Null
            }
        }
        "isDraftEdited" => json!(
            args[0].as_str().ok_or("Expected draft answer")?.replace("\r\n", "\n")
                != args[1].as_str().unwrap_or("").replace("\r\n", "\n")
        ),
        "isChecklistToolName" => json!([
            "update_checklist",
            "TodoWrite",
            "todo_list",
            "update_todos",
            "TaskCreate",
            "TaskUpdate",
            "TaskList",
            "TaskGet"
        ]
        .contains(&bare(args[0].as_str().unwrap_or("")))),
        "checklistFromCall" => checklist_from_call(&args[0]),
        "latestChecklist" => latest_checklist(&args[0]),
        "currentChecklistStep" => latest_checklist(&args[0])["steps"]
            .as_array()
            .and_then(|steps| steps.iter().find(|step| step["status"] == "in_progress"))
            .map_or(Value::Null, |step| step["text"].clone()),
        "toolActivityStatus" => tool_status(&args[0], &args[1]),
        "normalizeDraftText" => {
            json!(args[0].as_str().ok_or("Expected draft text")?.replace("\r\n", "\n"))
        }
        "clampChatFolderNameInput" => json!(clip(
            &replace_all(args[0].as_str().ok_or("Expected folder name")?, r"[\r\n]+", " "),
            60,
            false
        )),
        "restartStateValid" | "pendingRestartValid" => {
            let valid = args[0]["object"] == true
                && args[0]["wakeupId"].is_string()
                && args[0]["firesAt"].is_string()
                && args[0]["attemptIsNumber"] == true;
            json!(
                valid
                    && (operation != "pendingRestartValid"
                        || (args[1].is_null() || args[1] == "failed")
                            && !truthy(&args[0]["fired"]))
            )
        }
        "stoppedStateValid" => json!(args[0] == true && args[1] == false),
        _ => return Err("Unknown runtime helper"),
    })
}
