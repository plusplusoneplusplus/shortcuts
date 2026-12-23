//! The `chats` target of `EventService.Watch`: a chat list that stays current.
//!
//! First every chat of the list and `synced`, then after each change only the
//! chats that differ from what this subscription was sent, and the ids of
//! those that left the list. The Node implementation is `watchChats` in coc's
//! `server/rpc/chat-service.ts`.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use coc_api::v1::{watch_response::Event, Chat, ListChatsRequest, WatchChatsRequest};

use super::chat_reads::ChatReads;
use super::Answer;
use crate::live::{ChangeFeed, Lost, WatchReads};

const TOPIC: &str = "chats";

/// Why a subscription stopped.
pub enum Stopped {
    /// The changes can no longer be followed.
    Lost,
    /// The list could not be read, or (`Decline`) is Node's to read.
    Answer(Answer),
}

impl From<Lost> for Stopped {
    fn from(_: Lost) -> Self {
        Stopped::Lost
    }
}

impl From<Answer> for Stopped {
    fn from(answer: Answer) -> Self {
        Stopped::Answer(answer)
    }
}

pub struct WatchedChats {
    chats: Arc<ChatReads>,
    request: ListChatsRequest,
    reads: WatchReads,
    sent: Sent<Chat>,
}

impl WatchedChats {
    /// Reads the list; the events are what to send for it.
    pub async fn open(
        chats: Arc<ChatReads>,
        feed: &ChangeFeed,
        request: WatchChatsRequest,
    ) -> Result<(Self, Vec<Event>), Stopped> {
        let request = ListChatsRequest {
            project_id: request.project_id,
            kinds: request.kinds,
            include_done: request.include_done,
            all_projects: request.all_projects,
            states: request.states,
            include_archived: request.include_archived,
            pinned_only: request.pinned_only,
            ..Default::default()
        };
        let reads = WatchReads::start(feed, TOPIC).await?;
        let mut watched = Self { chats, request, reads, sent: Sent::new(CHATS) };
        let mut events = watched.read().await?;
        events.push(Event::Synced(true));
        Ok((watched, events))
    }

    /// Waits for a change and reads again; no events when it was not one of
    /// this list.
    pub async fn next(&mut self) -> Result<Vec<Event>, Stopped> {
        self.reads.due().await?;
        self.read().await
    }

    async fn read(&mut self) -> Result<Vec<Event>, Stopped> {
        // Before the read, so a change during it brings the next one.
        self.reads.read()?;
        let list = Arc::clone(&self.chats).list(self.request.clone()).await?;
        Ok(self.sent.update(list.chats))
    }
}

const CHATS: Row<Chat> = Row { id: |chat| &chat.id, listed: Event::Chat, left: Event::RemovedChatId };

/// How a list tells of its rows.
pub struct Row<T> {
    pub id: fn(&T) -> &String,
    pub listed: fn(T) -> Event,
    pub left: fn(String) -> Event,
}

/// The rows a subscription was sent, in the order it first got them.
pub struct Sent<T> {
    row: Row<T>,
    order: Vec<String>,
    rows: HashMap<String, T>,
}

impl<T: Clone + PartialEq> Sent<T> {
    pub fn new(row: Row<T>) -> Self {
        Self { row, order: Vec::new(), rows: HashMap::new() }
    }

    /// What to send for the list as it is now: the rows that differ, then the
    /// ids of those that left.
    pub fn update(&mut self, current: Vec<T>) -> Vec<Event> {
        let Self { row, order, rows } = self;
        let ids: HashSet<String> = current.iter().map(|item| (row.id)(item).clone()).collect();
        let mut events = Vec::new();
        for item in current {
            let id = (row.id)(&item);
            match rows.insert(id.clone(), item.clone()) {
                Some(before) if before == item => continue,
                Some(_) => {}
                None => order.push(id.clone()),
            }
            events.push((row.listed)(item));
        }
        order.retain(|id| {
            let listed = ids.contains(id);
            if !listed {
                rows.remove(id);
                events.push((row.left)(id.clone()));
            }
            listed
        });
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat(id: &str, title: &str) -> Chat {
        Chat { id: id.to_owned(), title: title.to_owned(), ..Default::default() }
    }

    fn removed(id: &str) -> Event {
        Event::RemovedChatId(id.to_owned())
    }

    #[test]
    fn sends_only_what_changed_and_what_left() {
        let mut sent = Sent::new(CHATS);
        let first = vec![chat("a", "A"), chat("b", "B"), chat("c", "C")];
        assert_eq!(sent.update(first.clone()).len(), 3);
        assert_eq!(sent.update(first), []);
        // The changed chat in list order, then those gone as first sent.
        let next = vec![chat("d", "D"), chat("b", "B2")];
        let events = sent.update(next);
        let changed = [Event::Chat(chat("d", "D")), Event::Chat(chat("b", "B2"))];
        assert_eq!(events, [&changed[..], &[removed("a"), removed("c")]].concat());
        // A chat that comes back is new again.
        assert_eq!(
            sent.update(vec![chat("a", "A")]),
            [Event::Chat(chat("a", "A")), removed("b"), removed("d")]
        );
    }
}
