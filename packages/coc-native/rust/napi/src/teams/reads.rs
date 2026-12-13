use super::Lifetime;
use napi_derive::napi;
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use teams::{
    Author, Backend, Chat, ChatId, ChatKind, Conversation, Cursor, ErrorCode, MessageDetail,
    MessageId, OperationContext, Page, Session,
};

#[derive(Clone, PartialEq, Eq)]
pub(super) enum Collection {
    Chats,
    History(ChatId),
    ThreadHistory(ChatId, MessageId),
}

/// Native-owned continuation: no URL, token or cross-session reconstruction.
#[napi]
pub struct NativeTeamsIc3Cursor {
    owner: Weak<Lifetime>,
    collection: Collection,
    cursor: Cursor,
}

#[napi(object)]
pub struct TeamsIc3Chat {
    pub chat_id: String,
    pub kind: String,
    /// Chat topic. Untrusted provider text; one-on-one chats usually have none.
    pub title: Option<String>,
    /// RFC 3339 time of the newest message or the chat's last update.
    pub last_activity: Option<String>,
    /// The account's read position: messages up to this id are read.
    pub read_up_to: Option<String>,
    /// True when the newest message is from someone else and after `readUpTo`.
    pub unread: Option<bool>,
    /// Newest user message, when IC3 includes it.
    pub last_message: Option<TeamsIc3Message>,
}

#[napi(object)]
pub struct TeamsIc3Message {
    pub chat_id: String,
    pub chat_kind: Option<String>,
    pub root_message_id: Option<String>,
    pub message_id: String,
    pub created_at: String,
    pub modified_at: String,
    pub deleted: bool,
    pub author_kind: String,
    pub author_id: Option<String>,
    pub text: String,
    pub text_truncated: bool,
    pub untrusted_html: Option<String>,
    pub html_truncated: bool,
    pub mentioned_user_ids: Option<Vec<String>>,
}

#[napi(object, object_from_js = false)]
pub struct TeamsIc3ChatPage {
    pub items: Vec<TeamsIc3Chat>,
    pub next: Option<NativeTeamsIc3Cursor>,
    pub raw_count: u32,
}

#[napi(object, object_from_js = false)]
pub struct TeamsIc3HistoryPage {
    pub items: Vec<TeamsIc3Message>,
    pub next: Option<NativeTeamsIc3Cursor>,
    pub raw_count: u32,
}

pub(super) struct RequestState {
    pub(super) owner: Arc<Lifetime>,
    pub(super) session: Session,
    pub(super) ctx: OperationContext,
}

impl RequestState {
    pub(super) fn new(owner: Arc<Lifetime>, timeout: Duration) -> teams::Result<Arc<Self>> {
        let ctx = OperationContext::with_timeout(timeout);
        owner.check(&ctx)?;
        let session = owner
            .session
            .lock()
            .map_err(|_| teams::Error::new(ErrorCode::Closed))?
            .clone()
            .ok_or_else(|| teams::Error::new(ErrorCode::InvalidTarget))?;
        let state = Arc::new(Self { owner, session, ctx });
        state.check()?;
        Ok(state)
    }

    pub(super) fn check(&self) -> teams::Result<()> {
        self.owner.check(&self.ctx)?;
        if self.ctx.cancellation.is_cancelled() {
            return Err(teams::Error::new(ErrorCode::Cancelled));
        }
        Ok(())
    }

    pub(super) fn cursor(
        &self,
        collection: &Collection,
        cursor: Option<&NativeTeamsIc3Cursor>,
    ) -> teams::Result<Option<Cursor>> {
        self.check()?;
        if let Some(cursor) = cursor {
            if !cursor.owner.ptr_eq(&Arc::downgrade(&self.owner))
                || &cursor.collection != collection
            {
                return Err(teams::Error::new(ErrorCode::UnsafeCursor));
            }
        }
        Ok(cursor.map(|value| value.cursor.clone()))
    }

    pub(super) fn continuation(
        &self,
        collection: Collection,
        cursor: Option<Cursor>,
    ) -> Option<NativeTeamsIc3Cursor> {
        cursor.map(|cursor| NativeTeamsIc3Cursor {
            owner: Arc::downgrade(&self.owner),
            collection,
            cursor,
        })
    }

    pub(super) async fn chats(&self, cursor: Option<&Cursor>) -> teams::Result<Page<Chat>> {
        self.check()?;
        self.session.chats(Backend::Ic3, cursor, &self.ctx).await
    }

    pub(super) async fn history(
        &self,
        chat: &ChatId,
        root: Option<&MessageId>,
        cursor: Option<&Cursor>,
    ) -> teams::Result<Page<MessageDetail>> {
        self.check()?;
        let reference =
            self.session.conversation(Backend::Ic3, Conversation::Chat(chat.clone()))?;
        match root {
            Some(root) => {
                self.session.ic3_thread_history(&reference, root, cursor, &self.ctx).await
            }
            None => self.session.history(&reference, cursor, &self.ctx).await,
        }
    }

    pub(super) fn publish_chats(&self, page: Page<Chat>) -> teams::Result<TeamsIc3ChatPage> {
        self.check()?;
        let items = page
            .items
            .into_iter()
            .map(|chat| {
                let Conversation::Chat(id) = chat.reference.conversation() else {
                    return Err(teams::Error::new(ErrorCode::Protocol));
                };
                Ok(TeamsIc3Chat {
                    chat_id: id.as_str().to_owned(),
                    kind: chat_kind(chat.kind),
                    title: chat.title,
                    last_activity: chat.last_activity.map(|time| time.to_rfc3339()),
                    read_up_to: chat.read_up_to.map(|id| id.as_str().to_owned()),
                    unread: chat.unread,
                    last_message: chat.last_message.map(|message| publish_message(id, message)),
                })
            })
            .collect::<teams::Result<Vec<_>>>()?;
        self.check()?;
        Ok(TeamsIc3ChatPage {
            items,
            next: self.continuation(Collection::Chats, page.next),
            raw_count: page.raw_count as u32,
        })
    }

    pub(super) fn publish_history(
        &self,
        chat: ChatId,
        page: Page<MessageDetail>,
    ) -> teams::Result<TeamsIc3HistoryPage> {
        self.check()?;
        let items = page.items.into_iter().map(|message| publish_message(&chat, message)).collect();
        self.check()?;
        Ok(TeamsIc3HistoryPage {
            items,
            next: self.continuation(Collection::History(chat), page.next),
            raw_count: page.raw_count as u32,
        })
    }
}

fn publish_message(chat: &ChatId, message: MessageDetail) -> TeamsIc3Message {
    let metadata = message.metadata;
    let (kind, id) = match metadata.author {
        Some(Author::User(id)) => ("user", Some(id.as_str().to_owned())),
        Some(Author::Application(id)) => ("application", Some(id)),
        None => ("unknown", None),
    };
    TeamsIc3Message {
        chat_id: chat.as_str().to_owned(),
        chat_kind: message.chat_kind.map(chat_kind),
        root_message_id: message.root_message_id.map(|id| id.as_str().to_owned()),
        message_id: metadata.reference.id().as_str().to_owned(),
        created_at: metadata.created_at.to_rfc3339(),
        modified_at: metadata.modified_at.to_rfc3339(),
        deleted: metadata.deleted,
        author_kind: kind.into(),
        author_id: id,
        text: message.text,
        text_truncated: message.text_truncated,
        untrusted_html: message.untrusted_html,
        html_truncated: message.html_truncated,
        mentioned_user_ids: message
            .mentioned_users
            .map(|users| users.into_iter().map(String::from).collect()),
    }
}

fn chat_kind(kind: ChatKind) -> String {
    match kind {
        ChatKind::OneOnOne => "oneOnOne",
        ChatKind::Group => "group",
        ChatKind::Meeting => "meeting",
    }
    .into()
}

#[cfg(test)]
mod tests;
