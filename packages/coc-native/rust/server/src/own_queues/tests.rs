use coc_native_core::queue_scheduler::DelayScope;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::ops;
use coc_native_core::store::process_ops::{
    append_turn, get_process_json, register_workspace_json, update_process_json,
};

use super::*;

struct Server {
    queues: OwnQueues,
    directory: tempfile::TempDir,
}

/// Folders as this system resolves them.
fn folder(name: &str) -> String {
    resolve(WIN32, &cwd(), &format!("/coc-queues/{name}"))
}

impl Server {
    /// With the repo `repo` and the Global workspace.
    fn new(config: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let data_dir = directory.path().to_str().unwrap().to_owned();
        let chats = ChatDatabase::default();
        chats.open(&data_dir).unwrap();
        let settings = LiveConfig::default();
        let config = Js::parse(config).unwrap();
        settings.open(&format!("{data_dir}/config.yaml"), Some(config)).unwrap();
        let queues = OwnQueues(Arc::new(Inner {
            queues: TaskQueues::new(chats.clone()),
            chats,
            settings,
            running_work: None,
            data_dir,
            options: QueueOptions::default(),
            state: Mutex::default(),
        }));
        let server = Self { queues, directory };
        server.register("repo", &folder("repo"));
        server.register(GLOBAL_WORKSPACE, &folder("global"));
        server
    }

    /// The same data after a restart.
    fn restarted(self, options: QueueOptions) -> Self {
        let Self { queues, directory } = self;
        let (settings, data_dir) = (queues.0.settings.clone(), queues.0.data_dir.clone());
        drop(queues);
        let chats = ChatDatabase::default();
        chats.open(&data_dir).unwrap();
        let queues = OwnQueues(Arc::new(Inner {
            queues: TaskQueues::new(chats.clone()),
            chats,
            settings,
            running_work: None,
            data_dir,
            options,
            state: Mutex::default(),
        }));
        queues.restore().unwrap();
        Self { queues, directory }
    }

    async fn change(&self, op: &str, args: Value) {
        let args = args.to_string();
        self.ask("queue-change", json!({ "queue": 1, "op": op, "args": args })).await;
    }

    fn task(&self, id: &str) -> Js {
        let task = self.queues.0.queues.read(Some(1), |queue| queue.tasks.task(id).cloned());
        task.into_iter().flatten().next().unwrap_or(Js::Undef)
    }

    fn database(&self) -> Database {
        self.queues.0.database().unwrap()
    }

    fn register(&self, id: &str, root: &str) {
        let workspace = json!({ "id": id, "name": id, "rootPath": root });
        register_workspace_json(&self.database(), &workspace.to_string()).unwrap();
    }

    async fn ask(&self, name: &str, body: Value) -> Value {
        self.queues.answer(name, &body).await.unwrap().unwrap().expect("a body it knows")
    }

    async fn add(&self, task: Value) -> String {
        let answer = self.ask("queue-add", json!({ "task": task.to_string() })).await;
        answer["id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned()
    }

    fn chat(&self, task: &str) -> Option<Value> {
        let chat = get_process_json(&self.database(), &format!("queue_{task}")).unwrap();
        chat.map(|chat| serde_json::from_str(&chat).unwrap())
    }

    /// `[queue, repo, folder, waiting tasks]` of each queue.
    fn queued(&self) -> Vec<(u64, String, String, Vec<String>)> {
        self.queues.0.queues.read(None, |queue| {
            let ids = queue.tasks.items().map(|task| text(task, "id").to_owned()).collect();
            (queue.id, queue.repo_id.to_owned(), queue.root_path.to_owned(), ids)
        })
    }
}

fn chat_task(payload: Value) -> Value {
    let mut whole = json!({ "kind": "chat", "mode": "autopilot", "workspaceId": "repo" });
    whole.as_object_mut().unwrap().extend(payload.as_object().unwrap().clone());
    json!({ "type": "chat", "priority": "normal", "payload": whole, "config": {} })
}

#[tokio::test]
async fn a_new_chat_is_stored_and_queued_in_its_repo() {
    let server = Server::new(r#"{"defaultProvider":"claude"}"#);
    let mut task = chat_task(json!({
        "prompt": "Fix the build", "customTitle": "Build",
        "context": {
            "spawnedFromProcessId": "queue_parent", "browserMode": true,
            "noteChat": { "notePath": "plans/a.md", "noteTitle": "A", "scope": "per-section" },
        },
    }));
    task["config"]["model"] = "opus".into();
    let id = server.add(task).await;
    assert_eq!(server.queued(), [(1, "repo".into(), folder("repo"), vec![id.clone()])]);
    let chat = server.chat(&id).unwrap();
    for (key, value) in [
        ("status", "queued"),
        ("customTitle", "Build"),
        ("fullPrompt", "Fix the build"),
        ("promptPreview", "Fix the build"),
        ("lastMessagePreview", "Fix the build"),
        ("parentProcessId", "queue_parent"),
        ("workingDirectory", &folder("repo")),
    ] {
        assert_eq!(chat[key], value, "{key}");
    }
    let expected = json!({
        "type": "chat", "queueTaskId": id, "mode": "autopilot", "browserMode": true,
        "initialTurnPending": true, "priority": "normal", "workspaceId": "repo",
        "provider": "claude", "model": "opus",
        "notePath": "plans/a.md", "noteTitle": "A", "noteChatScope": "per-section",
    });
    for (key, value) in expected.as_object().unwrap() {
        assert_eq!(&chat["metadata"][key], value, "{key}");
    }
    let bound = note_chat::get(&server.database(), "repo", "plans").unwrap();
    assert_eq!(bound.unwrap().task_id, id);
}

#[tokio::test]
async fn only_a_new_chat_gets_a_record() {
    let server = Server::new("{}");
    let later = server.add(chat_task(json!({ "prompt": "more", "processId": "queue_a" }))).await;
    assert!(server.chat(&later).is_none());
    let script = json!({
        "type": "run-script", "priority": "low", "config": {},
        "payload": { "kind": "run-script", "script": "true", "workingDirectory": folder("repo/sub") },
    });
    let script = server.add(script).await;
    assert!(server.chat(&script).is_none());
    // A folder in a repo has a queue of its own, which is the repo's.
    let sub = (2, "repo".into(), folder("repo/sub"), vec![script]);
    assert_eq!(server.queued()[1], sub);
    // Without a repo it is the Global workspace's.
    let anywhere = server.add(chat_task(json!({ "prompt": "hi", "workspaceId": "" }))).await;
    let global = (3, GLOBAL_WORKSPACE.into(), folder("global"), vec![anywhere.clone()]);
    assert_eq!(server.queued()[2], global);
    assert_eq!(server.chat(&anywhere).unwrap()["metadata"]["workspaceId"], GLOBAL_WORKSPACE);
}

#[tokio::test]
async fn a_renamed_chat_renames_its_task() {
    let server = Server::new("{}");
    let id = server.add(chat_task(json!({ "prompt": "Fix the build" }))).await;
    let chat = format!("queue_{id}");
    let shown = || {
        let name =
            server.queues.0.queues.read(Some(1), |queue| {
                text(queue.tasks.task(&id).unwrap(), "displayName").to_owned()
            });
        name.concat()
    };
    for (title, name) in [("Build", "Build"), ("", "Fix the build")] {
        let updates = json!({ "customTitle": title }).to_string();
        update_process_json(&server.database(), &chat, &updates, &["customTitle".into()]).unwrap();
        server.queues.renamed(&chat).await.unwrap();
        assert_eq!(shown(), name);
    }
    server.queues.renamed("queue_other").await.unwrap();
}

#[tokio::test]
async fn who_shows_the_queues_hears_whose_changed() {
    let server = Server::new("{}");
    let mut changed = server.queues.tasks().changed_repos();
    let mut heard = || std::iter::from_fn(|| changed.try_recv().ok()).collect::<Vec<_>>();
    server.ask("queue-context", json!({ "repoId": "repo", "create": true })).await;
    heard();
    let id = server.add(chat_task(json!({ "prompt": "hello" }))).await;
    assert_eq!(heard(), ["repo"]);
    server.change("freezeTask", json!([id])).await;
    assert_eq!(heard(), ["repo"]);
    server.ask("queue-context", json!({ "repoId": "repo" })).await;
    assert_eq!(heard(), Vec::<String>::new());
}

#[tokio::test]
async fn a_task_sent_again_is_queued_once() {
    let server = Server::new("{}");
    let mut task = chat_task(json!({ "prompt": "hi", "processId": "queue_a" }));
    task["id"] = "pending-a".into();
    server.add(task.clone()).await;
    let args = json!([task]).to_string();
    let body = json!({ "queue": 1, "op": "enqueue", "args": args });
    assert_eq!(server.ask("queue-change", body).await, json!({ "results": ["pending-a"] }));
    assert_eq!(server.queued()[0].3, ["pending-a"]);
}

#[tokio::test]
async fn queues_come_back_after_a_restart() {
    let server = Server::new("{}");
    let mut ids = Vec::new();
    for prompt in ["begun", "ran", "done", "a", "b"] {
        ids.push(server.add(chat_task(json!({ "prompt": prompt }))).await);
    }
    let [begun, ran, done, a, b] = ids.try_into().unwrap();
    server.change("markStarted", json!([done])).await;
    server.change("markCompleted", json!([done])).await;
    server.change("markStarted", json!([ran])).await;
    server.change("markStarted", json!([begun])).await;
    let turn = json!({ "role": "user", "content": "begun", "timeline": [], "timestamp": "" });
    let chat = format!("queue_{begun}");
    append_turn(&server.database(), &chat, Js::from_value(&turn), "").unwrap();
    let metadata = json!({ "metadata": { "queueTaskId": begun } }).to_string();
    update_process_json(&server.database(), &chat, &metadata, &["metadata".into()]).unwrap();
    server.change("setTaskDelayMinutes", json!(["autopilot", 5])).await;
    server.change("pauseRepo", json!(["repo", { "taskId": "x", "displayName": "X" }])).await;

    let options = QueueOptions { restart_policy: RestartPolicy::Requeue, ..Default::default() };
    let server = server.restarted(options);
    let (_, repo, root, mut waiting) = server.queued().remove(0);
    assert_eq!((repo, root), ("repo".into(), folder("repo")));
    // What ran goes first.
    waiting[..2].sort();
    assert_eq!(waiting, [begun.clone(), ran.clone(), a, b]);
    // One goes on after its first message, the other never got that far.
    let of = |id: &str, key: &str| server.task(id).prop("payload").prop(key);
    assert_eq!(of(&begun, "processId"), Js::Str(chat));
    assert_eq!(of(&begun, "historyCutoffTurnIndex"), Js::Num(0.0));
    assert_eq!(of(&ran, "processId"), Js::Undef);
    let task = server.task(&ran);
    assert_eq!((text(&task, "status"), text(&task, "priority")), ("queued", "high"));
    assert_eq!(text(&task, "processId"), format!("queue_{ran}"));
    assert_eq!(server.task(&done), Js::Undef);
    let state = server.queues.0.queues.read(Some(1), |queue| {
        let state = queue.tasks.state();
        (state.is_repo_paused("repo"), state.task_delay_minutes(DelayScope::Autopilot))
    });
    assert_eq!(state, [(true, Some(5.0))]);
    let stored = server.database().prepare("SELECT id FROM queue_tasks").all(&Default::default());
    assert_eq!(stored.unwrap().len(), 4);

    // It starts nothing before it is told to.
    let start = |seen: u64| json!({ "queue": 1, "seen": seen, "item": ran });
    // Made, two settings, what waited and the two that ran.
    assert_eq!(server.ask("queue-start", start(6)).await, json!({ "started": false }));
    server.queues.begin().await.unwrap();
    let started = server.ask("queue-start", start(7)).await;
    assert_eq!(started, json!({ "started": true }));
}

#[tokio::test]
async fn a_task_whose_records_contradict_each_other_fails_alone() {
    let server = Server::new("{}");
    let mut ids = Vec::new();
    for prompt in ["another chat's", "without its workspace", "waits"] {
        let mut task = chat_task(json!({ "prompt": prompt, "workingDirectory": folder("repo") }));
        task["payload"].as_object_mut().unwrap().remove("workspaceId");
        task["repoId"] = "repo".into();
        ids.push(server.add(task).await);
    }
    let [other, cut, waits] = ids.try_into().unwrap();
    server.change("markStarted", json!([other])).await;
    server.change("markStarted", json!([cut])).await;
    let metadata = json!({ "metadata": { "queueTaskId": "x" } }).to_string();
    let (database, chat) = (server.database(), format!("queue_{other}"));
    update_process_json(&database, &chat, &metadata, &["metadata".into()]).unwrap();

    let options = QueueOptions { restart_policy: RestartPolicy::Requeue, ..Default::default() };
    let server = server.restarted(options);
    assert_eq!(server.queued()[0].3, [cut, waits]);
    let failed = server.chat(&other).unwrap();
    let error = "Not continued after the restart: its chat was started by another queue entry";
    assert_eq!([&failed["status"], &failed["error"]], ["failed", error]);
}

#[tokio::test]
async fn a_task_cut_off_ends_when_it_may_not_run_again() {
    let server = Server::new("{}");
    let script = json!({
        "type": "run-script", "priority": "low", "config": {},
        "payload": { "kind": "run-script", "script": "true", "workingDirectory": folder("repo") },
    });
    let id = server.add(script).await;
    server.change("markStarted", json!([id])).await;
    let server = server.restarted(QueueOptions::default());
    assert_eq!(server.queued()[0].3, Vec::<String>::new());
    let stored = server.database().prepare("SELECT id FROM queue_tasks").all(&Default::default());
    assert!(stored.unwrap().is_empty());
}

#[tokio::test]
async fn a_refused_chat_leaves_no_record() {
    let server = Server::new("{}");
    server.ask("queue-context", json!({ "repoId": "repo", "create": true })).await;
    server.ask("queue-change", json!({ "queue": 1, "op": "enterDrainMode", "args": [] })).await;
    let mut task = chat_task(json!({ "prompt": "hi" }));
    task["id"] = "a".into();
    let answer = server.ask("queue-add", json!({ "task": task.to_string() })).await;
    assert!(answer["refused"].is_string(), "{answer}");
    assert!(server.chat("a").is_none());
}

#[tokio::test]
async fn a_repo_s_queue_is_made_when_asked_and_moves_with_it() {
    let server = Server::new(r#"{"features":{"botManagedConversations":true}}"#);
    let asked = |create: bool| json!({ "repoId": "repo", "create": create });
    let context = server.ask("queue-context", asked(false)).await;
    let global = json!({ "globalPaused": false, "globalAutopilotPaused": false });
    let none = json!({ "queue": null, "global": global, "commands": [], "botControl": true });
    assert_eq!(context, none);
    assert_eq!(server.ask("queue-context", asked(true)).await["queue"], 1);
    assert_eq!(server.ask("queue-context", asked(false)).await["queue"], 1);
    let unknown = json!({ "repoId": "other", "create": true });
    assert_eq!(server.ask("queue-context", unknown).await["queue"], Value::Null);

    server.register("repo", &folder("moved"));
    assert_eq!(server.ask("queue-context", asked(false)).await["queue"], 1);
    assert_eq!(server.queued(), [(1, "repo".into(), folder("moved"), vec![])]);
    let stored = server.queues.0.queues.repo_paths().unwrap();
    assert!(stored.contains(&("repo".into(), folder("moved"))), "{stored:?}");
}

#[tokio::test]
async fn new_queues_take_the_settings_of_all() {
    let server = Server::new("{}");
    let paused = json!({ "globalPaused": true, "globalTaskDelayMinutes": 5 });
    let body = json!({ "queue": null, "op": "pause", "args": [null], "global": paused });
    assert_eq!(server.ask("queue-change", body).await, json!({ "results": [] }));
    server.add(chat_task(json!({ "prompt": "hi" }))).await;
    let state =
        server.queues.0.queues.read(None, |queue| {
            (queue.tasks.state().is_paused(), queue.tasks.state().paused_until())
        });
    assert_eq!(state, [(true, None)]);
    let resumed =
        json!({ "queue": null, "op": "resume", "args": [], "global": { "globalPaused": false } });
    assert_eq!(server.ask("queue-change", resumed).await, json!({ "results": [null] }));
    let context = server.ask("queue-context", json!({ "repoId": "" })).await;
    assert_eq!(context["global"]["globalPaused"], false);
    assert_eq!(context["global"]["globalTaskDelayMinutes"].as_f64(), Some(5.0));
}

#[test]
fn a_pause_of_all_queues_ends() {
    let global = json!({
        "globalPaused": true, "globalPausedUntil": 5, "globalPauseSource": "manual",
        "globalAutopilotPaused": true, "globalAutopilotPausedUntil": 9,
    });
    let Value::Object(mut global) = global else { unreachable!() };
    end_pauses(&mut global, 5.0);
    let left = json!({ "globalAutopilotPaused": true, "globalAutopilotPausedUntil": 9 });
    assert_eq!(Value::Object(global), left);
}

#[tokio::test]
async fn starts_a_task_only_when_nothing_changed() {
    let server = Server::new("{}");
    let id = server.add(chat_task(json!({ "prompt": "hi" }))).await;
    // Made, opened for tasks, and one task.
    let start = |seen: u64| json!({ "queue": 1, "seen": seen, "item": id });
    assert_eq!(server.ask("queue-start", start(2)).await, json!({ "started": false }));
    assert_eq!(server.ask("queue-start", start(3)).await, json!({ "started": true }));
    assert_eq!(server.ask("queue-start", start(4)).await, json!({ "started": false }));
    assert_eq!(
        server.ask("queue-cancel", json!({ "task": id })).await,
        json!({ "cancelled": true })
    );
    assert_eq!(
        server.ask("queue-cancel", json!({ "task": "x" })).await,
        json!({ "cancelled": false })
    );
}

#[tokio::test]
async fn a_pause_marker_pauses_its_queue() {
    let server = Server::new("{}");
    server.ask("queue-context", json!({ "repoId": "repo", "create": true })).await;
    let marker = json!({ "queue": 1, "op": "insertPauseMarker", "args": [-1, 2] });
    let marker = server.ask("queue-change", marker).await["results"][0].clone();
    let before = now_millis() as f64;
    let start = json!({ "queue": 1, "seen": 3, "item": marker });
    assert_eq!(server.ask("queue-start", start).await, json!({ "started": true }));
    let until = server.queues.0.queues.read(None, |queue| queue.tasks.state().paused_until());
    assert!(until[0].unwrap() >= before + 2.0 * 3_600_000.0);
    assert!(server.queued()[0].3.is_empty());
}

#[tokio::test]
async fn a_new_chat_s_settings_come_from_the_config() {
    let server = Server::new(
        r#"{"defaultProvider":"codex","browserControl":{"enabled":true},
            "features":{"autoAgentProviderRouting":true},
            "models":{"providers":{"claude":{"effortTiers":{"high":{"model":"m"}}}}}}"#,
    );
    let body = json!({ "workspaceId": "repo", "provider": "claude", "starts": true });
    let answer = server.ask("queue-new-chat", body).await;
    assert_eq!(answer["defaultProvider"], "claude");
    assert_eq!(answer["autoRouting"], true);
    assert_eq!(answer["tiers"]["high"]["model"], "m");
    assert_eq!(answer["models"], Value::Null);
    let off = !disabled_tools(&server.queues.0.data_dir, "repo").contains(&"browser".to_owned());
    assert_eq!(answer["browser"], off);
    let answer = server.ask("queue-new-chat", json!({ "provider": null })).await;
    assert_eq!(
        answer,
        json!({ "autoRouting": true, "defaultProvider": "codex", "browser": false, "tiers": null, "models": null })
    );
}

#[tokio::test]
async fn a_project_keeps_its_live_orchestrator() {
    let server = Server::new("{}");
    let data_dir = server.directory.path().to_str().unwrap().to_owned();
    let create = json!({
        "op": "create", "groupId": "", "workspaces": [], "exclusiveWriter": false,
        "input": { "name": "P", "members": [] },
    });
    let made = ops::run(&data_dir, &Js::from_value(&create), "2026-01-01T00:00:00.000Z").unwrap();
    let project = text(&made, "id").to_owned();
    register_workspace_json(&server.database(), &made.stringify().unwrap()).unwrap();
    let task = || {
        chat_task(json!({
            "prompt": "hi", "workspaceId": project, "context": { "orchestrator": true },
        }))
    };
    let orchestrator = || {
        let group = read_group(&data_dir, &project, false).unwrap();
        text(&group, "orchestratorProcessId").to_owned()
    };
    let first = server.add(task()).await;
    assert_eq!(orchestrator(), format!("queue_{first}"));
    server.add(task()).await;
    assert_eq!(orchestrator(), format!("queue_{first}"));
}

/// The context of a run of the schedule `s1` of the repo `repo`.
fn run_of(schedule: &str) -> Js {
    let context = format!(
        r#"{{"repoId":"repo","fire":{{"trigger":"manual"}},"schedule":{schedule},"defaultModel":null}}"#
    );
    Js::parse(&context).unwrap()
}

async fn schedule_task(server: &Server, task: &Js) -> Value {
    server.ask("schedule-task", json!({ "task": task.stringify() })).await
}

#[tokio::test]
async fn a_schedule_s_new_chat_is_queued_in_its_repo() {
    use coc_native_core::schedules::tasks::prompt_task;
    let server = Server::new("{}");
    let schedule = r#"{"id":"s1","name":"Nightly","target":"plans/nightly.md","mode":"ask"}"#;
    let answer = schedule_task(&server, &prompt_task(&run_of(schedule))).await;
    let id = answer["id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned();
    assert_eq!(server.queued(), [(1, "repo".into(), folder("repo"), vec![id.clone()])]);
    let chat = server.chat(&id).unwrap();
    assert_eq!(chat["workingDirectory"], folder("repo"));
    assert_eq!(chat["metadata"]["workspaceId"], "repo");
}

#[tokio::test]
async fn a_schedule_s_script_with_no_folder_is_queued_with_its_repo() {
    use coc_native_core::schedules::tasks::script_task;
    let server = Server::new("{}");
    let schedule = r#"{"id":"s1","name":"Tidy","target":"echo hi"}"#;
    let task = script_task(&run_of(schedule), &Js::str("run-script"));
    let answer = schedule_task(&server, &task).await;
    let id = answer["id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned();
    // As Node's router finds it; the task keeps its repo and its empty folder.
    assert_eq!(server.queued(), [(1, "repo".into(), folder("repo"), vec![id.clone()])]);
    let kept = server.queues.0.queues.read(None, |q| q.tasks.task(&id).cloned());
    let kept = kept[0].clone().unwrap();
    assert_eq!(kept.prop("repoId"), Js::str("repo"));
    assert_eq!(kept.prop("payload").prop("workingDirectory"), Js::str(""));
    assert!(server.chat(&id).is_none());

    // Without a repo it is this process's folder.
    let gone = task.spread(vec![("repoId", Js::str("gone"))]);
    schedule_task(&server, &gone).await;
    assert_eq!(server.queued()[1].2, resolve(WIN32, &cwd(), &cwd()));
}

#[tokio::test]
async fn a_schedule_run_that_continues_its_chat_is_queued_as_its_next_message() {
    use coc_native_core::schedules::tasks::follow_up_task;
    let server = Server::new("{}");
    let schedule = r#"{"id":"s1","name":"Item","target":"plans/item.md"}"#;
    let task = follow_up_task(&run_of(schedule), &Js::str("queue_earlier"));
    let answer = schedule_task(&server, &task).await;
    let id = answer["id"].as_str().unwrap_or_else(|| panic!("{answer}")).to_owned();
    let kept = server.queues.0.queues.read(None, |q| q.tasks.task(&id).cloned());
    let kept = kept.into_iter().flatten().next().unwrap();
    assert_eq!(kept.prop("payload").prop("processId"), Js::str("queue_earlier"));
    // It goes on with that chat: no new one is made for it.
    assert!(server.chat(&id).is_none());
}

#[tokio::test]
async fn a_schedule_task_its_queue_refuses_says_why() {
    use coc_native_core::schedules::tasks::prompt_task;
    let server = Server::new("{}");
    server.ask("queue-context", json!({ "repoId": "repo", "create": true })).await;
    server.ask("queue-change", json!({ "queue": 1, "op": "enterDrainMode", "args": [] })).await;
    let schedule = r#"{"id":"s1","name":"Nightly","target":"plans/nightly.md"}"#;
    let answer = schedule_task(&server, &prompt_task(&run_of(schedule))).await;
    assert!(answer["error"].is_string(), "{answer}");
    assert_eq!(server.queued()[0].3, Vec::<String>::new());
}

#[tokio::test]
async fn the_queues_finish_before_a_stop_and_what_runs_is_written_down() {
    use coc_native_core::processes::restart_intent::read_restart_intent;
    use std::time::Duration;

    let server = Server::new("{}");
    assert!(server.queues.drain(Duration::ZERO).await, "there is nothing to wait for");

    let server = Server::new("{}");
    let id = server.add(chat_task(json!({ "prompt": "Fix the build" }))).await;
    server.change("markStarted", json!([id])).await;
    let dir = server.directory.path().to_str().unwrap();
    assert_eq!(server.queues.note_cut_off(dir, "restart"), Ok(1));
    let intent = read_restart_intent(dir).unwrap().stringify();
    let intent: Value = serde_json::from_str(&intent).unwrap();
    assert_eq!(intent["reason"], "restart");
    assert_eq!(intent["runs"][0]["processId"], format!("queue_{id}"));
    assert_eq!(intent["runs"][0]["workspaceId"], "repo");

    assert!(!server.queues.drain(Duration::from_millis(50)).await);
    let late = json!({ "task": chat_task(json!({ "prompt": "Later" })).to_string() });
    let refused = server.ask("queue-add", late).await;
    assert_eq!(refused["refused"], "Queue is draining — no new tasks accepted");

    let queues = server.queues.clone();
    let drained = tokio::spawn(async move { queues.drain(Duration::from_secs(30)).await });
    server.change("markCompleted", json!([id])).await;
    assert!(drained.await.unwrap());
    assert_eq!(server.queues.note_cut_off(dir, "shutdown"), Ok(0));
}
