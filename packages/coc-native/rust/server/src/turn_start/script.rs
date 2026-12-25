//! A task that runs a shell script (`run-script`), such as a scheduled one. Its
//! chat has the script as the user's message and what came of it as the reply.
//! The rules are those of coc's `server/executors/shell-executor.ts` and of
//! what `server/executors/process-lifecycle-runner.ts` does with its result.

use std::time::Duration;

use coc_native_core::executors::{js_trim, title::derive_script_title};
use coc_native_core::forge_queue::executor::task_timeout_ms;
use coc_native_core::processes::restart_intent::is_stale_restart_error;
use coc_native_core::storage_snapshot::{fs::atomic_write_text, layout::repo_data_path};
use coc_native_core::store::tool_output::process_result_text;
use tokio_util::sync::CancellationToken;

use super::*;
use crate::shell_scripts::Ran;
use crate::turn_writes::STOPPED;

/// Where the output of tasks is kept that name no repo for it.
const SHARED: &str = "_shared";

/// What a script came to.
struct Came {
    /// coc's `ShellExecutionResult`.
    json: String,
    response: String,
    error: Option<String>,
}

impl Inner {
    pub(super) async fn run_script(
        &self,
        started: &Started,
        changed: &(impl Fn(&str) + Send),
    ) -> Value {
        // Before anything else, so that no stop is missed.
        let work = self.queues.work_of(&started.id).and_then(|work| work.runs);
        let stop = work.map_or_else(CancellationToken::new, |(cancel, _)| cancel);
        match self.begin(started).await {
            Ok(Start::Turn(_)) => {}
            Ok(Start::Done(result)) => return done(result.map(|result| json!(result))),
            Ok(Start::Stopped) => {
                self.stopped(started).await;
                return cancelled();
            }
            Err(message) => return self.no_script(started, &message).await,
        }
        changed(&started.chat);
        let payload = started.task.prop("payload");
        let script = text(&payload, "script");
        let folder = string(&payload, "workingDirectory").filter(|folder| !folder.is_empty());
        let folder = folder.unwrap_or(&started.folder);
        let limit = match started.task.prop("config").prop("timeoutMs") {
            Js::Num(ms) => Some(ms),
            _ => None,
        };
        let limit = task_timeout_ms(limit).filter(|ms| *ms > 0.0);
        let wait = limit.and_then(|ms| Duration::try_from_secs_f64(ms / 1000.0).ok());
        let ran = match self.scripts.run(script, Some(folder), wait, &stop).await {
            Ok(ran) => ran,
            Err(message) => return self.no_script(started, &message).await,
        };
        let result = result_of(script, folder, limit, &ran);
        let stopped = !self.still_runs(started);
        if let Err(error) = self.keep_result(started, &result, stopped).await {
            eprintln!("[coc-server] could not record what a script came to: {error}");
        }
        match result.error {
            _ if stopped => cancelled(),
            Some(error) => {
                let whole = Js::parse(&result.json).unwrap_or(Js::Undef);
                let args = [Js::str(&*started.id), Js::obj(vec![("result", whole)])];
                if let Err(error) = self.queues.make(started.queue, "amendTask", &args) {
                    eprintln!("[coc-server] could not keep the output of a script: {error}");
                }
                failed(&error)
            }
            None => json!({ "outcome": "done", "result": result.json }),
        }
    }

    /// The script never ran.
    async fn no_script(&self, started: &Started, message: &str) -> Value {
        if let Err(error) = self.settle(started, message).await {
            eprintln!("[coc-server] could not record a script that did not start: {error}");
        }
        failed(message)
    }

    /// Store the reply and how the chat ended.
    async fn keep_result(
        &self,
        started: &Started,
        result: &Came,
        stopped: bool,
    ) -> Result<(), String> {
        let file = format!("{}.md", started.chat);
        let file = repo_data_path(&self.data_dir, &format!("{SHARED}/outputs"), &file);
        let written = {
            let (file, response) = (file.clone(), result.response.clone());
            tokio::task::spawn_blocking(move || atomic_write_text(&file, &response)).await
        };
        let written = written.map_err(|error| error.to_string()).and_then(|written| written);
        if let Err(error) = &written {
            eprintln!("[coc-server] the output of a script has no file: {error}");
        }
        let file = written.is_ok().then_some(file);

        let _held = self.locks.hold(&started.chat).await;
        let (chat, task) = (started.chat.clone(), started.task.clone());
        let (json, response, error) =
            (process_result_text(&result.json), result.response.clone(), result.error.clone());
        blocking(&self.database()?, "the end of a script", move |database| {
            database.transaction(|| {
                let Some(now) = head(database, &chat)? else { return Ok(()) };
                let status = string(&now, "status");
                let stopped = stopped || matches!(status, Some("cancelling" | "cancelled"));
                let mut reply = vec![
                    ("role", Js::str("assistant")),
                    ("content", Js::Str(response)),
                    ("timestamp", now_iso()),
                    ("timeline", Js::Arr(Vec::new())),
                ];
                if stopped {
                    reply.push(("interrupted", Js::Bool(true)));
                    reply.push(("interruptionReason", Js::str(STOPPED)));
                }
                append_turn(database, &chat, Js::obj(reply), &iso_from_millis(now_millis()))?;

                let mut fields = Vec::new();
                let outcome = if error.is_some() { Outcome::Failure } else { Outcome::Success };
                if let Some(status) = settled_status(outcome, status, stopped) {
                    fields.extend([("status", Js::str(status)), ("endTime", now_iso())]);
                    match error {
                        Some(error) if status == "failed" => fields.push(("error", Js::Str(error))),
                        _ if status == "completed"
                            && is_stale_restart_error(string(&now, "error")) =>
                        {
                            fields.push(("error", Js::Null));
                        }
                        _ => {}
                    }
                    fields.push(("result", Js::Str(json)));
                }
                fields.extend(file.map(|file| ("rawStdoutFilePath", Js::Str(file))));
                if text(&now, "title").is_empty() {
                    fields.push(("title", title(&task)));
                }
                update(database, &chat, fields)
            })
        })
        .await
    }
}

fn title(task: &Js) -> Js {
    let name = task.prop("displayName");
    if !name.is_nullish() {
        return name;
    }
    let payload = task.prop("payload");
    let script: Vec<u16> = text(&payload, "script").encode_utf16().collect();
    Js::Str(String::from_utf16_lossy(&derive_script_title(&script)))
}

fn result_of(script: &str, folder: &str, limit: Option<f64>, ran: &Ran) -> Came {
    let took = ran.took.as_millis() as f64;
    let success = !ran.timed_out && ran.code == Some(0);
    let error = match ran.code {
        _ if success => None,
        _ if ran.timed_out => {
            let seconds = Js::Num(limit.unwrap_or(took) / 1000.0).js_string();
            Some(format!("Timed out after {seconds} s"))
        }
        Some(code) => Some(format!("Exit code {code}")),
        None => Some("Script terminated".to_owned()),
    };
    let status = match ran.code {
        _ if ran.timed_out => "⏱️ Timed out".to_owned(),
        Some(0) => "✅ Success".to_owned(),
        code => {
            let code = code.map_or_else(|| "null".to_owned(), |code| code.to_string());
            format!("❌ Failed (exit code {code})")
        }
    };
    let mut lines = vec![format!("**Script:** `{script}`")];
    if !folder.is_empty() {
        lines.push(format!("**Working directory:** `{folder}`"));
    }
    lines.push(format!("**Status:** {status}"));
    lines.push(format!("**Duration:** {took}ms"));
    for (name, output) in [("stdout", &ran.stdout), ("stderr", &ran.stderr)] {
        let output = js_trim(output);
        if !output.is_empty() {
            lines.push(format!("\n**{name}:**\n```\n{output}\n```"));
        }
    }
    let response = lines.join("\n");
    let json = Js::obj(vec![
        ("success", Js::Bool(success)),
        ("response", Js::str(&*response)),
        (
            "result",
            Js::obj(vec![
                ("stdout", Js::str(&*ran.stdout)),
                ("stderr", Js::str(&*ran.stderr)),
                ("exitCode", ran.code.map_or(Js::Null, |code| Js::Num(f64::from(code)))),
            ]),
        ),
        ("durationMs", Js::Num(took)),
        ("timedOut", Js::Bool(ran.timed_out)),
    ]);
    Came { json: json.stringify().unwrap_or_default(), response, error }
}
