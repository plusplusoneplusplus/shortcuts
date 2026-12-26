use chrono::TimeZone;
use coc_native_core::store::cron;
use coc_native_core::store::process_ops::insert_process_json;

use super::*;
use crate::agent_catalog::Limit;
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatDelivery;
use crate::live_config::LiveConfig;
use crate::own_queues::QueueOptions;
use crate::running_work::update;
use crate::task_queues::TaskQueues;

struct Server {
    limits: UsageLimits,
    queues: OwnQueues,
    _directory: tempfile::TempDir,
}

impl Server {
    /// With a Copilot that can't be asked for its limits.
    fn new(config: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let data_dir = directory.path().to_str().unwrap().to_owned();
        let chats = ChatDatabase::default();
        chats.open(&data_dir).unwrap();
        let settings = LiveConfig::default();
        let config = Js::parse(config).unwrap();
        settings.open(&format!("{data_dir}/config.yaml"), Some(config)).unwrap();
        let stores = Stores {
            chat_timers: Some(crate::chat_timers::ChatTimers::new(
                chats.clone(),
                ChatDelivery::new(chats.clone(), TaskQueues::new(chats.clone())),
            )),
            queue: Some(TaskQueues::new(chats.clone())),
            chats: Some(chats),
            settings: Some(settings),
            ..Stores::default()
        };
        let providers = Arc::new(OwnProviders::new(&stores, data_dir.clone(), directory.path()));
        let limits = UsageLimits::new(&stores, providers, &data_dir).unwrap();
        let queues = OwnQueues::new(&stores, &data_dir, QueueOptions::default()).unwrap();
        Self { limits, queues, _directory: directory }
    }

    fn database(&self) -> Database {
        self.limits.0.plans.chats.get().unwrap()
    }

    fn failed_chat(&self, error: &str) {
        let chat = json!({
            "id": "chat", "type": "chat", "promptPreview": "", "fullPrompt": "",
            "startTime": "2026-01-01T00:00:00.000Z", "status": "running",
            "metadata": { "type": "chat", "provider": "codex", "workspaceId": "repo" },
        });
        insert_process_json(&self.database(), &chat.to_string(), "[]").unwrap();
        self.fails("2026-01-01T00:01:00.000Z", error);
    }

    fn set(&self, fields: Vec<(&'static str, Js)>) {
        update(&self.database(), "chat", fields).unwrap();
    }

    fn fails(&self, at: &str, error: &str) {
        let error = ("error", Js::str(error));
        self.set(vec![("status", Js::str("failed")), ("endTime", Js::str(at)), error]);
    }

    /// The plan once a change of the chat is dealt with.
    async fn changed(&self) -> Js {
        self.limits.changed("chat").await;
        while !self.limits.0.planning().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let head = self.limits.0.plans.head("chat").await.unwrap().unwrap();
        head.prop("metadata").prop(PLANS.key)
    }

    fn message(&self, plan: &Js) -> cron::WakeupRecord {
        let id = plan.prop("wakeupId").js_string();
        cron::get_wakeup(&self.database(), &id).unwrap().unwrap()
    }
}

const CRON: &str = r#"{"cron":{"enabled":true}}"#;
const LIMIT: &str = "You've hit your usage limit. Try again in 2 hours.";

#[tokio::test]
async fn a_chat_that_hit_a_limit_tries_again_when_it_resets() {
    let server = Server::new(CRON);
    server.failed_chat(LIMIT);
    let before = now_millis() as f64;
    let first = server.changed().await;
    assert_eq!(text(&first, "provider"), Some("codex"));
    assert_eq!(text(&first, "failedAt"), Some("2026-01-01T00:01:00.000Z"));
    assert_eq!(text(&first, "resetSource"), Some("error"));
    assert_eq!(first.prop("attempt"), Js::Num(1.0));
    // Two hours, a minute to be safe and up to one more by chance.
    let minutes = (time(&first.prop("firesAt")).unwrap() - before) / 60_000.0;
    assert!((120.9..122.2).contains(&minutes), "{minutes}");
    let message = server.message(&first);
    assert_eq!((&*message.status, &*message.prompt), ("pending", PLANS.message));
    assert_eq!(message.workspace_id.as_deref(), Some("repo"));
    // The same failure is dealt with once.
    assert_eq!(server.changed().await, first);

    let now = json!({ "chatId": "chat", "act": "retry-usage-limit" });
    assert_eq!(server.limits.act(&now).await, Some(Ok(json!({ "done": true }))));
    assert_eq!(server.message(&first).status, "cancelled");
    let head = server.limits.0.plans.head("chat").await.unwrap().unwrap();
    let second = server.limits.0.plans.of(&head).unwrap();
    assert_eq!(server.message(&second).status, "pending");

    // The try hits the limit too, without saying until when.
    server.set(vec![("status", Js::str("running"))]);
    assert_eq!(server.changed().await, second);
    server.fails("2026-01-01T03:00:00.000Z", "Too many requests");
    let third = server.changed().await;
    assert_eq!(third.prop("attempt"), Js::Num(2.0));
    assert_eq!(text(&third, "resetSource"), Some("backoff"));

    // Someone goes on before that.
    server.set(vec![("status", Js::str("running"))]);
    assert_eq!(server.changed().await, Js::Undef);
    assert_eq!(server.message(&third).status, "cancelled");
}

/// Asking the provider when its limit resets takes a while.
#[tokio::test]
async fn a_chat_that_goes_on_while_its_next_try_is_planned_gets_none() {
    let server = Server::new(CRON);
    server.failed_chat(LIMIT);
    let limits = &server.limits.0;
    for status in ["running", "completed", "failed"] {
        server.fails("2026-01-01T00:01:00.000Z", LIMIT);
        let failure = limits.follow("chat").await.unwrap().unwrap();
        server.set(vec![
            ("status", Js::str(status)),
            ("endTime", Js::str("2026-01-01T00:02:00.000Z")),
        ]);
        limits.plan("chat", &failure).await.unwrap();
        limits.planning().clear();
        let head = limits.plans.head("chat").await.unwrap().unwrap();
        assert_eq!(limits.plans.of(&head), None, "{status}");
        let left = cron::wakeups_by_process(&server.database(), "chat").unwrap();
        assert!(left.is_empty(), "{status}");
    }
}

#[tokio::test]
async fn another_failure_or_a_cancel_ends_the_tries() {
    let server = Server::new(CRON);
    server.failed_chat(LIMIT);
    let plan = server.changed().await;
    server.fails("2026-01-01T03:00:00.000Z", "The model is gone");
    assert_eq!(server.changed().await, Js::Undef);
    assert_eq!(server.message(&plan).status, "cancelled");

    server.fails("2026-01-01T04:00:00.000Z", LIMIT);
    let plan = server.changed().await;
    let cancel = json!({ "chatId": "chat", "act": "cancel-usage-limit-retry" });
    assert_eq!(server.limits.act(&cancel).await, Some(Ok(json!({ "done": true }))));
    assert_eq!(server.limits.act(&cancel).await, Some(Ok(json!({ "done": false }))));
    assert_eq!(server.message(&plan).status, "cancelled");
}

#[tokio::test]
async fn no_chat_tries_again_when_the_settings_say_so() {
    for config in [
        r#"{"cron":{"enabled":false}}"#,
        r#"{"cron":{"enabled":true},"chat":{"usageLimitAutoRetry":false}}"#,
    ] {
        let server = Server::new(config);
        server.failed_chat(LIMIT);
        assert_eq!(server.changed().await, Js::Undef, "{config}");
    }
}

#[test]
fn resets_are_read_from_errors_and_limits() {
    let stated = |error: &str| stated_reset(&Js::str(error), 1000.0).unwrap();
    assert_eq!(stated("Claude AI usage limit reached|1767225600"), Some(1_767_225_600_000.0));
    assert_eq!(stated("resets 2026-01-01T00:00:00Z"), Some(1_767_225_600_000.0));
    assert_eq!(stated("resets in 1 min"), Some(61_000.0));
    assert_eq!(stated("Too many requests"), None);
    let local = Local.with_ymd_and_hms(2026, 12, 5, 15, 30, 0).unwrap();
    let local = Some(local.timestamp_millis() as f64);
    assert_eq!(stated("Try again at Dec 5th, 2026 3:30 PM."), local);

    let limit = |left: Option<f64>, reset: &str| Limit {
        remaining_percentage: left,
        reset_date: Some(reset.to_owned()),
        ..Limit::default()
    };
    let used = |limits: Vec<Limit>| {
        let quota = ProviderQuota { id: "codex".into(), quota_types: limits, error: None };
        exhausted_reset(&quota, 0.0)
    };
    let (early, late) = ("1970-01-01T00:00:01.000Z", "1970-01-01T00:00:02.000Z");
    assert_eq!(used(vec![limit(Some(0.0), early), limit(Some(0.0), late)]), Some(2000.0));
    assert_eq!(used(vec![limit(Some(0.0), early), limit(Some(0.5), late)]), Some(1000.0));
    assert_eq!(used(vec![limit(None, early)]), None);
}

#[tokio::test]
async fn queues_pause_while_little_of_a_plan_is_left() {
    let quota = |left: f64| Quota {
        providers: vec![ProviderQuota {
            id: "codex".into(),
            quota_types: vec![Limit {
                remaining_percentage: Some(left),
                reset_date: Some("2100-01-01T00:00:00.000Z".into()),
                ..Limit::default()
            }],
            error: None,
        }],
        last_updated: String::new(),
    };
    let pause = async |server: &Server, left: f64| {
        server.limits.0.pause(&quota(left), &server.queues).await.unwrap()
    };
    assert!(!pause(&Server::new("{}"), 0.0).await);
    let on = r#"{"queue":{"quotaAutoPause":{"enabled":true,"threshold":0.2,"action":"all"}}}"#;
    let server = Server::new(on);
    assert!(!pause(&server, 0.5).await);
    assert!(pause(&server, 0.1).await);
    let until = date_parse("2100-01-01T00:00:00.000Z");
    let paused = json!({
        "globalPaused": true, "globalPausedUntil": until, "globalPauseSource": "quota",
    });
    assert_eq!(Value::Object(server.queues.global()), paused);
    assert!(pause(&server, 0.5).await);
    assert_eq!(server.queues.global().get("globalPaused"), Some(&json!(false)));

    // A person's pause stays.
    let person = json!({
        "queue": null, "op": "pause", "args": "[]", "global": { "globalPaused": true },
    });
    server.queues.answer("queue-change", &person).await.unwrap().unwrap();
    assert!(!pause(&server, 0.1).await);
    assert!(!pause(&server, 0.5).await);
    assert_eq!(server.queues.global().get("globalPaused"), Some(&json!(true)));
}
