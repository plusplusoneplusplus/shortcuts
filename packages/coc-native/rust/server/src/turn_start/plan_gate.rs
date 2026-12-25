//! A plan whose repo waits for its pull request (`config.prGate`): what coc's
//! `server/queue/implement-plan-pr-gate.ts` does around the two tasks of such a
//! plan. The commits of the first one are written down and handed to a second,
//! which submits them; what that one says is kept with the repo's gate.
//!
//! [`crate::plan_pr_watches`] opens the gate once the pull request is merged.

use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::queue_support::pr_submit::{
    build_prompt, parse_result, plan_reference, PromptInput, SubmitResult,
};
use coc_native_core::transcripts::json::Json;

use super::*;
use crate::plan_pr_watches::annotate;
use crate::services::ralph_starts::head_commit;

const LIST_TIMEOUT_MS: u64 = 10_000;
/// What the task that submits the commits takes from the plan's.
const HANDED_ON: [&str; 6] =
    ["provider", "model", "reasoningEffort", "workingDirectory", "workspaceId", "folderPath"];

/// The gate that holds the repo of a plan's task.
struct Gate {
    repo: String,
    chain: String,
}

impl Gate {
    /// What every operation on it begins with.
    fn names(&self) -> [Js; 2] {
        [Js::str(&*self.repo), Js::str(&*self.chain)]
    }
}

/// What is around the run of a task.
enum Around {
    Nothing,
    Implement(Gate),
    Submit(Gate),
}

impl Inner {
    /// Run a task, with what its plan's gate wants before and after it.
    pub(super) async fn run_gated(
        &self,
        started: &Started,
        lines: &mpsc::UnboundedSender<Value>,
        changed: &(impl Fn(&str) + Send),
    ) -> Value {
        match self.around(started) {
            Around::Nothing => self.run(started, lines, changed).await,
            Around::Submit(gate) => {
                let end = self.run(started, lines, changed).await;
                if end["outcome"] != "done" {
                    return end;
                }
                match self.submitted(started, &gate, &end, changed).await {
                    Ok(()) => end,
                    Err(message) => failed(&message),
                }
            }
            Around::Implement(gate) => {
                let (started, base) = match self.mark_start(started, &gate).await {
                    Ok(marked) => marked,
                    Err(message) => {
                        if let Err(error) = self.keep_unstarted(started, &message).await {
                            eprintln!(
                                "[coc-server] could not record the failed start of a chat: {error}"
                            );
                        }
                        return failed(&message);
                    }
                };
                let end = self.run(&started, lines, changed).await;
                if end["outcome"] != "done" {
                    return end;
                }
                match self.implemented(&started, &gate, base).await {
                    Ok(()) => end,
                    Err(message) => failed(&message),
                }
            }
        }
    }

    fn around(&self, started: &Started) -> Around {
        let marker = started.task.prop("config").prop("prGate");
        let repo = text(&started.task, "repoId");
        let chain = text(&marker, "chainId");
        let holds = self.queues.read(Some(started.queue), |queue| {
            let gate = queue.tasks.state().gates().get(repo);
            gate.filter(|gate| gate.chain_id == chain).map(|gate| gate.implement_task_id.clone())
        });
        let Some(first) = holds.into_iter().flatten().next() else { return Around::Nothing };
        let gate = Gate { repo: repo.to_owned(), chain: chain.to_owned() };
        if text(&marker, "taskKind") == "pr-submit" {
            Around::Submit(gate)
        } else if first == started.id {
            Around::Implement(gate)
        } else {
            // A later message of the plan's chat.
            Around::Nothing
        }
    }

    /// Write down the commit that the plan starts from.
    async fn mark_start(
        &self,
        started: &Started,
        gate: &Gate,
    ) -> Result<(Started, String), String> {
        let folder = working_folder(&started.task.prop("payload"), &started.folder).to_owned();
        let base = head_commit(folder).await;
        let base = base.ok_or("Cannot capture the implement-plan baseline HEAD")?;
        let sha = Js::str(&*base);
        let [repo, chain] = gate.names();
        let args = [repo, chain, Js::str(&*started.id), sha.clone()];
        self.queues.make(started.queue, "recordRepoGateBaseline", &args)?;
        let task = self.mark(started, &started.task, vec![("baselineSha", sha)])?;
        Ok((Started { task, ..started.clone() }, base))
    }

    /// Add `fields` to the gate's marker in the config of `task`, as it is now.
    fn mark(&self, started: &Started, task: &Js, fields: Vec<(&str, Js)>) -> Result<Js, String> {
        let mut config = task.prop("config");
        config.set("prGate", config.prop("prGate").spread(fields));
        let changes = Js::obj(vec![("config", config.clone())]);
        self.queues.make(started.queue, "amendTask", &[Js::str(&*started.id), changes])?;
        let mut task = task.clone();
        task.set("config", config);
        Ok(task)
    }

    /// Keep the commits that the plan made, and queue the task that submits them.
    async fn implemented(
        &self,
        started: &Started,
        gate: &Gate,
        base: String,
    ) -> Result<(), String> {
        let folder = working_folder(&started.task.prop("payload"), &started.folder).to_owned();
        let end = head_commit(folder.clone()).await;
        let end = end.ok_or("Cannot capture the implement-plan ending HEAD")?;
        let commits = match base == end {
            true => Vec::new(),
            false => commits_between(folder, &base, &end).await.map_err(|error| {
                format!("Cannot capture the implement-plan commit range: {error}")
            })?,
        };
        if base != end && commits.is_empty() {
            return Err(format!("No commits found in exact range {base}..{end}"));
        }
        // The turn has chosen its provider and model meanwhile.
        let body = json!({ "queue": started.queue, "task": started.id });
        let task = self.task(&body).map_or_else(|| started.task.clone(), |now| now.task);
        let mut came = vec![
            ("endSha", Js::str(&*end)),
            ("commitShas", Js::Arr(commits.iter().map(|sha| Js::str(&**sha)).collect())),
            ("implementProcessId", Js::str(&*started.chat)),
            (
                "outcome",
                Js::str(if commits.is_empty() { "no-commits" } else { "commits-recorded" }),
            ),
        ];
        if commits.is_empty() {
            came.push(("reason", Js::str("no commits produced")));
        }
        let [repo, chain] = gate.names();
        let args = [repo, chain, Js::str(&*started.id), Js::obj(came.clone())];
        self.queues.make(started.queue, "recordRepoGateCompletion", &args)?;
        let task = self.mark(started, &task, came)?;
        if commits.is_empty() {
            return self.queues.make(started.queue, "releaseRepoGate", &gate.names()).map(drop);
        }
        let submit = submit_task(&task, base, end, commits);
        self.queues.make(started.queue, "enqueue", &[submit])?;
        let [repo, chain] = gate.names();
        let pending = Js::obj(vec![("submissionStatus", Js::str("pending"))]);
        self.queues.make(started.queue, "recordRepoGateSubmission", &[repo, chain, pending])?;
        Ok(())
    }

    /// Keep what the task that submits the commits says it did.
    async fn submitted(
        &self,
        started: &Started,
        gate: &Gate,
        end: &Value,
        changed: &(impl Fn(&str) + Send),
    ) -> Result<(), String> {
        let SubmitResult { status, pr_url, pr_number, error, .. } = submit_result(end);
        let mut said = vec![("submissionStatus", Js::str(status))];
        let url = pr_url.filter(|url| !url.is_empty());
        let mut links = Vec::new();
        links.extend(url.map(|url| ("prUrl", Js::Str(url))));
        let linked = !links.is_empty();
        links.extend(pr_number.map(|number| ("prNumber", Js::Num(number))));
        said.extend(links.iter().cloned());
        let error = error.filter(|error| !error.is_empty());
        said.extend(error.clone().map(|error| ("reason", Js::Str(error))));
        let [repo, chain] = gate.names();
        let args = [repo, chain, Js::obj(said)];
        self.queues.make(started.queue, "recordRepoGateSubmission", &args)?;

        if status == "submitted" && linked {
            let mut mark = vec![("chainId", Js::str(&*gate.chain))];
            mark.extend(links);
            mark.push(("prState", Js::str("open")));
            self.show_open(started, gate, Js::obj(mark), changed).await;
        }
        if status == "failed" {
            let error = error.as_deref().unwrap_or("unknown error");
            let reason = Js::obj(vec![
                ("taskId", Js::str(&*started.id)),
                ("displayName", Js::Str(format!("PR submission failed: {error}"))),
                ("failedAt", now_iso()),
            ]);
            self.queues.make(started.queue, "pauseRepo", &[Js::str(&*gate.repo), reason])?;
        }
        Ok(())
    }

    /// Show the open pull request in the plan's chat.
    async fn show_open(
        &self,
        started: &Started,
        gate: &Gate,
        mark: Js,
        changed: &(impl Fn(&str) + Send),
    ) {
        let warn =
            |why: &str| eprintln!("[PRGate] the plan's chat does not show its pull request: {why}");
        let chat = self.queues.read(Some(started.queue), |queue| {
            let gate = queue.tasks.state().gates().get(&gate.repo);
            gate.and_then(|gate| gate.progress.implement_process_id.clone())
        });
        let Some(chat) = chat.into_iter().flatten().next().filter(|chat| !chat.is_empty()) else {
            return warn("the gate names no chat");
        };
        let of = chat.clone();
        match self.chats.transaction(move |database| annotate(database, &of, mark)).await {
            Ok(true) => changed(&chat),
            Ok(false) => warn(&format!("process {chat} was not found")),
            Err(error) => warn(&error.to_string()),
        }
    }
}

/// The commits after `base` up to `end`, the oldest first.
async fn commits_between(folder: String, base: &str, end: &str) -> Result<Vec<String>, String> {
    let safe_directory = safe_directory::entry_for(&folder).await;
    let args = ["rev-list".to_owned(), "--reverse".to_owned(), format!("{base}..{end}")];
    let list = move || {
        let options = ExecOptions { timeout_ms: LIST_TIMEOUT_MS, ..ExecOptions::exec() };
        RepoGit::open(folder, safe_directory).exec(&args, &options)
    };
    let listed = tokio::task::spawn_blocking(list).await.map_err(|error| error.to_string())?;
    let listed = listed.map_err(|error| error.to_string())?;
    let commits: Vec<String> = listed.split_whitespace().map(str::to_owned).collect();
    let whole = |sha: &String| sha.len() == 40 && sha.bytes().all(|byte| byte.is_ascii_hexdigit());
    match commits.iter().all(whole) {
        true => Ok(commits),
        false => Err("git returned an invalid commit SHA for the implement-plan range".to_owned()),
    }
}

/// The task that submits the commits of the plan's `task`.
fn submit_task(task: &Js, base: String, end: String, commits: Vec<String>) -> Js {
    let payload = task.prop("payload");
    let json = |key| payload.get(key).and_then(Js::stringify).as_deref().and_then(Json::parse);
    let prompt = build_prompt(&PromptInput {
        baseline_sha: base,
        end_sha: end,
        commit_shas: commits,
        plan_reference: plan_reference(json("context").as_ref(), json("prompt").as_ref()),
    });
    let mut asked = vec![
        ("kind", Js::str("chat")),
        ("mode", Js::str("autopilot")),
        ("prompt", Js::Str(prompt)),
    ];
    asked.extend(HANDED_ON.iter().filter_map(|key| Some((*key, payload.get(key)?.clone()))));
    // Its marker names the commits by now.
    let config = task.prop("config");
    let marker = config.prop("prGate").spread(vec![("taskKind", Js::str("pr-submit"))]);
    let config = config.spread(vec![("pauseOnFailure", Js::Bool(true)), ("prGate", marker)]);
    let mut submit = vec![
        ("id", Js::Str(uuid::Uuid::new_v4().to_string())),
        ("type", Js::str("chat")),
        ("priority", task.prop("priority")),
        ("repoId", task.prop("repoId")),
    ];
    submit.extend(task.get("folderPath").map(|folder| ("folderPath", folder.clone())));
    submit.extend([
        ("displayName", Js::str("Submit implementation PR")),
        ("payload", Js::obj(asked)),
        ("config", config),
    ]);
    Js::obj(submit)
}

/// What the reply in `end` says of the pull request.
pub(super) fn submit_result(end: &Value) -> SubmitResult {
    let result = end["result"].as_str().and_then(|result| serde_json::from_str(result).ok());
    let result: Value = result.unwrap_or_default();
    parse_result(result["response"].as_str().unwrap_or_default()).unwrap_or_else(|malformed| {
        let parsed = serde_json::from_str::<serde::de::IgnoredAny>(&malformed.raw);
        let why = parsed.err().map(|error| error.to_string()).unwrap_or_default();
        SubmitResult {
            status: "failed",
            pr_url: None,
            pr_number: None,
            commit_shas: None,
            error: Some(format!("Malformed JSON: {why}")),
        }
    })
}
