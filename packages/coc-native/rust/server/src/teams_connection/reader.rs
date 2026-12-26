//! What a poll of the channel reads and which messages in it are new. The
//! TypeScript twins are the Graph paths of coc-native's
//! `src/teams/channel-transport.ts` (`poll`) and `src/teams/bot.ts`
//! (`handleMcpPoll`).
//!
//! Without replies a poll is the newest posts. With them it is also one page
//! of older posts, so an old thread can be found, and every reply of the
//! threads known so far.

use std::collections::{HashSet, VecDeque};

use coc_connector::notification_scheduler::Hints;
use coc_native_core::connector::commands::{parse_command, Platform};

use super::graph::{Failure, Graph, Message, Page};
use super::history::now_ms;

const ROOTS_PAGE: u32 = 50;
const OLDER_ROOTS_PAGE: u32 = 5;
const REPLIES_PAGE: u32 = 50;
const MAX_PAGES: usize = 100;
const MAX_REPLIES: usize = 5_000;
const MAX_MESSAGES: usize = 10_000;
const MAX_SEEN: usize = 1_000;

/// What the reader says when a poll asks: the settings, and the threads it has.
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Threads {
    pub read_replies: bool,
    /// Whether the connection's attempts are recorded.
    pub observe: bool,
    pub roots: Vec<String>,
}

/// Where a poll learns what to read.
pub trait Source {
    /// Hands over the posts found; answers what to read now.
    async fn threads(&self, found: &[Message]) -> Result<Threads, Failure>;
}

/// Whether a new message is handed over, and why not.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Verdict {
    New { replay: bool, selection: bool },
    Own,
    Unchanged,
    Initial,
    Empty,
    Bot,
}

impl Verdict {
    /// The reason in the attempt history; none for a message handed on or a
    /// known one.
    pub fn skipped(self) -> Option<&'static str> {
        match self {
            Self::New { .. } | Self::Unchanged => None,
            Self::Own => Some("own"),
            Self::Initial => Some("initial"),
            Self::Empty => Some("empty"),
            Self::Bot => Some("bot"),
        }
    }
}

/// Whose a reply is, as far as the records say.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Known {
    /// CoC sent it.
    Own,
    /// It was handled before.
    Seen,
}

pub struct Reader {
    team: String,
    channel: String,
    /// The newest post of the last poll that went through.
    watermark: Option<String>,
    head: Option<String>,
    /// A poll of the whole channel is due: the last one failed.
    whole: bool,
    /// Where the older posts go on; `Some(None)` starts over.
    older: Option<Option<String>>,
    /// Older posts whose threads are read since.
    discovered: Vec<String>,
    /// Threads in `discovered` whose replies were never read.
    unread: HashSet<String>,
    /// Posts the source was told about.
    told: HashSet<String>,
    seen: VecDeque<String>,
    /// Only what is written after this is new.
    since: i64,
    replies_since: Option<i64>,
    /// The first poll takes everything there as known.
    initial: bool,
}

fn unique<'a>(ids: impl Iterator<Item = &'a String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.filter(|id| !id.is_empty() && seen.insert(*id)).cloned().collect()
}

impl Reader {
    pub fn new(team: &str, channel: &str) -> Self {
        Self {
            team: team.to_owned(),
            channel: channel.to_owned(),
            watermark: None,
            head: None,
            whole: false,
            older: None,
            discovered: Vec::new(),
            unread: HashSet::new(),
            told: HashSet::new(),
            seen: VecDeque::new(),
            since: now_ms(),
            replies_since: None,
            initial: true,
        }
    }

    /// Replies count from when they were turned on.
    pub fn set_replies(&mut self, on: bool) {
        self.replies_since = on.then(|| self.replies_since.unwrap_or_else(now_ms));
    }

    async fn roots(&self, graph: &Graph, next: Option<String>, top: u32) -> Result<Page, Failure> {
        graph.page((&self.team, &self.channel), None, next, top).await
    }

    /// Tells the source about posts it has not heard of.
    async fn tell(
        &mut self,
        source: &impl Source,
        posts: &[Message],
        threads: &mut Threads,
    ) -> Result<(), Failure> {
        let new = posts.iter().filter(|post| !self.told.contains(&post.message_id));
        let new: Vec<Message> = new.cloned().collect();
        if !new.is_empty() {
            *threads = source.threads(&new).await?;
            self.told.extend(new.into_iter().map(|post| post.message_id));
        }
        Ok(())
    }

    /// The messages to look at, oldest first.
    pub async fn read(
        &mut self,
        graph: &Graph,
        source: &impl Source,
        threads: &mut Threads,
        hints: &Hints,
    ) -> Result<Vec<Message>, Failure> {
        // A change in a known thread needs only its replies.
        let known = |root: &String| threads.roots.contains(root) || self.discovered.contains(root);
        let targeted = threads.read_replies
            && !hints.reconcile
            && !hints.roots.is_empty()
            && !self.whole
            && hints.roots.iter().all(known);
        self.whole |= !targeted;
        let mut posts = Vec::new();
        let mut next = None;
        if !targeted {
            let page = self.roots(graph, None, ROOTS_PAGE).await?;
            (posts, next) = (page.messages, page.next_link);
            self.head = posts.last().map(|post| post.message_id.clone());
            self.catch_up(graph, &mut posts, next.clone()).await?;
        }
        if !threads.read_replies {
            self.older = None;
            self.discovered.clear();
            self.unread.clear();
            self.told.clear();
            return Ok(posts);
        }
        self.tell(source, &posts, threads).await?;
        let mut messages = posts.clone();
        let mut following = next.clone();
        if !targeted {
            if let Some(cursor) = self.older.clone().unwrap_or(next) {
                let page = self.roots(graph, Some(cursor.clone()), OLDER_ROOTS_PAGE).await?;
                if page.next_link.as_ref() == Some(&cursor) {
                    return Err("Teams root pagination limit".into());
                }
                following = page.next_link;
                let mut older = page.messages;
                older.iter_mut().for_each(|post| post.initialization_replay = true);
                self.tell(source, &older, threads).await?;
                for post in &older {
                    let id = &post.message_id;
                    if !self.discovered.contains(id) && !threads.roots.contains(id) {
                        self.discovered.push(id.clone());
                        self.unread.insert(id.clone());
                    }
                }
                messages.extend(older);
            }
        }
        let post_ids: Vec<String> = posts.into_iter().map(|post| post.message_id).collect();
        let all = unique(threads.roots.iter().chain(&self.discovered).chain(&post_ids));
        let read = if targeted {
            unique(hints.roots.iter())
        } else {
            unique(hints.roots.iter().filter(|root| all.contains(root)).chain(&all))
        };
        for root in read {
            let mut replies = self.replies(graph, &root).await?;
            if messages.len() + replies.len() > MAX_MESSAGES {
                return Err("Teams notification read limit".into());
            }
            if self.unread.remove(&root) {
                replies.iter_mut().for_each(|reply| reply.initialization_replay = true);
            }
            messages.extend(replies);
        }
        if !targeted {
            self.older = Some(following);
        }
        messages.sort_by_key(|message| message.at().unwrap_or(0));
        Ok(messages)
    }

    /// Reads on until the newest post of the last poll, so none is missed.
    async fn catch_up(
        &self,
        graph: &Graph,
        posts: &mut Vec<Message>,
        mut next: Option<String>,
    ) -> Result<(), Failure> {
        let Some(watermark) = &self.watermark else { return Ok(()) };
        let mut visited = HashSet::new();
        while !posts.iter().any(|post| post.message_id == *watermark) {
            let Some(cursor) = next else { break };
            if visited.len() >= MAX_PAGES || !visited.insert(cursor.clone()) {
                return Err("Teams root pagination limit".into());
            }
            let page = self.roots(graph, Some(cursor), ROOTS_PAGE).await?;
            posts.extend(page.messages);
            if posts.len() > MAX_MESSAGES {
                return Err("Teams notification read limit".into());
            }
            next = page.next_link;
        }
        posts.sort_by_key(|post| post.at().unwrap_or(0));
        Ok(())
    }

    async fn replies(&self, graph: &Graph, root: &str) -> Result<Vec<Message>, Failure> {
        let limit = || Failure::from("Teams reply pagination limit");
        let channel = (&*self.team, &*self.channel);
        let mut replies = Vec::new();
        let mut visited = HashSet::new();
        let mut next = None;
        loop {
            let page = graph.page(channel, Some(root), next, REPLIES_PAGE).await?;
            replies.extend(page.messages.into_iter().filter(|reply| reply.message_id != root));
            if replies.len() > MAX_REPLIES {
                return Err(limit());
            }
            let Some(cursor) = page.next_link else { return Ok(replies) };
            if visited.len() >= MAX_PAGES || !visited.insert(cursor.clone()) {
                return Err(limit());
            }
            next = Some(cursor);
        }
    }

    pub fn is_seen(&self, message: &Message) -> bool {
        self.seen.contains(&message.message_id)
    }

    /// What to do with an unseen message. `None`: it was there before the
    /// first poll. `own` is a message this connection sent.
    pub fn judge(
        &self,
        message: &Message,
        threads: &Threads,
        own: bool,
        known: Option<Known>,
    ) -> Option<Verdict> {
        let reply_to = message.reply_to_message_id.as_ref();
        let since = reply_to.and(self.replies_since).unwrap_or(self.since);
        let at = message.at();
        let old = at.is_none_or(|at| at <= since);
        let tracked = reply_to
            .is_some_and(|root| threads.roots.contains(root) || self.discovered.contains(root));
        let selection = tracked && old && at.is_some() && is_selection(&message.text);
        if self.initial && !tracked && old {
            return None;
        }
        Some(if own || known == Some(Known::Own) {
            Verdict::Own
        } else if tracked && known == Some(Known::Seen) {
            Verdict::Unchanged
        } else if old && !selection {
            Verdict::Initial
        } else if message.text.is_empty() && message.images.is_empty() {
            Verdict::Empty
        } else if is_bot_formatted(&message.text) {
            Verdict::Bot
        } else {
            Verdict::New { replay: (self.initial && tracked) || selection, selection }
        })
    }

    pub fn saw(&mut self, message: &Message) {
        self.seen.push_back(message.message_id.clone());
        if self.seen.len() > MAX_SEEN {
            self.seen.pop_front();
        }
    }

    /// Every message was looked at; answers whether that was the first time.
    pub fn looked(&mut self) -> bool {
        std::mem::replace(&mut self.initial, false)
    }

    /// The poll went through: the next one goes on from here.
    pub fn commit(&mut self) {
        if let Some(head) = self.head.take() {
            self.watermark = Some(head);
        }
        self.whole = false;
    }
}

/// A repo or topic choice, which is taken over from an old thread.
fn is_selection(text: &str) -> bool {
    let command = parse_command(text, None::<Platform>, false);
    let number = || !command.args.is_empty() && command.args.bytes().all(|b| b.is_ascii_digit());
    match &*command.kind {
        "select-repo" | "create-topic" => true,
        "select-topic" => !number(),
        _ => false,
    }
}

/// Text in the form CoC sends agents' answers in.
fn is_bot_formatted(text: &str) -> bool {
    let lines: Vec<&str> = text.split('\n').map(str::trim).collect();
    let field = |name: &str, last: usize| {
        lines.iter().take(last).skip(1).any(|line| {
            let rest = line.get(..name.len()).filter(|start| start.eq_ignore_ascii_case(name));
            rest.map(|_| &line[name.len()..]).is_some_and(|rest| match name {
                "Message:" => rest.is_empty(),
                _ => rest.starts_with(char::is_whitespace),
            })
        })
    };
    lines.len() >= 4 && field("Agent:", 5) && field("Repo:", 5) && field("Message:", 6)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, reply_to: Option<&str>, text: &str, at: i64) -> Message {
        let at = chrono::DateTime::from_timestamp_millis(at).unwrap();
        Message {
            channel_id: "c".into(),
            message_id: id.into(),
            reply_to_message_id: reply_to.map(str::to_owned),
            text: text.into(),
            images: Vec::new(),
            sender_name: None,
            sender_aad_id: None,
            bot_authored: false,
            created_date_time: Some(at.to_rfc3339()),
            initialization_replay: false,
            historical_selection_replay: false,
        }
    }

    #[test]
    fn only_new_messages_of_people_are_handed_on() {
        let mut reader = Reader::new("t", "c");
        reader.set_replies(true);
        let (old, new) = (reader.since - 60_000, reader.since + 60_000);
        let threads = Threads { read_replies: true, observe: false, roots: vec!["root".into()] };
        let judge = |reader: &Reader, message: &Message, own, known| {
            reader.judge(message, &threads, own, known)
        };
        let new_one = Some(Verdict::New { replay: false, selection: false });
        // The first poll: what was there is known, but for the thread's own.
        assert_eq!(judge(&reader, &message("1", None, "hi", old), false, None), None);
        assert_eq!(judge(&reader, &message("2", None, "hi", new), false, None), new_one);
        let choice = message("3", Some("root"), "select repo coc", old);
        let selection = Some(Verdict::New { replay: true, selection: true });
        assert_eq!(judge(&reader, &choice, false, None), selection);
        assert!(reader.looked() && !reader.looked());
        assert_eq!(judge(&reader, &choice, false, Some(Known::Seen)), Some(Verdict::Unchanged));
        let by_number = message("4", Some("root"), "select topic 2", old);
        assert_eq!(judge(&reader, &by_number, false, None), Some(Verdict::Initial));
        let answer = message("5", Some("root"), "done", new);
        assert_eq!(judge(&reader, &answer, false, None), new_one);
        assert_eq!(judge(&reader, &answer, true, None), Some(Verdict::Own));
        assert_eq!(judge(&reader, &answer, false, Some(Known::Own)), Some(Verdict::Own));
        let empty = message("6", None, "", new);
        assert_eq!(judge(&reader, &empty, false, None), Some(Verdict::Empty));
        let bot = message("7", None, "Topic\nAgent: x\nRepo: y\nMessage:\nhello", new);
        assert_eq!(judge(&reader, &bot, false, None), Some(Verdict::Bot));
    }
}
