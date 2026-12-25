//! `coc.v1.EventService`: the one live-update stream (`Watch`), over HTTP and
//! over the dashboard's WebSocket.
//!
//! This front owns the whole stream: the checks of the request, the
//! heartbeats, and the tag on every event. The `changes` subscriptions come
//! from [`ChangeFeed`], the `files` ones from `watch_files` and, when it owns
//! the chat database (`sqlite`), the `chats` ones from `watch_chats`, the
//! `projects` ones from `watch_projects`, a chat's `activity` from
//! `watch_chat`, its messages from `watch_messages` and the `notifications`
//! from `project_notifications`. The `messages` ones come from
//! `watch_messaging` when it owns both the Teams chats and the accounts.
//! What it doesn't own is still made by Node: those subscriptions run as one
//! `Watch` between this front and Node, whose events are passed on byte for
//! byte. When that part breaks, the client's stream ends with an error.
//!
//! The Node implementation is `createEventService` in coc-api's `events.ts`
//! and `watchChanges` in its `change-feed.ts`; both must send the same events
//! in the same order.

use std::collections::HashSet;
use std::sync::{Arc, Once};
use std::time::Duration;

use bytes::Bytes;
use coc_api::v1::{
    subscription::Target, watch_response::Event, Changed, Subscription, SubscriptionEnded,
    WatchChatRequest, WatchChatsRequest, WatchFilesRequest, WatchProjectsRequest, WatchRequest,
    WatchResponse,
};
use tokio::sync::mpsc;
use tokio::task::JoinSet;
use tokio::time::Instant;

use crate::account_chats::AccountChats;
use crate::chat_database::ChatDatabase;
use crate::live::{ChangeFeed, TOPICS};
use crate::rpc::{self, Upstream};
use crate::streams::{self, Item};
use crate::teams_chats::TeamsChats;

use super::chat_reads::ChatReads;
use super::project_notifications::{ProjectNotifications, Subscription as Notified};
use super::watch_chat::WatchedChat;
use super::watch_chats::{Stopped, WatchedChats};
use super::watch_files::FileWatches;
use super::watch_messages::WatchedMessages;
use super::watch_messaging::WatchedMessaging;
use super::watch_projects::WatchedProjects;
use super::{encode, Answer, Code, Codec, ConnectError, Registry, ServiceContext};

pub const SERVICE: &str = "EventService";
pub const WATCH: &str = "coc.v1.EventService/Watch";

const MAX_SUBSCRIPTIONS: usize = 32;
const HEARTBEAT: Duration = Duration::from_secs(15);
/// Least time between two signals of one topic on a `changes` subscription.
const CHANGES_INTERVAL: Duration = Duration::from_secs(1);

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let node = context.node.clone();
    let database = context.stores.chats.clone();
    let chats = database.clone().map(|chats| ChatReads::new(chats, node.clone(), None));
    let notifications =
        database.clone().map(|chats| ProjectNotifications::follow(chats, node.clone()));
    let feed = ChangeFeed::follow(node.clone());
    let files = FileWatches::default();
    let messaging = context.stores.teams_chats.clone().zip(context.stores.account_chats.clone());
    let sources = Sources { node, feed, files, chats, database, notifications, messaging };
    registry.register_stream(WATCH, move |codec, request, out| {
        watch(sources.clone(), codec, request, out)
    });
}

/// Where the events come from.
#[derive(Clone)]
struct Sources {
    node: Upstream,
    feed: ChangeFeed,
    files: FileWatches,
    /// The chats, when this process owns their database.
    chats: Option<Arc<ChatReads>>,
    /// That database, which has the projects too.
    database: Option<ChatDatabase>,
    notifications: Option<ProjectNotifications>,
    /// The chats of the Messages view, when this process owns all of them.
    messaging: Option<(TeamsChats, AccountChats)>,
}

/// A subscription's encoded events, or the end of the whole stream.
type Events = mpsc::Sender<Result<Bytes, Bytes>>;

async fn watch(
    sources: Sources,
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
        let Subscription { id, target } = subscription;
        let events = Tagged { id, codec, send: send.clone() };
        match (target, sources.chats.clone()) {
            (Some(Target::Changes(changes)), _) => {
                let feed = sources.feed.clone();
                running.spawn(async move { watch_changes(&feed, changes.topics, events).await });
            }
            (Some(Target::Files(request)), _) => {
                let sources = sources.clone();
                running.spawn(async move { watch_files(&sources, request, events).await });
            }
            (Some(Target::Projects(request)), Some(_)) => {
                let sources = sources.clone();
                running.spawn(async move { watch_projects(&sources, request, events).await });
            }
            (Some(Target::Chats(request)), Some(chats)) => {
                let sources = sources.clone();
                running.spawn(async move { watch_chats(&sources, chats, request, events).await });
            }
            (Some(Target::Chat(request)), Some(chats)) => {
                let node = sources.node.clone();
                running.spawn(async move {
                    match request.activity {
                        true => watch_chat(&node, chats, request, events).await,
                        false => watch_messages(&node, chats, request, events).await,
                    }
                });
            }
            (Some(Target::Notifications(request)), _) => match &sources.notifications {
                Some(all) => {
                    let sent = all.subscribe();
                    running.spawn(async move { watch_notifications(sent, events).await });
                }
                None => {
                    let target = Some(Target::Notifications(request));
                    from_node.push(Subscription { id: events.id, target });
                }
            },
            (Some(Target::Messages(_)), _) if sources.messaging.is_some() => {
                let messaging = sources.messaging.clone();
                running.spawn(async move { watch_messaging(messaging, events).await });
            }
            (target, _) => from_node.push(Subscription { id: events.id, target }),
        }
    }
    if !from_node.is_empty() {
        let send = send.clone();
        running.spawn(async move { pass_on(&sources.node, codec, from_node, send).await });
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

    /// The end of this subscription alone, because of an error.
    async fn fail(&self, error: &ConnectError) {
        let (code, message) = (error.code.as_str().to_owned(), error.message.clone());
        self.send(Event::Ended(SubscriptionEnded { code, message })).await;
    }

    /// The end of the whole stream: changes may have been missed.
    async fn lost(&self) {
        let _ = self.send.send(Err(streams::unreachable())).await;
    }
}

/// A `changes` subscription: `synced`, then one `changed` per topic that moved.
async fn watch_changes(feed: &ChangeFeed, asked: Vec<String>, events: Tagged) {
    let topics = known_topics(asked);
    if topics.is_empty() {
        return events.send(Event::Ended(SubscriptionEnded::default())).await;
    }
    let Ok(mut changes) = feed.subscribe(topics).await else { return events.lost().await };
    events.send(Event::Synced(true)).await;
    loop {
        let Ok(changed) = changes.changed().await else { return events.lost().await };
        for change in changed {
            let (topic, ids) = (change.topic, change.ids);
            let workspace_ids = change.workspace_ids;
            events.send(Event::Changed(Changed { topic, workspace_ids, ids })).await;
        }
        tokio::time::sleep(CHANGES_INTERVAL).await;
    }
}

/// Every project notification from now on.
async fn watch_notifications(mut sent: Notified, events: Tagged) {
    while let Some(notification) = sent.next().await {
        events.send(Event::Notification(notification)).await;
    }
    events.lost().await;
}

/// What happens in the chats of the Messages view, from now on.
async fn watch_messaging(messaging: Option<(TeamsChats, AccountChats)>, events: Tagged) {
    let Some((teams, accounts)) = messaging else { return };
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first Messages view followed here"));
    let (mut watched, mut found) = WatchedMessaging::open(&teams, &accounts);
    loop {
        for event in found {
            events.send(Event::Messaging(event)).await;
        }
        found = watched.next().await;
    }
}

/// A `chats` subscription. A list this front does not model is Node's from
/// the start; once it is followed here, it stays here.
async fn watch_chats(
    sources: &Sources,
    chats: Arc<ChatReads>,
    request: WatchChatsRequest,
    events: Tagged,
) {
    let opened = WatchedChats::open(chats, &sources.feed, request.clone()).await;
    let (mut watched, mut found) = match opened {
        Ok(opened) => opened,
        Err(Stopped::Answer(Answer::Decline)) => {
            return leave(&sources.node, Target::Chats(request), events).await;
        }
        Err(stopped) => return stop(stopped, &events).await,
    };
    // The log of answered methods counts whole streams, not their targets.
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first chat list followed here"));
    loop {
        for event in found {
            events.send(event).await;
        }
        found = match watched.next().await {
            Ok(found) => found,
            Err(stopped) => return stop(stopped, &events).await,
        };
    }
}

/// The project list; that of a database of Node's is Node's.
async fn watch_projects(sources: &Sources, request: WatchProjectsRequest, events: Tagged) {
    let Some(database) = sources.database.clone() else {
        return leave(&sources.node, Target::Projects(request), events).await;
    };
    let (mut watched, mut found) =
        match WatchedProjects::open(database, &sources.feed, request).await {
            Ok(opened) => opened,
            Err(Stopped::Answer(Answer::Decline)) => {
                return leave(&sources.node, Target::Projects(request), events).await;
            }
            Err(stopped) => return stop(stopped, &events).await,
        };
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first project list followed here"));
    loop {
        for event in found {
            events.send(event).await;
        }
        found = match watched.next().await {
            Ok(found) => found,
            Err(stopped) => return stop(stopped, &events).await,
        };
    }
}

/// The files of a repo: `synced` once they are watched, then each change.
async fn watch_files(sources: &Sources, request: WatchFilesRequest, events: Tagged) {
    let mut watched = match sources.files.open(sources.node.addr, request.repo_id).await {
        Ok(watched) => watched,
        Err(error) => return events.fail(&error).await,
    };
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first files watched here"));
    events.send(Event::Synced(true)).await;
    loop {
        events.send(Event::FilesChanged(watched.next().await)).await;
    }
}

/// The activity of a chat; one this front does not model is Node's.
async fn watch_chat(
    node: &Upstream,
    chats: Arc<ChatReads>,
    request: WatchChatRequest,
    events: Tagged,
) {
    let (mut watched, sent) = match WatchedChat::open(chats, request.clone()).await {
        Ok(opened) => opened,
        Err(Stopped::Answer(Answer::Decline)) => {
            return leave(node, Target::Chat(request), events).await;
        }
        Err(stopped) => return stop(stopped, &events).await,
    };
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first chat activity followed here"));
    let mut next = Some(sent);
    while let Some(sent) = next {
        for activity in sent {
            events.send(Event::Activity(activity)).await;
        }
        next = match watched.next().await {
            Ok(next) => next,
            Err(stopped) => return stop(stopped, &events).await,
        };
    }
    events.send(Event::Ended(SubscriptionEnded::default())).await;
}

/// A chat's row and messages; those of a database of Node's are Node's.
async fn watch_messages(
    node: &Upstream,
    chats: Arc<ChatReads>,
    request: WatchChatRequest,
    events: Tagged,
) {
    let (mut watched, found) = match WatchedMessages::open(chats, request.clone()).await {
        Ok(opened) => opened,
        Err(Stopped::Answer(Answer::Decline)) => {
            return leave(node, Target::Chat(request), events).await;
        }
        Err(stopped) => return stop(stopped, &events).await,
    };
    static FIRST: Once = Once::new();
    FIRST.call_once(|| eprintln!("[coc-server] first chat messages followed here"));
    let mut next = Some(found);
    while let Some(found) = next {
        for event in found {
            events.send(event).await;
        }
        next = match watched.next().await {
            Ok(next) => next,
            Err(stopped) => return stop(stopped, &events).await,
        };
    }
    events.send(Event::Ended(SubscriptionEnded::default())).await;
}

/// Leaves a subscription to Node.
async fn leave(node: &Upstream, target: Target, events: Tagged) {
    let subscription = Subscription { id: events.id, target: Some(target) };
    pass_on(node, events.codec, vec![subscription], events.send).await;
}

async fn stop(stopped: Stopped, events: &Tagged) {
    match stopped {
        Stopped::Lost => events.lost().await,
        Stopped::Answer(Answer::Error(error)) => events.fail(&error).await,
        // The client comes back, and what it follows is then Node's from the start.
        Stopped::Answer(_) => {
            let message = "this can no longer be followed here";
            events.fail(&ConnectError::new(Code::Unavailable, message)).await;
        }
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
    let ids: Vec<String> = subscriptions.iter().map(|asked| asked.id.clone()).collect();
    let request = encode(codec, &WatchRequest { subscriptions });
    let mut from_node = rpc::server_stream(node.clone(), WATCH, codec, request, false);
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
                let Some(error) = not_here(&end) else {
                    let _ = events.send(Err(end)).await;
                    return;
                };
                for id in ids {
                    Tagged { id, codec, send: events.clone() }.fail(&error).await;
                }
                return;
            }
            None => {
                let _ = events.send(Err(streams::broken())).await;
                return;
            }
        }
    }
}

/// The refusal of a server without Node (`without_node.rs`). It ends what it
/// is about and leaves the page the rest of its stream.
fn not_here(end: &[u8]) -> Option<ConnectError> {
    let error = serde_json::from_slice::<serde_json::Value>(end).ok()?["error"].take();
    let message = error["message"].as_str().unwrap_or_default();
    (error["code"] == Code::Unimplemented.as_str())
        .then(|| ConnectError::new(Code::Unimplemented, message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_not_here_ends_alone() {
        let end = |code| streams::end_with(&ConnectError::new(code, "why"));
        let error = not_here(&end(Code::Unimplemented)).unwrap();
        assert_eq!((error.code.as_str(), &error.message[..]), ("unimplemented", "why"));
        assert!(not_here(&end(Code::Unavailable)).is_none());
        assert!(not_here(b"{}").is_none());
    }

    #[test]
    fn unknown_and_repeated_topics_are_left_out() {
        let asked = |topics: &[&str]| topics.iter().map(|t| (*t).to_owned()).collect::<Vec<_>>();
        assert_eq!(known_topics(asked(&["git", "x", "chats", "git"])), ["git", "chats"]);
        assert!(known_topics(asked(&["x"])).is_empty());
        assert_eq!(known_topics(Vec::new()), TOPICS);
    }
}
