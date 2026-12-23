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
    sent: Sent,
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
        let mut watched = Self { chats, request, reads, sent: Sent::default() };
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

/// The chats a subscription was sent, in the order it first got them.
#[derive(Default)]
struct Sent {
    order: Vec<String>,
    chats: HashMap<String, Chat>,
}

impl Sent {
    fn update(&mut self, current: Vec<Chat>) -> Vec<Event> {
        let ids: HashSet<String> = current.iter().map(|chat| chat.id.clone()).collect();
        let mut events = Vec::new();
        for chat in current {
            match self.chats.insert(chat.id.clone(), chat.clone()) {
                Some(before) if before == chat => continue,
                Some(_) => {}
                None => self.order.push(chat.id.clone()),
            }
            events.push(Event::Chat(chat));
        }
        let Self { order, chats } = self;
        order.retain(|id| {
            let listed = ids.contains(id);
            if !listed {
                chats.remove(id);
                events.push(Event::RemovedChatId(id.clone()));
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
        let mut sent = Sent::default();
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
