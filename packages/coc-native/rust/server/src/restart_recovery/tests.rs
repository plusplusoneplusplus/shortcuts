use coc_native_core::processes::restart_intent::read_restart_intent;
use coc_native_core::store::process_ops::{insert_process_json, insert_turn_json};

use super::*;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatDelivery;
use crate::chat_timers::ChatTimers;
use crate::live_config::LiveConfig;
use crate::task_queues::TaskQueues;

struct Server {
    recovery: RestartRecovery,
    directory: tempfile::TempDir,
}

impl Server {
    fn new(config: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let data_dir = directory.path().to_str().unwrap().to_owned();
        let chats = ChatDatabase::default();
        chats.open(&data_dir).unwrap();
        let settings = LiveConfig::default();
        let config = Js::parse(config).unwrap();
        settings.open(&format!("{data_dir}/config.yaml"), Some(config)).unwrap();
        let recovery = RestartRecovery {
            plans: ChatPlans {
                timers: Some(ChatTimers::new(
                    chats.clone(),
                    ChatDelivery::new(chats.clone(), TaskQueues::new(chats.clone())),
                )),
                chats,
                settings,
                kind: PLANS,
            },
            data_dir,
            cut_off: Mutex::default(),
        };
        Self { recovery, directory }
    }

    fn database(&self) -> Database {
        self.recovery.plans.chats.get().unwrap()
    }

    /// A chat with a provider session, whose last message is from now.
    fn chat(&self, id: &str, status: &str, metadata: Value) {
        let now = iso_from_millis(now_millis());
        let mut whole = json!({ "type": "chat", "workspaceId": "repo" });
        whole.as_object_mut().unwrap().extend(metadata.as_object().unwrap().clone());
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": status,
            "startTime": now, "metadata": whole, "sdkSessionId": format!("session-{id}"),
        });
        insert_process_json(&self.database(), &chat.to_string(), "[]").unwrap();
    }

    fn writing(&self, chat: &str, content: &str) {
        let turn = json!({
            "role": "assistant", "content": content, "timestamp": "2026-01-01T00:00:00.000Z",
            "turnIndex": 0, "timeline": [], "streaming": true,
        });
        insert_turn_json(&self.database(), chat, &turn.to_string()).unwrap();
    }

    fn head(&self, chat: &str) -> Js {
        head(&self.database(), chat).unwrap().unwrap()
    }

    fn set(&self, chat: &str, key: &'static str, value: Js) {
        update(&self.database(), chat, vec![(key, value)]).unwrap();
    }

    fn state(&self, chat: &str) -> Js {
        self.head(chat).prop("metadata").prop(PLANS.key)
    }

    /// The status of the wake-up in the plan of `chat`.
    fn wakeup(&self, id: &str) -> String {
        cron::get_wakeup(&self.database(), id).unwrap().unwrap().status
    }

    fn last_turn(&self, chat: &str) -> Js {
        match Js::parse(&get_turns_json(&self.database(), chat).unwrap()) {
            Some(Js::Arr(turns)) => turns.last().cloned().unwrap_or(Js::Undef),
            _ => Js::Undef,
        }
    }
}

fn plan(id: &str) -> Value {
    json!({ PLANS.key: {
        "interruptedAt": "2026-01-01T00:00:00.000Z", "firesAt": "2026-01-01T00:00:10.000Z",
        "attempt": 1, "wakeupId": id,
    } })
}

#[test]
fn chats_that_were_cut_off_are_settled() {
    let server = Server::new("{}");
    server.chat("cut", "running", json!({}));
    server.writing("cut", "half");
    server.chat("silent", "running", json!({}));
    server.writing("silent", "");
    server.chat("stopped", "cancelling", json!({}));
    server.writing("stopped", "");
    server.chat("goes-on", "running", json!({}));
    server.writing("goes-on", "half");
    let compaction = json!({ "compaction": { "state": "running", "priorStatus": "completed" } });
    server.chat("compacts", "running", compaction);
    let line = json!({ "liveStatus": { "text": "Reply finished · still running: npm", "at": "" } });
    server.chat("idle", "completed", line);
    let other = json!({ "liveStatus": { "text": "Waiting for you", "at": "" } });
    server.chat("asks", "completed", other);

    server.recovery.settle(&HashSet::from(["goes-on".to_owned()])).unwrap();
    let shown = |chat: &str| {
        let (head, turn) = (server.head(chat), server.last_turn(chat));
        let of = |value: Js| value.js_string();
        (
            of(head.prop("status")),
            head.prop("endTime").truthy(),
            text(&head, "error").map(str::to_owned),
            of(turn.prop("content")),
            text(&turn, "interruptionReason").map(str::to_owned),
        )
    };
    let orphaned = || Some(ORPHANED.to_owned());
    // The shutdown did not end these, so the error stays that of the start.
    let failed = |content: &str| {
        let error = Some("Interrupted by server restart".to_owned());
        ("failed".to_owned(), true, error, content.to_owned(), orphaned())
    };
    assert_eq!(shown("cut"), failed("half"));
    assert_eq!(shown("silent"), failed(&format!("Error: {ORPHANED}")));
    let stopped = Some("Process cancelled".to_owned());
    assert_eq!(shown("stopped"), ("cancelled".into(), true, None, String::new(), stopped));
    assert_eq!(shown("goes-on"), ("queued".into(), false, None, "half".into(), orphaned()));
    let compacts = server.head("compacts");
    assert_eq!(text(&compacts, "status"), Some("completed"));
    assert_eq!(text(&compacts.prop("metadata").prop("compaction"), "state"), Some("failed"));
    assert!(server.head("idle").prop("metadata").prop("liveStatus").is_nullish());
    assert!(server.head("asks").prop("metadata").prop("liveStatus").truthy());

    let mut cut_off = server.recovery.cut_off().chats.clone();
    cut_off.sort();
    assert_eq!(cut_off, ["cut", "silent"]);
}

#[tokio::test]
async fn a_chat_that_was_cut_off_continues() {
    let server = Server::new(r#"{"cron":{"enabled":true}}"#);
    let data_dir = server.directory.path().to_str().unwrap();
    server.chat("cut", "running", json!({}));
    server.chat("no-session", "running", json!({}));
    server.set("no-session", "sdkSessionId", Js::Null);
    server.recovery.settle(&HashSet::new()).unwrap();
    // Kept until the chats have a plan.
    assert!(read_restart_intent(data_dir).is_some());
    server.recovery.resume().await;
    assert!(read_restart_intent(data_dir).is_none());
    assert_eq!(server.state("no-session"), Js::Undef);

    let first = server.state("cut");
    let id = first.prop("wakeupId").js_string();
    assert_eq!(first.prop("attempt"), Js::Num(1.0));
    let wakeup = cron::get_wakeup(&server.database(), &id).unwrap().unwrap();
    assert_eq!((&*wakeup.process_id, &*wakeup.prompt), ("cut", PLANS.message));
    assert_eq!(wakeup.workspace_id.as_deref(), Some("repo"));

    // Asked for now, it goes at once.
    assert_eq!(server.recovery.resume_now("cut").await, Ok(true));
    let now = server.state("cut").prop("wakeupId").js_string();
    assert_eq!((server.wakeup(&id), server.wakeup(&now)), ("cancelled".into(), "pending".into()));

    // Its turn starts, is cut off again, and counts up; the third time it stays.
    for attempt in [Js::Num(2.0), Js::Undef] {
        server.set("cut", "status", Js::str("running"));
        server.recovery.changed("cut").await;
        assert_eq!(server.state("cut").prop("fired"), Js::Bool(true));
        server.recovery.settle(&HashSet::new()).unwrap();
        server.recovery.resume().await;
        assert_eq!(server.state("cut").prop("attempt"), attempt);
        assert_eq!(server.recovery.resume_now("cut").await, Ok(attempt != Js::Undef));
    }
}

#[tokio::test]
async fn a_plan_ends_with_its_chat_or_when_asked() {
    let server = Server::new(r#"{"cron":{"enabled":true}}"#);
    for chat in ["message", "stopped"] {
        server.chat(chat, "running", json!({}));
    }
    server.chat("done", "completed", plan("restart-resume_old"));
    server.recovery.settle(&HashSet::new()).unwrap();
    server.recovery.resume().await;
    assert_eq!(server.state("done"), Js::Undef);
    let id = |chat: &str| server.state(chat).prop("wakeupId").js_string();
    let (message, stopped) = (id("message"), id("stopped"));

    // Someone wrote first.
    server.set("message", "status", Js::str("queued"));
    server.recovery.changed("message").await;
    assert_eq!(server.recovery.cancel("stopped").await, Ok(true));
    for (chat, wakeup) in [("message", message), ("stopped", stopped)] {
        assert_eq!((server.state(chat), &*server.wakeup(&wakeup)), (Js::Undef, "cancelled"));
        assert_eq!(server.recovery.cancel(chat).await, Ok(false));
    }
}

#[tokio::test]
async fn nothing_continues_when_the_settings_say_so() {
    for config in [
        r#"{"cron":{"enabled":false}}"#,
        r#"{"cron":{"enabled":true},"chat":{"restartAutoResume":false}}"#,
    ] {
        let server = Server::new(config);
        server.chat("cut", "running", json!({}));
        server.recovery.settle(&HashSet::new()).unwrap();
        server.recovery.resume().await;
        assert_eq!(server.state("cut"), Js::Undef, "{config}");
        assert_eq!(text(&server.head("cut"), "status"), Some("failed"));
    }
}
