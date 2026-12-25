//! A running chat's activity without Node: the streams `chat-activity` and
//! `chat-reply` that `WatchChat` and `WatchMessages` ask the Node server for
//! (coc's `streaming/front-chat-activity.ts`).

use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::chat_database::ChatDatabase;
use crate::turn_end::to_value;

/// Said when a turn of the chat begins: its reader reads the chat again and
/// follows the turn itself.
pub const TURN_BEGUN: &str = "turn-begun";

/// First how the chat stands: its running background tasks and whether the
/// provider's process is kept warm. Then the warm changes, and without
/// `warmOnly` what else happens in the chat (`LiveTurns::tell`) until its
/// next turn begins. `None` for a request that names no chat.
pub fn activity(chats: &ChatDatabase, body: &Value) -> Option<mpsc::UnboundedReceiver<Value>> {
    let chat = body["chatId"].as_str().filter(|chat| !chat.is_empty())?.to_owned();
    let provider = body["provider"].as_str()?.to_owned();
    let warm_only = body["warmOnly"] == true;
    let turns = chats.live_turns().clone();
    // Followed before the first line, so that nothing is missed after it.
    let (mut begun, mut idle) = (turns.begun(), turns.idle());
    let mut warmth = chats.warmth().follow(&provider, &chat);
    let (to, lines) = mpsc::unbounded_channel();
    let mut first = json!({ "warm": warmth.now.as_str() });
    if let Some(tasks) = turns.get(&chat).and_then(|live| live.background_tasks()) {
        first["backgroundTasks"] = to_value(&tasks);
    }
    let _ = to.send(first);
    tokio::spawn(async move {
        let has_turn = || turns.get(&chat).is_some_and(|live| !live.finalized());
        let turn = async {
            while !has_turn() {
                if begun.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        };
        tokio::pin!(turn);
        let mut waits = !warm_only;
        loop {
            let event = tokio::select! {
                () = to.closed() => return,
                () = &mut turn, if waits => {
                    waits = false;
                    json!({ "type": TURN_BEGUN })
                }
                told = idle.recv(), if waits => match told {
                    Ok((of, event)) if of == chat => to_value(&event),
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => return,
                },
                status = warmth.changed() => json!({
                    "type": "warm-status", "warmStatus": status.as_str(), "provider": provider,
                }),
            };
            if to.send(event).is_err() {
                return;
            }
        }
    });
    Some(lines)
}

/// The replies that Node streams: none. It stays open until its reader leaves.
pub fn replies() -> mpsc::UnboundedReceiver<Value> {
    let (to, lines) = mpsc::unbounded_channel();
    tokio::spawn(async move { to.closed().await });
    lines
}

#[cfg(test)]
mod tests {
    use coc_native_core::ralph::json::Js;
    use coc_native_core::warm_scopes::{StatusChange, WarmStatus};

    use super::*;

    fn follow(chats: &ChatDatabase, warm_only: bool) -> mpsc::UnboundedReceiver<Value> {
        let body = json!({ "chatId": "c", "provider": "copilot", "warmOnly": warm_only });
        activity(chats, &body).unwrap()
    }

    #[tokio::test]
    async fn says_when_a_turn_begins() {
        let chats = ChatDatabase::default();
        let mut lines = follow(&chats, false);
        assert_eq!(lines.recv().await.unwrap(), json!({ "warm": "cold" }));
        chats.live_turns().begin("another chat");
        tokio::task::yield_now().await;
        assert!(lines.try_recv().is_err());
        chats.live_turns().begin("c");
        assert_eq!(lines.recv().await.unwrap(), json!({ "type": TURN_BEGUN }));
        // One that began just before is told too.
        let mut late = follow(&chats, false);
        late.recv().await.unwrap();
        assert_eq!(late.recv().await.unwrap(), json!({ "type": TURN_BEGUN }));
    }

    #[tokio::test]
    async fn tells_what_happens_between_turns() {
        let chats = ChatDatabase::default();
        let (mut lines, mut warm) = (follow(&chats, false), follow(&chats, true));
        lines.recv().await.unwrap();
        warm.recv().await.unwrap();
        let event = |of: &str| Js::from_value(&json!({ "type": "ask-user-cleared", "of": of }));
        chats.live_turns().tell("another chat", event("another chat"));
        chats.live_turns().tell("c", event("c"));
        assert_eq!(lines.recv().await.unwrap()["of"], "c");
        // The followers of a running turn hear of it there.
        let turn = chats.live_turns().begin("c");
        let (_, mut followed) = turn.follow();
        chats.live_turns().tell("c", event("c"));
        assert!(followed.recv().await.is_some());
        assert_eq!(lines.recv().await.unwrap(), json!({ "type": TURN_BEGUN }));
        assert!(warm.try_recv().is_err());
    }

    #[tokio::test]
    async fn starts_with_what_runs_beside_the_reply() {
        let chats = ChatDatabase::default();
        let turn = chats.live_turns().begin("c");
        let publish = |total: u32, idle: bool| {
            turn.publish(Js::from_value(&json!({
                "type": "background-tasks", "backgroundShells": [{ "id": "1" }],
                "backgroundTotalActive": total, "backgroundAgentIdle": idle,
            })));
        };
        publish(1, true);
        let first = follow(&chats, false).recv().await.unwrap();
        let tasks = json!({
            "backgroundShells": [{ "id": "1" }], "backgroundTotalActive": 1, "agentIdle": true,
        });
        assert_eq!(first["backgroundTasks"], tasks);
        publish(0, false);
        let first = follow(&chats, false).recv().await.unwrap();
        assert_eq!(first.get("backgroundTasks"), None);
    }

    #[tokio::test]
    async fn tells_only_the_warm_changes_when_asked() {
        let chats = ChatDatabase::default();
        let change = |key: &str, status| vec![StatusChange { key: key.into(), status }];
        chats.warmth().tell("copilot", change("c", WarmStatus::Active));
        let mut lines = follow(&chats, true);
        assert_eq!(lines.recv().await.unwrap(), json!({ "warm": "active" }));
        chats.live_turns().begin("c").chunk("text");
        chats.warmth().tell("codex", change("c", WarmStatus::Warm));
        tokio::task::yield_now().await;
        for (status, shown) in [(WarmStatus::Warm, "warm"), (WarmStatus::Cold, "cold")] {
            chats.warmth().tell("copilot", change("c", status));
            let told = json!({ "type": "warm-status", "warmStatus": shown, "provider": "copilot" });
            assert_eq!(lines.recv().await.unwrap(), told);
        }
    }

    #[test]
    fn refuses_a_request_without_a_chat() {
        assert!(activity(&ChatDatabase::default(), &json!({ "provider": "copilot" })).is_none());
    }
}
