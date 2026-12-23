//! `coc.v1.EventService`: the one live-update stream (`Watch`), over HTTP and
//! over the dashboard's WebSocket.
//!
//! This front owns the whole stream: the checks of the request, the
//! heartbeats, and the tag on every event. The `changes` subscriptions come
//! from [`ChangeFeed`]. The other targets are still made by Node: they run
//! as one `Watch` between this front and Node, whose events are passed on byte
//! for byte. When that part breaks, the client's stream ends with an error.
//!
//! The Node implementation is `createEventService` in coc-api's `events.ts`
//! and `watchChanges` in its `change-feed.ts`; both must send the same events
//! in the same order.

use std::collections::HashSet;
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{
    subscription::Target, watch_response::Event, Changed, Subscription, SubscriptionEnded,
    WatchRequest, WatchResponse,
};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::live::{ChangeFeed, TOPICS};
use crate::rpc::{self, Upstream};
use crate::streams::{self, Item};

use super::{encode, Code, Codec, ConnectError, Registry, ServiceContext};

pub const SERVICE: &str = "EventService";
pub const WATCH: &str = "coc.v1.EventService/Watch";

const MAX_SUBSCRIPTIONS: usize = 32;
const HEARTBEAT: Duration = Duration::from_secs(15);
/// Least time between two signals of one topic on a `changes` subscription.
const CHANGES_INTERVAL: Duration = Duration::from_secs(1);

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let node = context.node.clone();
    let feed = ChangeFeed::follow(node.clone());
    registry.register_stream(WATCH, move |codec, request, out| {
        watch(node.clone(), feed.clone(), codec, request, out)
    });
}

/// A subscription's encoded events, or the end of the whole stream.
type Events = mpsc::Sender<Result<Bytes, Bytes>>;

async fn watch(
    node: Upstream,
    feed: ChangeFeed,
    codec: Codec,
    request: WatchRequest,
    out: mpsc::Sender<Item>,
) -> Result<(), Bytes> {
    check(&request.subscriptions).map_err(|error| streams::end_with(&error))?;
    let (send, mut events) = mpsc::channel(32);
    // Dropped with this stream, which ends every subscription.
    let mut running = JoinSet::new();
    let mut from_node = Vec::new();
    for subscription in request.subscriptions {
        match subscription.target {
            Some(Target::Changes(changes)) => {
                let (feed, send) = (feed.clone(), send.clone());
                let events = Tagged { id: subscription.id, codec, send };
                running.spawn(async move { watch_changes(&feed, changes.topics, events).await });
            }
            _ => from_node.push(subscription),
        }
    }
    if !from_node.is_empty() {
        let send = send.clone();
        running.spawn(async move { pass_on(&node, codec, from_node, send).await });
    }
    drop(send);

    let heartbeat = heartbeat(codec);
    // The first one sends the headers; a first list can take a while.
    let mut next = heartbeat.clone();
    loop {
        // An error means that the client is gone, which stops this task.
        let _ = out.send(Item::Message(next)).await;
        let due = Instant::now() + HEARTBEAT;
        next = tokio::select! {
            event = events.recv() => match event {
                Some(event) => event?,
                None => return Ok(()),
            },
            Some(Err(_)) = running.join_next() => return Err(streams::broken()),
            () = tokio::time::sleep_until(due) => heartbeat.clone(),
        };
    }
}

fn check(subscriptions: &[Subscription]) -> Result<(), ConnectError> {
    let refuse = |message: String| Err(ConnectError::new(Code::InvalidArgument, message));
    if subscriptions.is_empty() {
        return refuse("at least one subscription is required".into());
    }
    if subscriptions.len() > MAX_SUBSCRIPTIONS {
        return refuse(format!("at most {MAX_SUBSCRIPTIONS} subscriptions per stream"));
    }
    let mut ids = HashSet::new();
    for Subscription { id, .. } in subscriptions {
        if id.is_empty() {
            return refuse("every subscription needs an id".into());
        }
        if !ids.insert(id) {
            return refuse(format!("duplicate subscription id {id}"));
        }
    }
    Ok(())
}

fn heartbeat(codec: Codec) -> Bytes {
    let event = Some(Event::Heartbeat(true));
    encode(codec, &WatchResponse { subscription_id: String::new(), event })
}

/// Where one subscription's events go.
struct Tagged {
    id: String,
    codec: Codec,
    send: Events,
}

impl Tagged {
    async fn send(&self, event: Event) {
        let response = WatchResponse { subscription_id: self.id.clone(), event: Some(event) };
        let _ = self.send.send(Ok(encode(self.codec, &response))).await;
    }
}

/// A `changes` subscription: `synced`, then one `changed` per topic that moved.
async fn watch_changes(feed: &ChangeFeed, asked: Vec<String>, events: Tagged) {
    let topics = known_topics(asked);
    if topics.is_empty() {
        return events.send(Event::Ended(SubscriptionEnded::default())).await;
    }
    let Ok(mut changes) = feed.subscribe(topics).await else {
        let _ = events.send.send(Err(streams::unreachable())).await;
        return;
    };
    events.send(Event::Synced(true)).await;
    loop {
        let Ok(changed) = changes.changed().await else {
            let _ = events.send.send(Err(streams::unreachable())).await;
            return;
        };
        for change in changed {
            let (topic, ids) = (change.topic, change.ids);
            let workspace_ids = change.workspace_ids;
            events.send(Event::Changed(Changed { topic, workspace_ids, ids })).await;
        }
        tokio::time::sleep(CHANGES_INTERVAL).await;
    }
}

/// The topics asked for that exist, each once; every topic when none is named.
fn known_topics(asked: Vec<String>) -> Vec<String> {
    if asked.is_empty() {
        return TOPICS.map(str::to_owned).into();
    }
    let mut seen = HashSet::new();
    let known = |topic: &String| TOPICS.contains(&topic.as_str()) && seen.insert(topic.clone());
    asked.into_iter().filter(known).collect()
}

/// The subscriptions Node still makes the events of.
async fn pass_on(node: &Upstream, codec: Codec, subscriptions: Vec<Subscription>, events: Events) {
    let request = encode(codec, &WatchRequest { subscriptions });
    let mut from_node = rpc::server_stream(node.clone(), WATCH, codec, request);
    // This stream has heartbeats of its own.
    let heartbeat = heartbeat(codec);
    loop {
        match from_node.recv().await {
            Some(Item::Message(message)) if message == heartbeat => {}
            Some(Item::Message(message)) => {
                let _ = events.send(Ok(message)).await;
            }
            // Every subscription has ended, each with its own event.
            Some(Item::End(end)) if &end[..] == b"{}" => return,
            Some(Item::End(end)) => {
                let _ = events.send(Err(end)).await;
                return;
            }
            None => {
                let _ = events.send(Err(streams::broken())).await;
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_and_repeated_topics_are_left_out() {
        let asked = |topics: &[&str]| topics.iter().map(|t| (*t).to_owned()).collect::<Vec<_>>();
        assert_eq!(known_topics(asked(&["git", "x", "chats", "git"])), ["git", "chats"]);
        assert!(known_topics(asked(&["x"])).is_empty());
        assert_eq!(known_topics(Vec::new()), TOPICS);
    }
}
