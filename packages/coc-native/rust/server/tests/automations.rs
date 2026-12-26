//! Schedules served by the front: the `schedules` store over the internal
//! channel, and `AutomationService` calls through the proxy with a fake Node
//! server that records what it is asked and told. The answers' bytes are
//! compared with Node's in coc's `rust-front-automations.conformance.test.ts`.

use crate::common;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_native_core::sqlite::Database;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::schedule_run::{upsert_run, ScheduleRunRow};
use coc_native_core::store::trigger::{self, TriggerRecord};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_timers::ChatTimers;
use coc_server::pr_watches::PrWatches;
use coc_server::services::automation_service::automation_id;
use coc_server::stores::Stores;
use serde_json::{json, Value};

use crate::common::{Answers, Front, NodeAnswer};

const CHANGED: &str = "/__coc_internal/v1/event/schedule-changed";

async fn front() -> Front {
    Front::start("AUTOMATION_SERVICE").await
}

/// Have the front open the schedules and the chat database in `dir`.
async fn open(front: &Front, dir: &tempfile::TempDir) {
    for store in ["schedules/open", "sqlite/open"] {
        let answer = front.store(store, json!({ "dataDir": dir.path() })).await;
        assert!(answer.get("result").is_some(), "{store}: {answer}");
    }
}

/// The events and calls that Node got since the last time.
fn told(front: &Front) -> Vec<String> {
    let paths = front.node_got().into_iter().map(|(path, _)| path);
    paths.filter(|path| !path.contains("/query/")).collect()
}

fn wanted() -> Value {
    json!({
        "name": "Daily",
        "triggers": [{ "cron": { "expression": "0 9 * * *" } }],
        "action": { "prompt": "go" },
    })
}

#[tokio::test]
async fn schedules_are_answered_here_once_the_store_is_open() {
    let front = front().await;
    let list = json!({ "repoId": "ws" });
    let closed = front.rpc("AutomationService/ListAutomations", list.clone()).await;
    assert_eq!(closed["code"], "unavailable");

    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    assert_eq!(front.rpc("AutomationService/ListAutomations", list.clone()).await, json!({}));

    // The same refusal, with the same reason, as the Node server gives.
    for (cron, reason) in [("0 25 * * *", "Hour must be 0 to 23"), ("0 9 31 2 *", "never exists")] {
        let mut bad = wanted();
        bad["triggers"] = json!([{ "cron": { "expression": cron } }]);
        let refused = front
            .rpc("AutomationService/CreateAutomation", json!({ "repoId": "ws", "automation": bad }))
            .await;
        assert_eq!(refused["code"], "invalid_argument", "{cron:?}");
        assert!(refused["message"].as_str().unwrap().contains(reason), "{cron:?}: {refused}");
    }

    // The form's check.
    let check = |expression: &str| json!({ "expression": expression });
    let refused = front.rpc("AutomationService/CheckCronExpression", check("0 25 * * *")).await;
    assert_eq!(refused["error"], "Hour must be 0 to 23");
    assert_eq!((refused.get("text"), refused.get("nextRunAt")), (None, None));
    assert!(refused["timeZone"].as_str().is_some_and(|zone| !zone.is_empty()));
    let never = front.rpc("AutomationService/CheckCronExpression", check("0 9 31 2 *")).await;
    assert!(never["error"].as_str().unwrap().contains("never exists"), "{never}");
    let daily = front.rpc("AutomationService/CheckCronExpression", check("0 9 * * *")).await;
    assert_eq!((daily.get("error"), &daily["text"]), (None, &json!("Every day at 09:00")));
    assert!(daily["nextRunAt"].is_string(), "{daily}");
    assert_eq!(daily["timeZone"], refused["timeZone"]);
    assert_eq!(told(&front), [] as [&str; 0]);

    let create = json!({ "repoId": "ws", "automation": wanted() });
    let created = front.rpc("AutomationService/CreateAutomation", create).await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    assert_eq!(created["automation"]["triggers"][0]["cron"]["text"], "Every day at 09:00");
    assert!(created["automation"]["nextRunAt"].is_string());
    assert_eq!(told(&front), [CHANGED]);

    let update = json!({
        "automation": { "id": id, "state": "AUTOMATION_STATE_PAUSED" }, "updateMask": "state",
    });
    let updated = front.rpc("AutomationService/UpdateAutomation", update).await;
    assert_eq!(updated["automation"]["state"], "AUTOMATION_STATE_PAUSED");
    assert_eq!(updated["automation"]["nextRunAt"], Value::Null);
    assert_eq!(told(&front), [CHANGED]);
    let listed = front.rpc("AutomationService/ListAutomations", list.clone()).await;
    assert_eq!(listed["automations"][0], updated["automation"]);

    let gone = front.rpc("AutomationService/DeleteAutomation", json!({ "id": id })).await;
    assert_eq!(gone, json!({}));
    assert_eq!(told(&front), [CHANGED]);
    let missing = front.rpc("AutomationService/GetAutomation", json!({ "id": id })).await;
    assert_eq!(missing["code"], "not_found");
}

/// A schedule saved with a form the check refuses but the scheduler runs keeps
/// its next run, and says why it would be refused without saying it never runs.
#[tokio::test]
async fn a_saved_form_the_check_refuses_keeps_its_next_run() {
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    let created = front
        .rpc(
            "AutomationService/CreateAutomation",
            json!({ "repoId": "ws", "automation": wanted() }),
        )
        .await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    // The one schedule file the create wrote.
    let file = std::fs::read_dir(dir.path().join("repos/ws/schedules"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|ext| ext == "yaml"))
        .unwrap();
    let original = std::fs::read_to_string(&file).unwrap();
    assert!(original.contains("0 9 * * *"));
    for cron in ["0/15 * * * *", "1,60 * * * *", "0 9 * * 1,8"] {
        std::fs::write(&file, original.replace("0 9 * * *", cron)).unwrap();
        let got = front.rpc("AutomationService/GetAutomation", json!({ "id": id })).await;
        let trigger = &got["automation"]["triggers"][0]["cron"];
        assert_eq!(trigger["expression"], cron);
        assert!(!trigger["error"].as_str().unwrap_or_default().is_empty(), "{cron}: {got}");
        assert_eq!(trigger["stillRuns"], true, "{cron}");
        assert!(got["automation"]["nextRunAt"].is_string(), "{cron}: {got}");
    }
}

#[tokio::test]
async fn nothing_is_left_to_node() {
    let dir = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(dir.path().to_str().unwrap()).unwrap();
    trigger::ensure_table(&chats.get().unwrap()).unwrap();
    let stores = Stores { chats: Some(chats), ..Stores::default() };
    // Chat crons off: the chats' automations are known to be none at once.
    let answers = Answers::from([("chat-timers-on", json!(false).into())]);
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    open(&front, &dir).await;
    let (chat, ralph) = (automation_id("ws", "chat-cron:x"), automation_id("ws", "ralph:s"));
    let of_chat = json!({ "repoId": "ws", "chatId": "c", "automation": wanted() });
    let refined =
        json!({ "repoId": "ws", "validateOnly": true, "refinePrompt": true, "automation": {} });
    for (method, request, answer) in [
        ("ListAutomations", json!({ "includeChats": true }), Value::Null),
        ("ListAutomations", json!({ "chatId": "c" }), Value::Null),
        ("ListAutomations", json!({ "ralph": true, "repoId": "ws" }), Value::Null),
        ("GetAutomation", json!({ "id": ralph }), json!("not_found")),
        ("RunAutomation", json!({ "id": ralph, "ralphStop": {} }), json!("not_found")),
        ("GetAutomation", json!({ "id": chat }), json!("not_found")),
        ("GetAutomation", json!({ "id": chat, "includeEvents": true }), json!("not_found")),
        ("DeleteAutomation", json!({ "id": chat }), json!("not_found")),
        ("RunAutomation", json!({ "id": chat }), json!("failed_precondition")),
        ("CreateAutomation", of_chat, json!("invalid_argument")),
        ("CreateAutomation", refined, json!("invalid_argument")),
        (
            "CreateAutomation",
            json!({ "repoId": "a/b", "automation": wanted() }),
            json!("invalid_argument"),
        ),
    ] {
        let got = front.rpc(&format!("AutomationService/{method}"), request.clone()).await;
        assert_eq!(
            got.get("code").cloned().unwrap_or_default(),
            answer,
            "{method} {request}: {got}"
        );
        assert_eq!(told(&front), [] as [&str; 0]);
    }
    assert!(!dir.path().join("repos").exists());
}

fn run(id: &str, repo: &str, schedule: &str, started_at: &str) -> ScheduleRunRow {
    ScheduleRunRow {
        id: id.into(),
        schedule_id: schedule.into(),
        repo_id: repo.into(),
        started_at: started_at.into(),
        completed_at: None,
        status: "running".into(),
        trigger: "cron".into(),
        summary: None,
        error: None,
        duration_ms: None,
        process_id: None,
        task_id: None,
    }
}

#[tokio::test]
async fn the_runs_of_a_schedule_come_from_the_shared_chat_database() {
    const RUNS: &str = "AutomationService/ListAutomationRuns";
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    let create = json!({ "repoId": "ws", "automation": wanted() });
    let created = front.rpc("AutomationService/CreateAutomation", create).await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    let entry = URL_SAFE_NO_PAD.decode(&id).unwrap();
    let (_, schedule): (String, String) = serde_json::from_slice(&entry).unwrap();
    assert_eq!(front.rpc(RUNS, json!({ "id": id })).await, json!({}));

    // Another connection to the file writes the runs.
    let node = Database::open(dir.path().join("processes.db"), false).unwrap();
    let first = "2026-01-01T00:00:00.000Z";
    let second = "2026-01-02T00:00:00.000Z";
    upsert_run(&node, &run("other-repo", "ws2", &schedule, second)).unwrap();
    upsert_run(&node, &run("other-schedule", "ws", "sch_other", second)).unwrap();
    upsert_run(&node, &run("first", "ws", &schedule, first)).unwrap();
    upsert_run(&node, &run("second", "ws", &schedule, second)).unwrap();
    let finished = ScheduleRunRow {
        completed_at: Some(second.into()),
        status: "failed".into(),
        error: Some("no".into()),
        duration_ms: Some(1.5),
        process_id: Some("chat".into()),
        ..run("first", "ws", &schedule, first)
    };
    upsert_run(&node, &finished).unwrap();
    assert_eq!(
        front.rpc(RUNS, json!({ "id": id })).await["runs"],
        json!([
            {
                "id": "second", "status": "AUTOMATION_RUN_STATUS_RUNNING", "trigger": "cron",
                "startedAt": "2026-01-02T00:00:00Z",
            },
            {
                "id": "first", "status": "AUTOMATION_RUN_STATUS_FAILED", "trigger": "cron",
                "startedAt": "2026-01-01T00:00:00Z", "finishedAt": "2026-01-02T00:00:00Z",
                "chatId": "chat", "error": "no", "durationMs": "2",
            },
        ])
    );
}

#[tokio::test]
async fn dream_cards_are_answered_here_while_node_says_they_are_on() {
    let answers = [
        ("dreams-enabled", json!(true).into()),
        ("dreams-enqueue", json!({ "id": "dream-task" }).into()),
    ];
    let on = Front::start_answering("AUTOMATION_SERVICE", answers).await;
    let dir = tempfile::tempdir().unwrap();
    let list = json!({ "repoId": "ws" });
    on.store("sqlite/open", json!({ "dataDir": dir.path() })).await;
    let run = automation_id("ws", "dreams");
    let none = json!({ "automationId": run });
    assert_eq!(on.rpc("AutomationService/ListDreamCards", list.clone()).await, none);
    // A run of them that a person asks for.
    let ran = on.rpc("AutomationService/RunAutomation", json!({ "id": run })).await;
    assert_eq!(ran["run"]["taskId"], "dream-task", "{ran}");

    // Without a clear answer from Node it is an error, not a guess.
    let silent = front().await;
    silent.store("sqlite/open", json!({ "dataDir": dir.path() })).await;
    let refused = silent.rpc("AutomationService/ListDreamCards", list).await;
    assert_eq!(refused["code"], "internal");
}

const NEVER: &str = "2099-01-01T00:00:00.000Z";

fn cron(id: &str) -> CronRecord {
    CronRecord {
        id: id.into(),
        process_id: "chat".into(),
        description: "Look".into(),
        interval_ms: 60_000.0,
        status: "active".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        last_tick_at: None,
        next_tick_at: Some(NEVER.into()),
        tick_count: 0.0,
        consecutive_failures: 0.0,
        expires_at: NEVER.into(),
        paused_reason: None,
        prompt: "Check".into(),
        model: None,
        workspace_id: Some("ws".into()),
    }
}

fn wakeup(id: &str) -> WakeupRecord {
    WakeupRecord {
        id: id.into(),
        process_id: "chat".into(),
        prompt: "\n Go on \nplease".into(),
        model: None,
        status: "pending".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        fires_at: NEVER.into(),
        fired_at: None,
        failure_reason: None,
        workspace_id: Some("ws".into()),
    }
}

fn watch(id: &str) -> TriggerRecord {
    let event = json!({
        "type": "condition-monitor", "monitor": "ci-failure", "originId": "o", "prId": "7",
        "pollIntervalMs": 60_000, "lastSeenChecks": {},
    });
    TriggerRecord {
        id: id.into(),
        workspace_id: "ws".into(),
        process_id: "other".into(),
        status: "active".into(),
        event: event.to_string(),
        action: json!({ "type": "send-message", "prompt": "Fix" }).to_string(),
        in_flight: false,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        expires_at: Some(NEVER.into()),
        last_tick_at: None,
        next_tick_at: Some(NEVER.into()),
        revision: 1.0,
        binding: None,
        outcome: None,
        outcome_reason: None,
        delivery: None,
    }
}

#[tokio::test]
async fn a_chats_own_automations_are_answered_here_with_their_timers() {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    trigger::ensure_table(&database).unwrap();
    cron::insert_cron(&database, &cron("c1")).unwrap();
    let old = CronRecord { workspace_id: None, ..cron("c2") };
    cron::insert_cron(&database, &old).unwrap();
    cron::insert_wakeup(&database, &wakeup("w1")).unwrap();
    cron::insert_wakeup(&database, &wakeup("usage-retry_1")).unwrap();
    trigger::insert(&database, &watch("t1")).unwrap();
    let stores = Stores {
        chat_timers: Some(ChatTimers::new(chats.clone(), common::delivery(&chats))),
        pr_watches: Some(PrWatches::new(chats.clone(), common::delivery(&chats))),
        chats: Some(chats),
        ..Stores::default()
    };
    let answers = Answers::from([("chat-timers-on", json!(true).into())]);
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    front.store("schedules/open", json!({ "dataDir": data.path().to_str().unwrap() })).await;
    let call = async |method: &str, request: Value| {
        front.rpc(&format!("AutomationService/{method}"), request).await
    };
    let names = |listed: Value| -> Vec<String> {
        let automations = listed["automations"].as_array().unwrap_or_else(|| panic!("{listed}"));
        automations.iter().map(|one| one["name"].as_str().unwrap().to_owned()).collect()
    };
    // Right after the start: the list waits until Node said crons are on.
    let all = json!({ "repoId": "ws", "includeChats": true });
    let listed = names(call("ListAutomations", all).await);
    assert_eq!(listed, ["Look", "Go on", "Fix CI on pull request 7"]);
    let of_chat = names(call("ListAutomations", json!({ "chatId": "other" })).await);
    assert_eq!(of_chat, ["Fix CI on pull request 7"]);

    front.node_got();
    let id = |key: &str| automation_id("ws", key);
    let set = |key: &str, state: &str| {
        let state = format!("AUTOMATION_STATE_{state}");
        json!({ "automation": { "id": id(key), "state": state }, "updateMask": "state" })
    };
    for key in ["chat-cron:c1", "chat-watch:t1"] {
        for state in ["PAUSED", "ACTIVE"] {
            let update = set(key, state);
            let updated = call("UpdateAutomation", update.clone()).await;
            assert_eq!(updated["automation"]["state"], update["automation"]["state"], "{updated}");
        }
    }
    let refused = call("UpdateAutomation", set("chat-wakeup:w1", "PAUSED")).await;
    assert_eq!(refused["code"], "failed_precondition");
    let renamed = json!({ "automation": { "id": id("chat-cron:c1") }, "updateMask": "name" });
    assert_eq!(call("UpdateAutomation", renamed).await["code"], "invalid_argument");
    let runs = call("ListAutomationRuns", json!({ "id": id("chat-cron:c1") })).await;
    assert_eq!(runs, json!({}));
    for key in ["chat-cron:c1", "chat-wakeup:w1", "chat-watch:t1"] {
        assert_eq!(call("DeleteAutomation", json!({ "id": id(key) })).await, json!({}), "{key}");
    }
    assert_eq!(cron::get_cron(&database, "c1").unwrap().unwrap().status, "cancelled");
    assert_eq!(cron::get_wakeup(&database, "w1").unwrap().unwrap().status, "cancelled");
    assert!(trigger::get_by_id(&database, "t1").unwrap().is_none());
    for key in ["chat-watch:t1", "chat-wakeup:usage-retry_1", "chat-cron:none"] {
        assert_eq!(call("GetAutomation", json!({ "id": id(key) })).await["code"], "not_found");
    }
    let elsewhere = json!({ "id": automation_id("ws2", "chat-cron:c1") });
    assert_eq!(call("GetAutomation", elsewhere).await["code"], "not_found");
    let told: Vec<Value> = (front.node_got().into_iter())
        .map(|(path, body)| {
            assert!(path.contains("/event/"), "{path}");
            serde_json::from_str::<Value>(&body).unwrap()["type"].clone()
        })
        .collect();
    let expected = [
        "cron-paused",
        "cron-resumed",
        "trigger-paused",
        "trigger-updated",
        "cron-cancelled",
        "wakeup-cancelled",
        "trigger-disarmed",
    ];
    assert_eq!(told, expected);

    // One stored without a workspace has its chat's.
    let old = json!({ "id": id("chat-cron:c2") });
    assert_eq!(call("GetAutomation", old.clone()).await["code"], "not_found");
    chat(&database, "x", "ws", None);
    database.exec("UPDATE crons SET process_id = 'queue_x' WHERE id = 'c2'").unwrap();
    assert_eq!(call("GetAutomation", old).await["automation"]["chatId"], "queue_x");
}

/// A chat, bound to pull request `pr` of origin `o` when there is one.
/// A front over one cron and one watch, whose Node answers `chat-timers-on`
/// with `on`.
async fn timers_answering(on: NodeAnswer) -> (Front, tempfile::TempDir) {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    trigger::ensure_table(&database).unwrap();
    cron::insert_cron(&database, &cron("c1")).unwrap();
    trigger::insert(&database, &watch("t1")).unwrap();
    let stores = Stores {
        chat_timers: Some(ChatTimers::new(chats.clone(), common::delivery(&chats))),
        pr_watches: Some(PrWatches::new(chats.clone(), common::delivery(&chats))),
        chats: Some(chats),
        ..Stores::default()
    };
    let answers = Answers::from([("chat-timers-on", on)]);
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    front.store("schedules/open", json!({ "dataDir": data.path().to_str().unwrap() })).await;
    (front, data)
}

fn names_of(listed: &Value) -> Vec<&str> {
    let automations = listed["automations"].as_array().unwrap_or_else(|| panic!("{listed}"));
    automations.iter().map(|one| one["name"].as_str().unwrap()).collect()
}

#[tokio::test]
async fn a_list_before_node_said_whether_crons_are_on_waits_for_it() {
    // Node's first answer is unreadable: coc-server asks again 5 s later.
    let asked = std::sync::atomic::AtomicUsize::new(0);
    let on = NodeAnswer::reply(move |_| {
        let first = asked.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 0;
        if first {
            "starting".to_owned()
        } else {
            json!({ "result": true }).to_string()
        }
    });
    let (front, _data) = timers_answering(on).await;
    let all = json!({ "repoId": "ws", "includeChats": true });
    let started = std::time::Instant::now();
    let listed = front.rpc("AutomationService/ListAutomations", all).await;
    assert_eq!(names_of(&listed), ["Look", "Fix CI on pull request 7"]);
    assert!(started.elapsed() >= std::time::Duration::from_secs(4), "{:?}", started.elapsed());
}

#[tokio::test]
async fn crons_turned_off_leave_them_out_at_once() {
    let (front, _data) = timers_answering(json!(false).into()).await;
    let all = json!({ "repoId": "ws", "includeChats": true });
    let started = std::time::Instant::now();
    let listed = front.rpc("AutomationService/ListAutomations", all).await;
    assert_eq!(names_of(&listed), ["Fix CI on pull request 7"]);
    assert!(started.elapsed() < std::time::Duration::from_secs(4), "{:?}", started.elapsed());
}

fn chat(database: &Database, id: &str, workspace: &str, pr: Option<&str>) {
    let metadata = json!({ "type": "chat", "workspaceId": workspace });
    let mut rows = vec![format!(
        "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
         VALUES ('queue_{id}', 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', '{workspace}', '{metadata}')"
    )];
    rows.extend(pr.map(|pr| {
        format!(
            "INSERT INTO pull_request_chat_bindings (workspace_id, pr_id, task_id, created_at) \
             VALUES ('o', '{pr}', '{id}', '2026-01-01T00:00:00.000Z')"
        )
    }));
    for row in rows {
        database.exec(&row).unwrap();
    }
}

#[tokio::test]
async fn only_the_chat_that_owns_a_pull_request_can_watch_it() {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    cron::ensure_crons_table(&database).unwrap();
    trigger::ensure_table(&database).unwrap();
    chat(&database, "owner", "ws", Some("7"));
    chat(&database, "bystander", "ws", None);
    chat(&database, "guest", "sandbox-s1", None);
    let stores = Stores {
        chat_timers: Some(ChatTimers::new(chats.clone(), common::delivery(&chats))),
        pr_watches: Some(PrWatches::new(chats.clone(), common::delivery(&chats))),
        chats: Some(chats),
        ..Stores::default()
    };
    let answers = Answers::from([("chat-timers-on", json!(true).into())]);
    let front = Front::start_with("AUTOMATION_SERVICE", stores, answers, None).await;
    let create = async |chat: &str, pr: &str, over: Value| {
        let kind = json!({ "originId": "o", "prId": pr, "fixConflicts": over["wide"] == true });
        let request = json!({
            "repoId": over["repo"].as_str().unwrap_or("ws"), "chatId": chat,
            "runOnce": over["once"] == true,
            "automation": { "triggers": [{ "pullRequest": kind }] },
        });
        front.rpc("AutomationService/CreateAutomation", request).await
    };
    // The timers say when crons are on.
    for _ in 0..200 {
        if create("queue_owner", "", json!({})).await["code"] != "unimplemented" {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    front.node_got();
    let told = || -> Vec<Value> {
        let got = front.node_got().into_iter().filter(|(path, _)| path.contains("/event/"));
        got.map(|(_, body)| serde_json::from_str::<Value>(&body).unwrap()["type"].clone()).collect()
    };

    let made = create("queue_owner", "7", json!({})).await["automation"].clone();
    assert_eq!(made["chatId"], "queue_owner");
    assert_eq!(made["state"], "AUTOMATION_STATE_ACTIVE");
    assert_eq!(told(), ["trigger-created"]);
    // The same watch again, then widened to conflicts.
    assert_eq!(create("queue_owner", "7", json!({})).await["automation"], made);
    assert!(told().is_empty());
    let wide = create("queue_owner", "7", json!({ "wide": true })).await["automation"].clone();
    assert_eq!(
        (&wide["id"], &made["triggers"][0]["pullRequest"]["fixConflicts"]),
        (&made["id"], &Value::Null)
    );
    assert_eq!(wide["triggers"][0]["pullRequest"]["fixConflicts"], true);
    assert_eq!(told(), ["trigger-updated"]);
    assert_eq!(trigger::get_all(&database).unwrap().len(), 1);

    for (chat, pr, over, code) in [
        ("queue_owner", "", json!({}), "invalid_argument"),
        ("queue_owner", " ", json!({}), "invalid_argument"),
        ("queue_guest", "7", json!({}), "invalid_argument"),
        ("queue_owner", "8", json!({}), "failed_precondition"),
        ("queue_bystander", "7", json!({}), "failed_precondition"),
        // A sandbox without this repo.
        ("queue_guest", "8", json!({ "repo": "sandbox-s1" }), "failed_precondition"),
        // The pull request can't be read, so there is nothing to fix.
        ("owner", "7", json!({ "once": true }), "failed_precondition"),
    ] {
        let refused = create(chat, pr, over).await;
        assert_eq!(refused["code"], code, "{chat} {pr}: {refused}");
    }
    // One asked for by hand does not poll.
    let rows = trigger::get_all(&database).unwrap();
    let by_hand = rows.iter().find(|row| row.process_id == "owner").unwrap();
    assert_eq!((by_hand.status.as_str(), &by_hand.next_tick_at), ("paused", &None));

    // A chat that nobody knows has no workspace.
    assert_eq!(create("queue_new", "7", json!({})).await["code"], "failed_precondition");
}

#[tokio::test]
async fn a_schedule_takes_only_the_triggers_it_knows() {
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    for (trigger, kind) in [
        (json!({ "interval": { "intervalMs": "1" } }), "interval"),
        (json!({ "pullRequest": {} }), "pullRequest"),
        (json!({ "once": {} }), "once"),
        (json!({}), "unset"),
    ] {
        let mut automation = wanted();
        automation["triggers"] = json!([trigger]);
        let create = json!({ "repoId": "ws", "automation": automation });
        let refused = front.rpc("AutomationService/CreateAutomation", create).await;
        assert_eq!(refused["code"], "invalid_argument");
        assert_eq!(refused["message"], format!("unsupported schedule trigger kind: {kind}"));
    }
}

fn with_model(provider: &str, model: &str) -> Value {
    let mut form = wanted();
    form["action"] = json!({ "prompt": "go", "provider": provider, "model": model });
    form
}

fn schedule_files(dir: &tempfile::TempDir) -> Vec<(std::path::PathBuf, String)> {
    let found = std::fs::read_dir(dir.path().join("repos/ws/schedules"));
    let mut files: Vec<_> = found
        .into_iter()
        .flatten()
        .map(|entry| entry.unwrap().path())
        .map(|path| (path.clone(), std::fs::read_to_string(path).unwrap()))
        .collect();
    files.sort();
    files
}

/// A schedule whose agent can't run its model is refused with both names, and
/// nothing is stored or announced.
#[tokio::test]
async fn a_schedule_whose_agent_cannot_run_its_model_is_refused_and_not_stored() {
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    for (provider, agent, model) in [
        ("claude", "Claude", "no-such-model-xyz"),
        ("codex", "Codex", "claude-sonnet-4.6"),
        ("copilot", "Copilot", "claude-provider-default"),
    ] {
        let create = json!({ "repoId": "ws", "automation": with_model(provider, model) });
        let refused = front.rpc("AutomationService/CreateAutomation", create).await;
        assert_eq!(refused["code"], "invalid_argument", "{provider}: {refused}");
        let text = format!(
            "The model {model} can't be used with {agent}. Pick one of {agent}'s models, or leave the model out."
        );
        assert_eq!(refused["message"], json!(text), "{provider}");
    }
    assert_eq!(schedule_files(&dir), []);
    let listed = front.rpc("AutomationService/ListAutomations", json!({ "repoId": "ws" })).await;
    assert_eq!(listed, json!({}));
    assert_eq!(told(&front), [] as [&str; 0]);

    // A name of the agent's family goes on, and so does no model.
    for model in ["claude-something-new", "default", ""] {
        let create = json!({ "repoId": "ws", "automation": with_model("claude", model) });
        let created = front.rpc("AutomationService/CreateAutomation", create).await;
        assert!(created["automation"]["id"].is_string(), "{model}: {created}");
    }
}

/// An update that would pair the schedule with a model its agent can't run is
/// refused, and the stored schedule stays as it was.
#[tokio::test]
async fn an_update_to_a_model_the_agent_cannot_run_leaves_the_schedule_as_it_was() {
    let front = front().await;
    let dir = tempfile::tempdir().unwrap();
    open(&front, &dir).await;
    let create = json!({ "repoId": "ws", "automation": with_model("claude", "opus") });
    let created = front.rpc("AutomationService/CreateAutomation", create).await;
    let id = created["automation"]["id"].as_str().unwrap().to_owned();
    told(&front);
    let before = schedule_files(&dir);
    assert_eq!(before.len(), 1);

    let update = json!({
        "automation": { "id": id, "action": with_model("codex", "no-such-model-xyz")["action"] },
        "updateMask": "action",
    });
    let refused = front.rpc("AutomationService/UpdateAutomation", update).await;
    assert_eq!(refused["code"], "invalid_argument", "{refused}");
    assert_eq!(
        refused["message"],
        "The model no-such-model-xyz can't be used with Codex. Pick one of Codex's models, or leave the model out."
    );
    assert_eq!(schedule_files(&dir), before);
    let got = front.rpc("AutomationService/GetAutomation", json!({ "id": id })).await;
    assert_eq!(got["automation"]["action"]["model"], "opus");
    assert_eq!(got["automation"]["action"]["provider"], "claude");
    assert_eq!(told(&front), [] as [&str; 0]);
}
