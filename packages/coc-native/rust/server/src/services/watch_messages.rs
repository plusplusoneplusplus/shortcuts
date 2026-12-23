//! The `chat` target of `EventService.Watch` without `activity`: what the
//! phone apps follow. The chat, then every change of its row and messages, the
//! streaming reply as it grows, and the messages a rewind took away.
//!
//! The chat is read here once a second. Between two reads the newest text of
//! a reply that streams in Node comes from Node's `chat-reply` stream (coc's
//! `streaming/front-chat-activity.ts`). The Node implementation is `watchChat`
//! in coc's `server/rpc/chat-service.ts`.
//!
//! A turn this process writes itself (`crate::turn_writes`) is followed from
//! its live turn instead, by the same rules: its row is stored before the chat
//! is read, its text as it grows comes at most every 100 ms (as Node's
//! `chat-reply`), and the finished reply comes from a read once its final turn
//! and status are stored. Node's lines for such a turn are left out.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{watch_response::Event, Chat, Message, Part, PartUpdate, WatchChatRequest};
use coc_native_core::ralph::json::Js;
use serde_json::json;
use tokio::time::Instant;

use super::chat_reads::{blocking, ChatReads, Light};
use super::chat_service::{History, PAGE_SIZE};
use super::watch_chat::not_found;
use super::watch_chats::Stopped;
use super::{failed, node_query_failed, Answer};
use crate::chat_messages::values::{is_true, text, Read};
use crate::chat_messages::{limit_outputs, number_attachments, Chat as Messages};
use crate::rpc::{self, Lines};
use crate::turn_writes::{Line, LiveTurn};
use tokio::sync::mpsc;

const STREAM: &str = "chat-reply";
/// Between two reads of the chat.
const READ_INTERVAL: Duration = Duration::from_secs(1);
/// Turns of each read after the first.
const NEWEST: i64 = 4;
/// Between two growths of a reply written here, as Node's `chat-reply`.
const REPLY_INTERVAL: Duration = Duration::from_millis(100);

pub struct WatchedMessages {
    chats: Arc<ChatReads>,
    request: WatchChatRequest,
    state: State,
    read_at: Instant,
}

enum State {
    /// Not stored yet: in the queue, as Node last had it.
    Waiting(Option<Box<Chat>>),
    Following(Box<Following>),
    Gone,
}

struct Following {
    chat: Chat,
    /// The last page read, with the reply as last heard.
    history: History,
    sent: Sent,
    /// The streaming reply, each time it has grown.
    reply: Reply,
}

/// The streaming reply, each time it has grown: Node's, or that of a turn
/// this process writes.
struct Reply {
    chat: String,
    node: Lines,
    written: Option<Written>,
}

/// A turn this process writes, followed.
struct Written {
    turn: Arc<LiveTurn>,
    lines: mpsc::UnboundedReceiver<Line>,
    /// The text last sent.
    sent: Option<String>,
    /// When it was sent.
    at: Instant,
    /// The reply grew since.
    grown: bool,
}

impl Reply {
    /// Follows the chat's turn written here, if it has one that this does not
    /// follow yet: its row is stored first. Before the chat is read, so the
    /// read has all that came before the first growth.
    async fn attach(&mut self, chats: &ChatReads) -> Read<()> {
        let turns = chats.chats.live_turns();
        let Some(turn) = turns.get(&self.chat).filter(|turn| !turn.finalized()) else {
            return Ok(());
        };
        if self.written.as_ref().is_some_and(|written| Arc::ptr_eq(&written.turn, &turn)) {
            return Ok(());
        }
        let database = chats.store()?.database;
        let followed = turn.stored_follow(database).await;
        let (_, lines) = followed.map_err(|error| failed("storing the reply", error))?;
        let at = Instant::now() - REPLY_INTERVAL;
        self.written = Some(Written { turn, lines, sent: None, at, grown: false });
        Ok(())
    }

    /// The reply once it has grown.
    async fn next(&mut self, chats: &ChatReads) -> Result<Js, Stopped> {
        loop {
            let Some(written) = &mut self.written else {
                let reply = self.node.next_js().await?;
                // Node's copy of a turn written here, before it is followed.
                let turns = chats.chats.live_turns();
                if turns.get(&self.chat).is_some_and(|turn| !turn.finalized()) {
                    continue;
                }
                return Ok(reply);
            };
            if written.grown {
                tokio::time::sleep_until(written.at + REPLY_INTERVAL).await;
                written.grown = false;
                written.at = Instant::now();
                let live = written.turn.live();
                let content = text(&live, "content");
                if live != Js::Null && written.sent.as_deref() != Some(content) {
                    written.sent = Some(content.to_owned());
                    return Ok(live);
                }
                continue;
            }
            tokio::select! {
                // Node's copy of the turn: left out.
                reply = self.node.next_js() => {
                    reply?;
                }
                line = written.lines.recv() => match line {
                    Some(Line::Event { item: Some(_), .. }) => written.grown = true,
                    Some(_) => {}
                    None => self.written = None,
                },
            }
        }
    }
}

impl WatchedMessages {
    /// Reads the chat; the events are what to send for it.
    pub async fn open(
        chats: Arc<ChatReads>,
        request: WatchChatRequest,
    ) -> Result<(Self, Vec<Event>), Stopped> {
        // Refused before anything is asked of Node when the database is Node's.
        chats.store()?;
        let state = State::Waiting(None);
        let mut watched = Self { chats, request, state, read_at: Instant::now() };
        let events = watched.start().await?;
        Ok((watched, events))
    }

    /// Waits for the next change; `None` once the chat is gone.
    pub async fn next(&mut self) -> Result<Option<Vec<Event>>, Stopped> {
        let due = tokio::time::sleep_until(self.read_at + READ_INTERVAL);
        let events = match &mut self.state {
            State::Gone => return Ok(None),
            State::Waiting(_) => {
                due.await;
                self.start().await?
            }
            State::Following(following) => tokio::select! {
                // A reply heard before a read must not replace what it finds.
                biased;
                reply = following.reply.next(&self.chats) => following.grown(&reply?)?,
                () = due => {
                    self.read_at = Instant::now();
                    let events = following.read(&self.chats, &self.request.chat_id).await?;
                    match events {
                        Some(events) => events,
                        None => {
                            self.state = State::Gone;
                            return Ok(None);
                        }
                    }
                }
            },
        };
        Ok(Some(events.into_iter().map(|event| self.limited(event)).collect()))
    }

    /// The chat with its newest messages, or as the queue has it.
    async fn start(&mut self) -> Result<Vec<Event>, Stopped> {
        self.read_at = Instant::now();
        let id = &self.request.chat_id;
        // Heard from before the first read, so no text is missed.
        let node = rpc::stream(&self.chats.node, STREAM, &json!({ "chatId": id })).await?;
        let mut reply = Reply { chat: id.clone(), node, written: None };
        reply.attach(&self.chats).await?;
        let Some((chat, history)) = read(&self.chats, id, PAGE_SIZE).await? else {
            return self.wait().await;
        };
        let messages = messages(&history)?;
        let mut events = vec![Event::Chat(chat.clone())];
        // Read before anything is sent, so every later change is seen as one.
        let after = &self.request.after_message_id;
        if !after.is_empty() {
            let from = messages.iter().position(|message| message.id == *after);
            let news = &messages[from.map_or(0, |at| at + 1)..];
            events.extend(news.iter().cloned().map(Event::Message));
        }
        let following = Following { chat, history, sent: Sent(messages), reply };
        self.state = State::Following(Box::new(following));
        Ok(events.into_iter().map(|event| self.limited(event)).collect())
    }

    async fn wait(&mut self) -> Result<Vec<Event>, Stopped> {
        let queued = rpc::get_chat(self.chats.node.addr, &self.request.chat_id)
            .await
            .map_err(|error| node_query_failed("asking Node for a chat in its queue", error))?;
        let queued = queued.ok_or_else(|| not_found(&self.request.chat_id))?;
        let State::Waiting(known) = &mut self.state else { return Ok(Vec::new()) };
        if known.as_deref() == Some(&queued) {
            return Ok(Vec::new());
        }
        *known = Some(Box::new(queued.clone()));
        Ok(vec![Event::Chat(queued)])
    }

    /// The event as the client asked for it.
    fn limited(&self, mut event: Event) -> Event {
        let request = &self.request;
        let limit = |message: &mut Message| {
            limit_outputs(message, request.tool_output_max_bytes, &request.keep_tool_names);
        };
        match &mut event {
            Event::Message(message) => {
                limit(message);
                number_attachments(message, request.omit_attachment_data);
            }
            Event::Part(PartUpdate { part, .. }) => {
                let parts: Vec<Part> = part.take().into_iter().collect();
                let mut message = Message { parts, ..Default::default() };
                limit(&mut message);
                *part = message.parts.pop();
            }
            _ => {}
        }
        event
    }
}

impl Following {
    /// The reply has grown.
    fn grown(&mut self, reply: &Js) -> Read<Vec<Event>> {
        // Said before the last read, which already found more.
        let streaming = |turn: &&Js| is_true(turn, "streaming");
        let known = self.history.turns.iter().rev().find(streaming);
        let stale = known.is_none_or(|turn| {
            let (known, now) = (text(turn, "content"), text(reply, "content"));
            known.len() > now.len() && known.starts_with(now)
        });
        if stale {
            return Ok(Vec::new());
        }
        self.history.with_live(Some(reply));
        Ok(self.sent.changes(messages(&self.history)?))
    }

    /// `None`: the chat was deleted.
    async fn read(
        &mut self,
        chats: &Arc<ChatReads>,
        id: &str,
    ) -> Result<Option<Vec<Event>>, Stopped> {
        self.reply.attach(chats).await?;
        let Some((chat, history)) = read(chats, id, NEWEST).await? else { return Ok(None) };
        let mut events = Vec::new();
        if self.chat != chat {
            self.chat = chat.clone();
            events.push(Event::Chat(chat));
        }
        self.history = history;
        let messages = messages(&self.history)?;
        events.extend(self.sent.removed(&messages));
        events.extend(self.sent.changes(messages));
        Ok(Some(events))
    }
}

/// The chat and a page of its turns, the streaming reply as Node has it.
pub(super) async fn read(chats: &Arc<ChatReads>, id: &str, turns: i64) -> Read<Option<(Chat, History)>> {
    let light = chats.light(id.to_owned()).await;
    let light = light.map_err(|answer| match answer {
        Answer::Decline => failed("reading the chat", "it holds a value that can't be read"),
        answer => answer,
    });
    let Some(Light { mut chat, live }) = light? else { return Ok(None) };
    // Only `GetChat` carries the pad.
    chat.pad = None;
    let store = chats.store()?;
    let id = id.to_owned();
    blocking(move || {
        let history = History::read_whole_replies(&store.database, &id, "", turns, None)?;
        Ok(history.map(|mut history| {
            history.with_live(live.as_ref());
            (chat, history)
        }))
    })
    .await
}

pub(super) fn messages(history: &History) -> Read<Vec<Message>> {
    Messages::of(text(&history.process, "id"), &history.process)?.messages(&history.turns)
}

/// The turn a message shows (`t3`, or `t3.1` after a steer).
fn turn_of(message_id: &str) -> Option<u64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let id = message_id.strip_prefix('t')?;
    let (turn, section) = id.split_once('.').unwrap_or((id, "0"));
    if !digits(turn) || !digits(section) {
        return None;
    }
    turn.parse().ok()
}

/// The messages the client has, in the order it first got them.
struct Sent(Vec<Message>);

impl Sent {
    /// What the client does not have yet.
    fn changes(&mut self, messages: Vec<Message>) -> Vec<Event> {
        messages.into_iter().filter_map(|message| self.change(message)).collect()
    }

    fn change(&mut self, message: Message) -> Option<Event> {
        let Some(before) = self.0.iter_mut().find(|sent| sent.id == message.id) else {
            self.0.push(message.clone());
            return Some(Event::Message(message));
        };
        if *before == message {
            return None;
        }
        let same = message.parts.len().saturating_sub(1);
        let only_text_grew = message.streaming
            && before.parts.len() == message.parts.len()
            && before.parts[..same] == message.parts[..same];
        *before = message.clone();
        Some(match only_text_grew {
            true => Event::Part(PartUpdate {
                message_id: message.id,
                part: message.parts.into_iter().last(),
            }),
            false => Event::Message(message),
        })
    }

    /// A rewind drops turns: what was sent of this page's turns or later ones
    /// and isn't in the page is gone.
    fn removed(&mut self, page: &[Message]) -> Vec<Event> {
        let oldest = page.iter().filter_map(|message| turn_of(&message.id)).min();
        let present: HashSet<&str> = page.iter().map(|message| message.id.as_str()).collect();
        let mut events = Vec::new();
        self.0.retain(|sent| {
            let kept = present.contains(sent.id.as_str())
                || match turn_of(&sent.id) {
                    None => true,
                    Some(turn) => !page.is_empty() && oldest.is_none_or(|oldest| turn < oldest),
                };
            if !kept {
                events.push(Event::RemovedMessageId(sent.id.clone()));
            }
            kept
        });
        events
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_api::v1::part::Kind;

    fn message(id: &str, streaming: bool, texts: &[&str]) -> Message {
        let part = |(at, text): (usize, &&str)| Part {
            id: format!("text-{at}"),
            kind: Some(Kind::Text((*text).to_owned())),
            ..Default::default()
        };
        let parts = texts.iter().enumerate().map(part).collect();
        Message { id: id.to_owned(), streaming, parts, ..Default::default() }
    }

    #[test]
    fn a_growing_reply_sends_only_its_last_part() {
        let mut sent = Sent(vec![message("t1", true, &["a", "b"])]);
        assert_eq!(sent.changes(vec![message("t1", true, &["a", "b"])]), []);
        let grown = message("t1", true, &["a", "bc"]);
        let part = grown.parts.last().cloned();
        let update = Event::Part(PartUpdate { message_id: "t1".to_owned(), part });
        assert_eq!(sent.changes(vec![grown]), [update]);
        // A new part, an earlier one that changed and the end send it whole.
        for whole in [
            message("t1", true, &["a", "bc", "d"]),
            message("t1", true, &["A", "bc", "d"]),
            message("t1", false, &["A", "bc", "de"]),
        ] {
            assert_eq!(sent.changes(vec![whole.clone()]), [Event::Message(whole)]);
        }
    }

    #[test]
    fn a_rewind_removes_what_the_page_no_longer_has() {
        let all = ["t1", "t2", "t3", "t3.1", "note-1", "t4"].map(|id| message(id, false, &["a"]));
        let gone = |sent: &mut Sent, page: &[Message]| -> Vec<String> {
            let ids = sent.removed(page).into_iter().map(|event| match event {
                Event::RemovedMessageId(id) => id,
                other => panic!("{other:?}"),
            });
            ids.collect()
        };
        let mut sent = Sent(all.to_vec());
        // Older turns are only not on the page.
        assert_eq!(gone(&mut sent, &all[1..3]), ["t3.1", "t4"]);
        assert_eq!(gone(&mut sent, &[]), ["t1", "t2", "t3"]);
        assert_eq!(sent.0.len(), 1);
    }
}
