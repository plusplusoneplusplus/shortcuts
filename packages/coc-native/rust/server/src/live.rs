//! Live changes: which lists changed, for `EventService.Watch`.
//!
//! [`ChangeFeed`] is the Rust side of coc's `ServerChangeFeed`. Node's stores
//! and watchers still see most changes first, so this process keeps one stream
//! open to Node (`stream/changes`, coc's `rpc/changes-front.ts`) that carries
//! every signal of Node's feed in order. Code here that changes something
//! itself calls [`ChangeFeed::changed`]; subscribers get both.
//!
//! No signal is lost quietly: when the stream to Node breaks, every
//! subscription ends with an error, and the client that comes back starts
//! with a fresh read, as after a server restart.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use coc_api_core::change_feed::{changed_topics, watch_step, ChangeScopes, WatchStep};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{watch, Notify};
use tokio::time::Instant;

use crate::rpc::{self, RpcError, Upstream};

/// Every topic, in the order coc-api's `CHANGE_TOPICS` lists them.
pub const TOPICS: [&str; 16] = [
    "chats",
    "projects",
    "repos",
    "sandboxes",
    "servers",
    "queue",
    "tasks",
    "notes",
    "schedules",
    "work_items",
    "ralph",
    "crons",
    "git",
    "comments",
    "canvases",
    "config",
];

/// How long a new subscription waits for the stream to Node.
const CONNECT_WAIT: Duration = Duration::from_secs(10);
const RECONNECT_DELAY: Duration = Duration::from_secs(1);

/// Least time between two reads of a list that is watched.
const READ_INTERVAL: Duration = Duration::from_secs(1);
/// How long a watched list goes without a read when no change is signalled.
const READ_RESYNC: Duration = Duration::from_secs(60);

/// One change: its workspace (none = any) and the items it names (none = none
/// named).
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Signal {
    pub topic: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,
}

/// A topic that changed, with what changed since a subscription last got it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub topic: String,
    /// Empty when a signal named none.
    pub workspace_ids: Vec<String>,
    /// Empty when a signal named none.
    pub ids: Vec<String>,
}

/// The stream to Node is gone, so changes may have been missed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lost;

#[derive(Clone)]
pub struct ChangeFeed(Arc<Shared>);

struct Shared {
    subscribers: Mutex<Subscribers>,
    /// Whether the stream to Node is open.
    connected: watch::Sender<bool>,
}

#[derive(Default)]
struct Subscribers {
    next: u64,
    by_id: HashMap<u64, Pending>,
}

/// What one subscription has not got yet.
struct Pending {
    topics: Vec<String>,
    /// Per topic, the version it got last and the current one.
    seen: Vec<u64>,
    versions: Vec<u64>,
    scopes: ChangeScopes,
    wake: Arc<Notify>,
}

impl ChangeFeed {
    /// A feed that follows Node's for as long as this process runs.
    pub fn follow(node: Upstream) -> Self {
        let feed = Self(Arc::new(Shared {
            subscribers: Mutex::default(),
            connected: watch::Sender::new(false),
        }));
        let following = feed.clone();
        tokio::spawn(async move {
            loop {
                let error = following.receive(&node).await;
                following.lose();
                rpc::before_reconnect("the change stream", &error, RECONNECT_DELAY).await;
            }
        });
        feed
    }

    /// Pass on Node's signals until the stream breaks.
    async fn receive(&self, node: &Upstream) -> RpcError {
        let mut lines = match rpc::stream(node, "changes", &json!({})).await {
            Ok(lines) => lines,
            Err(error) => return error,
        };
        self.0.connected.send_replace(true);
        loop {
            match lines.next::<Vec<Signal>>().await {
                Ok(signals) => self.record(&signals),
                Err(error) => return error,
            }
        }
    }

    fn lose(&self) {
        // Under the lock, so no subscription is added to a lost stream.
        let mut subscribers = self.subscribers();
        self.0.connected.send_replace(false);
        for (_, lost) in subscribers.by_id.drain() {
            lost.wake.notify_one();
        }
    }

    fn subscribers(&self) -> MutexGuard<'_, Subscribers> {
        self.0.subscribers.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Signal one change that this process made.
    pub fn changed(&self, topic: &str, workspace_id: Option<&str>, ids: Option<Vec<String>>) {
        let workspace_id = workspace_id.map(str::to_owned);
        self.record(&[Signal { topic: topic.to_owned(), workspace_id, ids }]);
    }

    /// Changes that belong together: a subscription gets all of them in one
    /// round.
    fn record(&self, signals: &[Signal]) {
        for pending in self.subscribers().by_id.values_mut() {
            let mut heard = false;
            for signal in signals {
                let Some(topic) = pending.topics.iter().position(|t| *t == signal.topic) else {
                    continue;
                };
                pending.versions[topic] += 1;
                let workspace = signal.workspace_id.as_deref();
                pending.scopes.record(topic, workspace, signal.ids.as_deref());
                heard = true;
            }
            if heard {
                pending.wake.notify_one();
            }
        }
    }

    /// Hear every change of `topics` from now on.
    pub async fn subscribe(&self, topics: Vec<String>) -> Result<Subscription, Lost> {
        let mut connected = self.0.connected.subscribe();
        let register = async {
            loop {
                if connected.wait_for(|connected| *connected).await.is_err() {
                    return Err(Lost);
                }
                let mut subscribers = self.subscribers();
                if !*self.0.connected.borrow() {
                    continue;
                }
                let id = subscribers.next;
                subscribers.next += 1;
                let wake = Arc::new(Notify::new());
                let pending = Pending {
                    seen: vec![0; topics.len()],
                    versions: vec![0; topics.len()],
                    scopes: ChangeScopes::new(topics.len()),
                    topics,
                    wake: Arc::clone(&wake),
                };
                subscribers.by_id.insert(id, pending);
                return Ok(Subscription { feed: self.clone(), id, wake });
            }
        };
        tokio::time::timeout(CONNECT_WAIT, register).await.unwrap_or(Err(Lost))
    }
}

pub struct Subscription {
    feed: ChangeFeed,
    id: u64,
    wake: Arc<Notify>,
}

impl Subscription {
    /// The topics that changed since the last call, in the order asked for;
    /// waits until there is one.
    pub async fn changed(&mut self) -> Result<Vec<Change>, Lost> {
        loop {
            let changes = self.take()?;
            if !changes.is_empty() {
                return Ok(changes);
            }
            self.wake.notified().await;
        }
    }

    /// Whether a topic changed since the last [`Self::take`].
    fn moved(&self) -> Result<bool, Lost> {
        let subscribers = self.feed.subscribers();
        let pending = subscribers.by_id.get(&self.id).ok_or(Lost)?;
        Ok(pending.seen != pending.versions)
    }

    fn take(&self) -> Result<Vec<Change>, Lost> {
        let mut subscribers = self.feed.subscribers();
        let pending = subscribers.by_id.get_mut(&self.id).ok_or(Lost)?;
        let changed = changed_topics(&pending.seen, &pending.versions);
        pending.seen.clone_from(&pending.versions);
        let take = |topic: usize| {
            let (workspace_ids, ids) = pending.scopes.take(topic);
            Change { topic: pending.topics[topic].clone(), workspace_ids, ids }
        };
        Ok(changed.into_iter().map(take).collect())
    }
}

/// When a stream that watches a list reads it again: after its topic changed,
/// but no sooner than [`READ_INTERVAL`] after the last read, or once
/// [`READ_RESYNC`] has passed (coc's `WatchReads`).
pub struct WatchReads {
    changes: Subscription,
    read_at: Instant,
}

impl WatchReads {
    pub async fn start(feed: &ChangeFeed, topic: &str) -> Result<Self, Lost> {
        let changes = feed.subscribe(vec![topic.to_owned()]).await?;
        Ok(Self { changes, read_at: Instant::now() })
    }

    /// Notes a read that starts now: changes from here on bring the next one.
    pub fn read(&mut self) -> Result<(), Lost> {
        self.changes.take()?;
        self.read_at = Instant::now();
        Ok(())
    }

    /// Waits until the next read is due.
    pub async fn due(&self) -> Result<(), Lost> {
        let millis = |time: Duration| time.as_millis() as u64;
        loop {
            let moved = self.changes.moved()?;
            let (interval, resync) = (millis(READ_INTERVAL), millis(READ_RESYNC));
            // The stream sends its own heartbeats, so nothing else bounds a wait.
            let now = millis(self.read_at.elapsed());
            match watch_step(now, 0, interval, resync, u64::MAX, true, moved) {
                WatchStep::Read => return Ok(()),
                WatchStep::Delay(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                WatchStep::Wait(ms) => {
                    let wait = Duration::from_millis(ms);
                    let _ = tokio::time::timeout(wait, self.changes.wake.notified()).await;
                }
            }
        }
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.feed.subscribers().by_id.remove(&self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(connected: bool) -> ChangeFeed {
        let connected = watch::Sender::new(connected);
        ChangeFeed(Arc::new(Shared { subscribers: Mutex::default(), connected }))
    }

    fn topics(topics: &[&str]) -> Vec<String> {
        topics.iter().map(|topic| (*topic).to_owned()).collect()
    }

    fn change(topic: &str, workspaces: &[&str], ids: &[&str]) -> Change {
        Change { topic: topic.to_owned(), workspace_ids: topics(workspaces), ids: topics(ids) }
    }

    #[tokio::test]
    async fn a_subscription_gets_what_changed_since_its_last_round() {
        let feed = feed(true);
        let mut heard = feed.subscribe(topics(&["projects", "chats"])).await.unwrap();
        feed.changed("chats", Some("w1"), Some(topics(&["c1"])));
        feed.changed("git", Some("w1"), None);
        feed.changed("chats", Some("w2"), Some(topics(&["c2", "c1"])));
        feed.changed("projects", None, None);
        let first = heard.changed().await.unwrap();
        assert_eq!(
            first,
            [change("projects", &[], &[]), change("chats", &["w1", "w2"], &["c1", "c2"])]
        );
        // One signal that names no item means any item.
        feed.changed("chats", Some("w1"), Some(topics(&["c1"])));
        feed.changed("chats", Some("w1"), None);
        assert_eq!(heard.changed().await.unwrap(), [change("chats", &["w1"], &[])]);
    }

    #[tokio::test]
    async fn a_lost_stream_ends_its_subscriptions_and_new_ones_wait() {
        let feed = feed(true);
        let mut heard = feed.subscribe(topics(&["chats"])).await.unwrap();
        feed.changed("chats", None, None);
        feed.lose();
        assert_eq!(heard.changed().await, Err(Lost));

        let waiting = feed.clone();
        let waiting =
            tokio::spawn(async move { waiting.subscribe(topics(&["chats"])).await.is_ok() });
        tokio::task::yield_now().await;
        assert!(!waiting.is_finished());
        feed.0.connected.send_replace(true);
        assert!(waiting.await.unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn a_subscription_gives_up_when_node_never_answers() {
        assert!(feed(false).subscribe(topics(&["chats"])).await.is_err());
    }

    #[tokio::test(start_paused = true)]
    async fn a_watched_list_is_read_after_a_change_and_once_a_minute() {
        let feed = feed(true);
        let mut reads = WatchReads::start(&feed, "chats").await.unwrap();
        let start = Instant::now();
        // A change right after a read waits out the interval.
        reads.read().unwrap();
        feed.changed("chats", None, None);
        reads.due().await.unwrap();
        assert_eq!(start.elapsed(), READ_INTERVAL);
        // Other topics don't count; the resync does.
        reads.read().unwrap();
        feed.changed("git", None, None);
        reads.due().await.unwrap();
        assert_eq!(start.elapsed(), READ_INTERVAL + READ_RESYNC);
        // A change during a read brings the next one.
        reads.read().unwrap();
        tokio::time::sleep(READ_INTERVAL * 5).await;
        feed.changed("chats", None, None);
        reads.due().await.unwrap();
        assert_eq!(start.elapsed(), READ_INTERVAL * 6 + READ_RESYNC);
        feed.lose();
        assert_eq!(reads.due().await, Err(Lost));
    }

    #[tokio::test]
    async fn a_dropped_subscription_is_forgotten() {
        let feed = feed(true);
        drop(feed.subscribe(topics(&["chats"])).await.unwrap());
        assert!(feed.subscribers().by_id.is_empty());
    }
}
