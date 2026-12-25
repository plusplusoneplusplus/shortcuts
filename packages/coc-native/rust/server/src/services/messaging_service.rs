//! `coc.v1.MessagingService`: the Teams chats and channels of the Messages
//! view, over [`TeamsChats`]. The Node implementation is coc's
//! `server/rpc/messaging-service.ts`. Requests about another network go to its
//! account (`messaging_accounts.rs`) when this front owns those, and otherwise
//! stay in Node, as does the channel link. The connections are in
//! `messaging_connections.rs`.
//!
//! The same methods are on the internal channel (`teams_chats/call`) for the
//! requests that Node gets itself: from phones, in `BatchReads`, or too large
//! for this front.

use std::future::Future;

use chrono::{DateTime, Utc};
use coc_api::v1::watch_messages_response::Event;
use coc_api::v1::{
    ChatAttachment, ChatMention, ChatMessage, Conversation, ConversationChanged, ConversationKind,
    ConversationRead, DeleteChatMessageRequest, DeleteChatMessageResponse, EditChatMessageRequest,
    EditChatMessageResponse, GetChatImageRequest, GetChatImageResponse, GetMessagingStatusRequest,
    GetMessagingStatusResponse, GroupAlerts, ListChatMessagesRequest, ListChatMessagesResponse,
    ListChannelPostsRequest, ListConversationsRequest, ListConversationsResponse,
    ListPostRepliesRequest, ListTeamsRequest, MessageDeleted, MessageSearchHit,
    MessagingAccount, MessagingNotification, MessagingProvider, NotifyPolicy, Reconcile,
    SearchMessagesRequest, SearchMessagesResponse, SendChannelMessageRequest, SendChatMessageRequest, SendChatMessageResponse,
    SendTypingRequest, SendTypingResponse, SetReactionRequest, SetReactionResponse, TextRange,
    Typing, UpdateConversationRequest, UpdateConversationResponse,
};
use coc_api::{Message, Name};
use coc_base::store_owner::StoreId;
use coc_native_core::messaging::teams_chats::{
    chat_id_from_store, store_conversation_id, ChatSettings, GroupAlerts as Alerts,
};
use coc_native_core::schedules::js_trim;
use messaging_core as core;
use messaging_core::notify::Reason;
use messaging_store::{MessageRange, MessageStore, Position, SearchQuery};
use prost_types::Timestamp;
use serde_json::{json, Value};
use teams::content::{AttachmentKind, AttachmentRef};
use teams::ic3::{ImageUpload, MessageTarget, Quote, ReactionKey, RichParts};
use teams::live::LiveEvent;
use teams::{
    Author, Chat, ChatId, ChatKind, Mention, MessageBody, MessageDetail, MessageId, UserId,
};

use super::messaging_accounts;
use super::messaging_channels::{list_posts, list_replies, list_teams, send_to_channel};
use super::{Answer, Code, ConnectError, Registry, ServiceContext};
use crate::account_chats::networks::Network;
use crate::account_chats::AccountChats;
use crate::internal::{self, ChannelError, ErrorCode};
use crate::json;
use crate::teams_chats::client::{Failure, Writer, LONG_TIMEOUT, REQUEST_TIMEOUT};
use crate::teams_chats::TeamsChats;

pub const SERVICE: &str = "MessagingService";

/// The start refuses this service unless this process owns the Teams chats.
pub const STORES: &[StoreId] = &[StoreId::TeamsChats];

/// Messages per page read from the local store.
const STORE_PAGE: usize = 50;
/// Chats read from the local store in one list.
const STORE_CHATS: usize = 1000;
/// Page tokens for store pages start with this; Teams page tokens are UUIDs.
const STORE_TOKEN: &str = "store:";
const SELF_CHAT: &str = "48:notes";
/// Inline images a send may carry, and the largest one.
pub const MAX_IMAGES: usize = 10;
pub const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;
const MAX_DOWNLOAD: usize = 16 * 1024 * 1024;

pub type Answered<T> = Result<T, ConnectError>;

/// `$each!(Method, handler)` for every method here.
macro_rules! methods {
    ($each:ident) => {
        $each!("GetMessagingStatus", get_status);
        $each!("ListConversations", list_conversations);
        $each!("ListChatMessages", list_messages);
        $each!("SendChatMessage", send);
        $each!("GetChatImage", get_image);
        $each!("EditChatMessage", edit);
        $each!("DeleteChatMessage", delete);
        $each!("SetReaction", react);
        $each!("SendTyping", typing);
        $each!("SearchMessages", search);
        $each!("UpdateConversation", update);
        $each!("ListTeams", list_teams);
        $each!("ListChannelPosts", list_posts);
        $each!("ListPostReplies", list_replies);
        $each!("SendChannelMessage", send_to_channel);
    };
}

pub(super) use methods;

/// The network whose account answers a request; Teams without one. coc's
/// `messaging-accounts.ts` has the same rule for Node's. Ids of other networks
/// start with their name and a slash; Teams has a slash only in a channel's. A
/// network without chats here is refused, or Teams would answer with its own.
fn network(request: &impl About) -> Answered<Option<Network>> {
    let refused = |why| Err(ConnectError::new(Code::InvalidArgument, why));
    let (provider, id) = (request.provider(), request.conversation_id());
    let teams = [MessagingProvider::Unspecified as i32, MessagingProvider::Teams as i32];
    let network = Network::of_provider(provider);
    if network.is_none() && !teams.contains(&provider) {
        return refused("this messaging provider has no chats in CoC");
    }
    let of_id = Network::of_id(id);
    if of_id.is_none() && id.contains('/') && !id.starts_with("channel/") {
        return refused("the id is of no messaging network that CoC knows");
    }
    Ok(network.or(of_id))
}

/// What a request is about.
trait About {
    /// The number as sent: one this version doesn't know is not Teams.
    fn provider(&self) -> i32 {
        MessagingProvider::Unspecified as i32
    }
    /// A team's id for a request about a channel.
    fn conversation_id(&self) -> &str {
        ""
    }
}

macro_rules! about_a_conversation {
    ($($request:ident)*) => {
        $(impl About for $request {
            fn conversation_id(&self) -> &str {
                &self.conversation_id
            }
        })*
    };
}
about_a_conversation! {
    ListChatMessagesRequest SendChatMessageRequest GetChatImageRequest EditChatMessageRequest
    DeleteChatMessageRequest SetReactionRequest SendTypingRequest
}

macro_rules! about_a_team {
    ($($request:ident)*) => {
        $(impl About for $request {
            fn conversation_id(&self) -> &str {
                &self.team_id
            }
        })*
    };
}
about_a_team! { ListChannelPostsRequest ListPostRepliesRequest SendChannelMessageRequest }

macro_rules! about_a_provider {
    ($($request:ident)*) => {
        $(impl About for $request {
            fn provider(&self) -> i32 {
                self.provider
            }
        })*
    };
}
about_a_provider! {
    ListTeamsRequest GetMessagingStatusRequest ListConversationsRequest
}

impl About for SearchMessagesRequest {
    fn provider(&self) -> i32 {
        self.provider
    }
    fn conversation_id(&self) -> &str {
        &self.conversation_id
    }
}

impl About for UpdateConversationRequest {
    fn conversation_id(&self) -> &str {
        &self.conversation_id
    }
}

/// Runs a call as its own task: a client that goes away must not stop a send
/// halfway.
pub async fn detached<T: Send + 'static>(
    call: impl Future<Output = Answered<T>> + Send + 'static,
) -> Answered<T> {
    let failed = |_| Err(ConnectError::new(Code::Internal, "The request failed"));
    tokio::spawn(call).await.unwrap_or_else(failed)
}

/// Answer the methods on the public port.
pub fn register(registry: &mut Registry, context: &ServiceContext) {
    super::messaging_connections::register(registry, context);
    // lib.rs's `WRITERS` refuses to start this service without its store.
    let Some(chats) = &context.stores.teams_chats else { return };
    let accounts = &context.stores.account_chats;
    macro_rules! serve {
        ($method:literal, $handler:ident) => {
            let (chats, accounts) = (chats.clone(), accounts.clone());
            let path = concat!("coc.v1.MessagingService/", $method);
            registry.register_unary(path, move |request| {
                let (chats, accounts) = (chats.clone(), accounts.clone());
                async move {
                    let answer = match (network(&request)?, accounts) {
                        (None, _) => detached($handler(chats, request)).await,
                        (Some(network), Some(accounts)) => {
                            let account = accounts.account(network);
                            detached(messaging_accounts::$handler(account, request)).await
                        }
                        (Some(_), None) => return Err(Answer::Decline),
                    };
                    answer.map_err(Answer::Error)
                }
            });
        };
    }
    methods!(serve);
    let (chats, accounts) = (chats.clone(), accounts.clone());
    registry.register_unary("coc.v1.MessagingService/UpdateConversation", move |request| {
        let (chats, accounts) = (chats.clone(), accounts.clone());
        async move {
            // Node hands a policy to the accounts while they are its own.
            let accounts = match accounts {
                None if network(&request)?.is_some() || notify_settings(&request).is_some() => {
                    return Err(Answer::Decline);
                }
                accounts => accounts,
            };
            detached(update_anywhere(chats, accounts, request)).await.map_err(Answer::Error)
        }
    });
}

/// The policy an update sets.
fn notify_settings(request: &UpdateConversationRequest) -> Option<NotifyPolicy> {
    let paths = &request.update_mask.as_ref()?.paths;
    request.notify_policy.filter(|_| paths.iter().any(|path| path == "notify_policy"))
}

/// An update of a chat of Teams or an account. The notification policy is one
/// setting for the whole server, so every account keeps it.
async fn update_anywhere(
    chats: TeamsChats,
    accounts: Option<AccountChats>,
    request: UpdateConversationRequest,
) -> Answered<UpdateConversationResponse> {
    let policy = notify_settings(&request);
    let mut answer = match (network(&request)?, &accounts) {
        (Some(network), Some(accounts)) => {
            messaging_accounts::update(accounts.account(network), request).await?
        }
        _ => update(chats, request).await?,
    };
    if let Some(policy) = policy {
        if let Some(accounts) = accounts {
            accounts.set_notify(alerts(&policy), policy.do_not_disturb)?;
        }
        answer.notify_policy.get_or_insert(policy);
    }
    Ok(answer)
}

/// Answer Node's `call`: `{ method, request }`, the request as Connect JSON
/// text. The result is the response's JSON text, or `{ code, message }`.
pub fn register_calls(registry: &mut internal::Registry, chats: &TeamsChats) {
    let chats = chats.clone();
    registry.register(StoreId::TeamsChats.as_str(), "call", move |body| {
        let chats = chats.clone();
        async move {
            let method = body["method"].as_str().unwrap_or_default();
            let request = body["request"].as_str().unwrap_or_default();
            macro_rules! dispatch {
                ($method:literal, $handler:ident) => {
                    if method == $method {
                        return call(request, |request| $handler(chats, request)).await;
                    }
                };
            }
            methods!(dispatch);
            Err(ChannelError::new(ErrorCode::NotFound, format!("no method `{method}`")))
        }
    });
}

pub async fn call<Req, Res, F>(
    request: &str,
    handler: impl FnOnce(Req) -> F,
) -> Result<Value, ChannelError>
where
    Req: Message + Name + Default,
    Res: Message + Name + Send + 'static,
    F: Future<Output = Answered<Res>> + Send + 'static,
{
    let request = json::decode(request.as_bytes())
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error))?;
    Ok(match detached(handler(request)).await {
        Ok(response) => Value::String(json::encode(&response)),
        Err(error) => json!({ "code": error.code.as_str(), "message": error.message }),
    })
}

pub fn invalid(message: impl Into<String>) -> ConnectError {
    ConnectError::new(Code::InvalidArgument, message)
}

pub fn required<'a>(value: &'a str, name: &str) -> Answered<&'a str> {
    if value.is_empty() {
        return Err(invalid(format!("{name} is required")));
    }
    Ok(value)
}

/// Never a provider's words. A write with an unknown outcome says so.
impl From<Failure> for ConnectError {
    fn from(failure: Failure) -> Self {
        let note =
            if failure.maybe_delivered { " (it may have been delivered; not retried)" } else { "" };
        ConnectError::new(failure.code, format!("{}{note}", failure.message))
    }
}

fn millis(ms: i64) -> Timestamp {
    Timestamp { seconds: ms.div_euclid(1000), nanos: (ms.rem_euclid(1000) * 1_000_000) as i32 }
}

pub fn time(at: DateTime<Utc>) -> Timestamp {
    millis(at.timestamp_millis())
}

fn teams_kind(chat: &str, kind: ChatKind) -> i32 {
    match kind {
        _ if chat == SELF_CHAT => ConversationKind::Self_,
        ChatKind::OneOnOne => ConversationKind::Direct,
        ChatKind::Group => ConversationKind::Group,
        ChatKind::Meeting => ConversationKind::Meeting,
    }
    .into()
}

fn stored_kind(chat: &str, kind: core::ConversationKind) -> i32 {
    match kind {
        _ if chat == SELF_CHAT => ConversationKind::Self_,
        core::ConversationKind::SelfNotes => ConversationKind::Self_,
        core::ConversationKind::Direct => ConversationKind::Direct,
        core::ConversationKind::Group => ConversationKind::Group,
        core::ConversationKind::Meeting => ConversationKind::Meeting,
        _ => ConversationKind::Unspecified,
    }
    .into()
}

fn teams_message(chat: &str, m: MessageDetail, is_own: impl Fn(&str) -> bool) -> ChatMessage {
    let metadata = m.metadata;
    let sender_id = match metadata.author {
        Some(Author::User(id)) => id.as_str().to_owned(),
        Some(Author::Application(id)) => id,
        None => String::new(),
    };
    let id = |id: Option<MessageId>| id.map(|id| id.as_str().to_owned()).unwrap_or_default();
    ChatMessage {
        id: metadata.reference.id().as_str().to_owned(),
        conversation_id: chat.to_owned(),
        thread_root_id: id(m.root_message_id),
        from_me: is_own(&sender_id),
        sender_id,
        sender_name: m.sender_name.unwrap_or_default(),
        sent_at: Some(time(metadata.created_at)),
        edited_at: (metadata.modified_at != metadata.created_at)
            .then(|| time(metadata.modified_at)),
        deleted: metadata.deleted,
        text: m.text,
        html: m.untrusted_html.unwrap_or_default(),
        truncated: m.text_truncated || m.html_truncated,
        mention_user_ids: m
            .mentioned_users
            .unwrap_or_default()
            .into_iter()
            .map(String::from)
            .collect(),
        reply_to_id: id(m.quoted_message_id),
        attachments: m
            .attachments
            .into_iter()
            .map(|a| ChatAttachment {
                id: a.download_id().unwrap_or_default(),
                kind: match a.kind {
                    AttachmentKind::Image => "image",
                    AttachmentKind::File => "file",
                }
                .into(),
                name: a.name.unwrap_or_default(),
                link: a.url.map(String::from).unwrap_or_default(),
            })
            .collect(),
    }
}

fn stored_message(chat: &str, m: core::Message, is_own: impl Fn(&str) -> bool) -> ChatMessage {
    let sender_id = match m.author {
        Some(core::Author::User(id)) => id.as_str().to_owned(),
        Some(core::Author::App(name)) => name,
        None => String::new(),
    };
    let sent_at = m.sent_at.map(|at| at.timestamp_millis()).unwrap_or_default();
    let edited_at = m.edited_at.map(|at| at.timestamp_millis());
    ChatMessage {
        id: m.id.as_str().to_owned(),
        conversation_id: chat.to_owned(),
        from_me: m.from_self || is_own(&sender_id),
        sender_id,
        sender_name: m.author_name.unwrap_or_default(),
        sent_at: Some(millis(sent_at)),
        edited_at: edited_at.filter(|at| *at != sent_at).map(millis),
        deleted: m.deleted,
        text: m.body.text,
        html: m.body.untrusted_html.unwrap_or_default(),
        reply_to_id: m.reply_to.map(|id| id.as_str().to_owned()).unwrap_or_default(),
        attachments: stored_attachments(m.attachments),
        ..Default::default()
    }
}

pub fn stored_attachments(attachments: Vec<core::Attachment>) -> Vec<ChatAttachment> {
    let attachment = |a: core::Attachment| ChatAttachment {
        id: a.id.unwrap_or_default(),
        kind: match a.kind {
            core::AttachmentKind::Image => "image",
            core::AttachmentKind::Video => "video",
            core::AttachmentKind::Audio => "audio",
            core::AttachmentKind::File => "file",
            core::AttachmentKind::Sticker => "sticker",
            core::AttachmentKind::Link => "link",
        }
        .into(),
        name: a.name.unwrap_or_default(),
        link: a.link.unwrap_or_default(),
    };
    attachments.into_iter().map(attachment).collect()
}

/// Why a message notifies, as the API names it.
pub fn reason_name(reason: Reason) -> &'static str {
    match reason {
        Reason::Direct => "direct",
        Reason::Mention => "mention",
        Reason::Reply => "reply",
        Reason::Group => "group",
    }
}

/// What a viewer gets for a live event; nothing for a read position, whose
/// `Clear` follows, and the watch's own end.
pub fn live_event(event: LiveEvent, is_own: impl Fn(&str) -> bool) -> Option<Event> {
    let deleted = |conversation_id, message_id| MessageDeleted { conversation_id, message_id };
    Some(match event {
        LiveEvent::MessageAdded { chat, message } => {
            Event::MessageAdded(teams_message(chat.as_str(), *message, is_own))
        }
        LiveEvent::MessageEdited { chat, message } => {
            Event::MessageEdited(teams_message(chat.as_str(), *message, is_own))
        }
        LiveEvent::MessageDeleted { chat, message } => {
            Event::MessageDeleted(deleted(chat.as_str().into(), message.as_str().into()))
        }
        LiveEvent::Typing { chat, user } => Event::Typing(Typing {
            conversation_id: chat.as_str().into(),
            user_id: user.as_str().into(),
        }),
        LiveEvent::Changed { chat, root } => Event::ConversationChanged(ConversationChanged {
            conversation_id: chat.as_str().into(),
            thread_root_id: root.map(|root| root.as_str().to_owned()).unwrap_or_default(),
        }),
        LiveEvent::Reconcile(reason) => {
            Event::Reconcile(Reconcile { reason: reason.name().to_owned() })
        }
        LiveEvent::Notify { chat, notification: n, .. } => Event::Notify(MessagingNotification {
            conversation_id: chat,
            message_id: n.message.as_str().to_owned(),
            title: n.title.unwrap_or_default(),
            sender_name: n.sender.unwrap_or_default(),
            preview: n.preview,
            reason: reason_name(n.reason).into(),
            unread: n.unread,
            sent_at: n.at.map(time),
        }),
        LiveEvent::Retract { chat, message, .. } => Event::Retract(deleted(chat, message)),
        LiveEvent::Clear { chat, .. } => Event::Cleared(ConversationRead { conversation_id: chat }),
        LiveEvent::Read { .. } | LiveEvent::Stopped { .. } => return None,
    })
}

pub fn notify_policy(groups: Alerts, do_not_disturb: bool) -> NotifyPolicy {
    NotifyPolicy {
        groups: match groups {
            Alerts::All => GroupAlerts::All,
            Alerts::Off => GroupAlerts::Off,
            Alerts::MentionsAndReplies => GroupAlerts::MentionsAndReplies,
        }
        .into(),
        do_not_disturb,
    }
}

fn alerts(policy: &NotifyPolicy) -> Alerts {
    match policy.groups() {
        GroupAlerts::All => Alerts::All,
        GroupAlerts::Off => Alerts::Off,
        _ => Alerts::MentionsAndReplies,
    }
}

async fn get_status(
    chats: TeamsChats,
    _: GetMessagingStatusRequest,
) -> Answered<GetMessagingStatusResponse> {
    chats.refresh_status().await;
    let status = chats.status();
    Ok(GetMessagingStatusResponse {
        state: status.state.into(),
        account: status.account.map(|account| MessagingAccount {
            provider: MessagingProvider::Teams.into(),
            user_id: account.user_id,
            display_name: account.display_name.unwrap_or_default(),
            ..Default::default()
        }),
        notify_policy: Some(notify_policy(status.settings.groups, status.settings.do_not_disturb)),
        error: status.error,
    })
}

/// The store failed: the caller reads from Teams instead.
fn unread(error: messaging_core::MessagingError) {
    eprintln!("[Teams chats] local store read failed ({:?})", error.code);
}

async fn list_conversations(
    chats: TeamsChats,
    req: ListConversationsRequest,
) -> Answered<ListConversationsResponse> {
    chats.request_sync(false);
    let muted = chats.muted();
    let is_own = |author: &str| chats.is_own(author);
    if req.page_token.is_empty() {
        if let Some((store, account)) = chats.stored() {
            let page = store.conversations(&account, STORE_CHATS, None).await.map_err(unread);
            let stored = page.map(|page| page.items).unwrap_or_default().into_iter();
            let conversations: Vec<Conversation> = stored
                .filter_map(|c| {
                    let id = chat_id_from_store(c.id.as_str())?;
                    Some(Conversation {
                        kind: stored_kind(&id, c.kind),
                        title: c.title.unwrap_or_default(),
                        last_activity_at: c.last_activity.map(time),
                        unread: c.unread.unwrap_or_default(),
                        last_message: c.last_message.map(|m| stored_message(&id, m, is_own)),
                        muted: muted.contains(&id),
                        id,
                    })
                })
                .collect();
            if !conversations.is_empty() {
                return Ok(ListConversationsResponse {
                    conversations,
                    next_page_token: String::new(),
                });
            }
        }
    }
    let cursor = chats.cursor("chats", &req.page_token)?;
    let page = chats.call(|client| async move { client.chats(cursor).await }).await?;
    let conversation = |c: Chat| {
        let teams::Conversation::Chat(id) = c.reference.conversation() else { return None };
        let id = id.as_str().to_owned();
        Some(Conversation {
            kind: teams_kind(&id, c.kind),
            title: c.title.unwrap_or_default(),
            last_activity_at: c.last_activity.map(time),
            unread: c.unread.unwrap_or_default(),
            last_message: c.last_message.map(|m| teams_message(&id, m, is_own)),
            muted: muted.contains(&id),
            id,
        })
    };
    Ok(ListConversationsResponse {
        conversations: page.items.into_iter().filter_map(conversation).collect(),
        next_page_token: chats.page_token("chats", page.next),
    })
}

/// The position a store page token names: the oldest message shown.
fn store_position(token: &str) -> Answered<Position> {
    let bad = || invalid("page token is not valid; list again from the start");
    let (at, id) = token.split_once(':').filter(|(_, id)| !id.is_empty()).ok_or_else(bad)?;
    let at = at.parse().ok().and_then(DateTime::from_timestamp_millis).ok_or_else(bad)?;
    Ok(Position::new(at, id.to_owned()))
}

/// One page of a chat's stored history, newest first; reads older history from
/// Teams into the store first when the store runs out. `None` when the store
/// has nothing for the chat, so the caller asks Teams.
async fn stored_page(
    chats: &TeamsChats,
    chat: &str,
    before: Option<Position>,
) -> Option<ListChatMessagesResponse> {
    let conversation = store_conversation_id(chat);
    let read = || async {
        let (store, account) = chats.stored()?;
        let range = match before.clone() {
            Some(position) => MessageRange::Before { position, limit: STORE_PAGE },
            None => MessageRange::Latest { limit: STORE_PAGE },
        };
        let rows = store.messages(&account, &conversation.as_str().into(), range).await;
        rows.map_err(unread).ok()
    };
    let mut rows = read().await.filter(|rows| !rows.is_empty() || before.is_some())?;
    if rows.len() < STORE_PAGE && chats.backfill(chat).await > 0 {
        rows = read().await.unwrap_or(rows);
    }
    let oldest = rows.last().filter(|_| rows.len() == STORE_PAGE);
    let next_page_token = oldest.map(|m| {
        let at = m.sent_at.map(|at| at.timestamp_millis()).unwrap_or_default();
        format!("{STORE_TOKEN}{at}:{}", m.id.as_str())
    });
    Some(ListChatMessagesResponse {
        messages: rows
            .into_iter()
            .map(|m| stored_message(chat, m, |author| chats.is_own(author)))
            .collect(),
        next_page_token: next_page_token.unwrap_or_default(),
    })
}

async fn list_messages(
    chats: TeamsChats,
    req: ListChatMessagesRequest,
) -> Answered<ListChatMessagesResponse> {
    let chat = required(&req.conversation_id, "conversation_id")?;
    let stored = req.page_token.strip_prefix(STORE_TOKEN);
    if req.thread_root_id.is_empty() && (stored.is_some() || req.page_token.is_empty()) {
        let before = stored.map(store_position).transpose()?;
        if let Some(page) = stored_page(&chats, chat, before).await {
            return Ok(page);
        }
        if stored.is_some() {
            return Ok(ListChatMessagesResponse::default());
        }
        let (chats, chat) = (chats.clone(), chat.to_owned());
        tokio::spawn(async move { chats.backfill(&chat).await });
    }
    let list = format!("{chat}\n{}", req.thread_root_id);
    let cursor = chats.cursor(&list, &req.page_token)?;
    let root = Some(req.thread_root_id.as_str()).filter(|root| !root.is_empty());
    let page = chats.call(|client| async move { client.history(chat, root, cursor).await }).await?;
    Ok(ListChatMessagesResponse {
        messages: page
            .items
            .into_iter()
            .map(|m| teams_message(chat, m, |author| chats.is_own(author)))
            .collect(),
        next_page_token: chats.page_token(&list, page.next),
    })
}

fn body(
    text: String,
    html: bool,
    mentions: Vec<ChatMention>,
) -> Answered<teams::Result<MessageBody>> {
    for mention in &mentions {
        required(&mention.user_id, "mentions.user_id")?;
        required(&mention.display_name, "mentions.display_name")?;
    }
    let mut body = if html { MessageBody::html(text) } else { MessageBody::text(text) };
    let mentions = mentions
        .into_iter()
        .map(|m| Ok(Mention { user: UserId::new(m.user_id)?, display_name: m.display_name }));
    Ok(mentions.collect::<teams::Result<_>>().map(|mentions| {
        body.mentions = mentions;
        body
    }))
}

async fn send(chats: TeamsChats, req: SendChatMessageRequest) -> Answered<SendChatMessageResponse> {
    required(&req.conversation_id, "conversation_id")?;
    if req.images.len() > MAX_IMAGES {
        return Err(invalid(format!("at most {MAX_IMAGES} images")));
    }
    if req.images.iter().any(|i| i.data.is_empty() || i.data.len() > MAX_IMAGE_BYTES) {
        return Err(invalid("each image must be 1 byte to 10 MB"));
    }
    if req.images.is_empty() {
        required(&req.text, "text")?;
    }
    if let Some(quote) = &req.quote {
        if !req.thread_root_id.is_empty() {
            return Err(invalid("quote is for chats, not threads"));
        }
        required(&quote.message_id, "quote.message_id")?;
    }
    let body = body(req.text, req.html, req.mentions)?;
    let limit = if req.images.is_empty() { REQUEST_TIMEOUT } else { LONG_TIMEOUT };
    let optional = |id: String| Some(id).filter(|id| !id.is_empty());
    let sent = chats.call(|client| async move {
        let write = client.write(limit, true, |writer| async move {
            let target = MessageTarget {
                conversation_id: ChatId::new(req.conversation_id)?,
                thread_root_id: optional(req.thread_root_id).map(MessageId::new).transpose()?,
            };
            let quote = match req.quote {
                Some(quote) => Some(Quote {
                    message_id: MessageId::new(quote.message_id)?,
                    author: optional(quote.sender_id).map(UserId::new).transpose()?,
                    author_name: quote.sender_name,
                    preview: quote.preview,
                }),
                None => None,
            };
            let body = body?;
            let uploads: Vec<ImageUpload> = req
                .images
                .into_iter()
                .map(|image| ImageUpload {
                    bytes: image.data,
                    filename: optional(image.filename).unwrap_or_else(|| "image".into()),
                    mime_type: image.mime_type,
                })
                .collect();
            for upload in &uploads {
                upload.validate()?;
            }
            let mut images = Vec::with_capacity(uploads.len());
            for upload in uploads {
                let chat = &target.conversation_id;
                let image =
                    writer.media.upload_image(chat, upload, &writer.credential, &writer.ctx);
                images.push(image.await?);
            }
            let parts = RichParts { quote, images };
            writer.chats.send_rich(&target, body, parts, &writer.credential, &writer.ctx).await
        });
        write.await
    });
    Ok(SendChatMessageResponse { message_id: sent.await?.message_id.as_str().to_owned() })
}

/// The image type the bytes start with, or "" when none Teams shows inline.
pub fn image_type(data: &[u8]) -> &'static str {
    match data {
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        _ => "",
    }
}

async fn get_image(chats: TeamsChats, req: GetChatImageRequest) -> Answered<GetChatImageResponse> {
    required(&req.conversation_id, "conversation_id")?;
    let id = required(&req.attachment_id, "attachment_id")?;
    let read = chats.call(|client| async move {
        let read = client.write(REQUEST_TIMEOUT, false, |writer| async move {
            let (host, object) = AttachmentRef::parse_download_id(id)
                .ok_or(teams::Error::new(teams::ErrorCode::InvalidTarget))?;
            let Writer { media, credential, ctx, .. } = &writer;
            media.download_image(object, host, MAX_DOWNLOAD, credential, ctx).await
        });
        read.await
    });
    let data = read.await?;
    Ok(GetChatImageResponse { mime_type: image_type(&data).to_owned(), data })
}

async fn edit(chats: TeamsChats, req: EditChatMessageRequest) -> Answered<EditChatMessageResponse> {
    required(&req.conversation_id, "conversation_id")?;
    required(&req.message_id, "message_id")?;
    required(&req.text, "text")?;
    let body = body(req.text, req.html, req.mentions)?;
    let edit = change(&chats, req.conversation_id, req.message_id, |w, chat, message| async move {
        w.chats.edit_message(&chat, &message, body?, &w.credential, &w.ctx).await
    });
    edit.await?;
    Ok(EditChatMessageResponse {})
}

/// Runs `work` on one message of a chat.
async fn change<T, F: Future<Output = teams::Result<T>>>(
    chats: &TeamsChats,
    chat: String,
    message: String,
    work: impl FnOnce(Writer, ChatId, MessageId) -> F,
) -> Answered<()> {
    let changed = chats.call(|client| async move {
        let write = client.write(REQUEST_TIMEOUT, true, |writer| async move {
            work(writer, ChatId::new(chat)?, MessageId::new(message)?).await.map(drop)
        });
        write.await
    });
    Ok(changed.await?)
}

async fn delete(
    chats: TeamsChats,
    req: DeleteChatMessageRequest,
) -> Answered<DeleteChatMessageResponse> {
    required(&req.conversation_id, "conversation_id")?;
    required(&req.message_id, "message_id")?;
    let delete =
        change(&chats, req.conversation_id, req.message_id, |w, chat, message| async move {
            w.chats.delete_message(&chat, &message, &w.credential, &w.ctx).await
        });
    delete.await?;
    Ok(DeleteChatMessageResponse {})
}

async fn react(chats: TeamsChats, req: SetReactionRequest) -> Answered<SetReactionResponse> {
    required(&req.conversation_id, "conversation_id")?;
    required(&req.message_id, "message_id")?;
    required(&req.reaction, "reaction")?;
    let react =
        change(&chats, req.conversation_id, req.message_id, |w, chat, message| async move {
            let reaction = ReactionKey::new(req.reaction)?;
            w.chats.set_reaction(&chat, &message, &reaction, &w.credential, &w.ctx).await
        });
    react.await?;
    Ok(SetReactionResponse {})
}

async fn typing(chats: TeamsChats, req: SendTypingRequest) -> Answered<SendTypingResponse> {
    required(&req.conversation_id, "conversation_id")?;
    let typing = chats.call(|client| async move {
        let write = client.write(REQUEST_TIMEOUT, true, |w| async move {
            let chat = ChatId::new(req.conversation_id)?;
            w.chats.send_typing(&chat, &w.credential, &w.ctx).await
        });
        write.await
    });
    typing.await?;
    Ok(SendTypingResponse {})
}

async fn search(chats: TeamsChats, req: SearchMessagesRequest) -> Answered<SearchMessagesResponse> {
    let text = required(js_trim(&req.query), "query")?.to_owned();
    if !(0..=200).contains(&req.limit) {
        return Err(invalid("limit must be 1-200"));
    }
    let conversation = Some(&req.conversation_id).filter(|id| !id.is_empty());
    let query = SearchQuery {
        text,
        conversation: conversation.map(|id| store_conversation_id(id).into()),
        limit: if req.limit == 0 { 50 } else { req.limit as usize },
    };
    let hits = match chats.stored() {
        Some((store, account)) => store.search(&account, &query).await.map_err(unread),
        None => Ok(Vec::new()),
    };
    let hits = hits.unwrap_or_default().into_iter().filter_map(|hit| {
        Some(MessageSearchHit {
            conversation_id: chat_id_from_store(hit.conversation.as_str())?,
            message_id: hit.position.id.as_str().to_owned(),
            sent_at: Some(time(hit.position.at)),
            snippet: hit.snippet,
            highlights: hit
                .highlights
                .into_iter()
                .map(|(start, end)| TextRange { start: start as i32, length: (end - start) as i32 })
                .collect(),
        })
    });
    Ok(SearchMessagesResponse { hits: hits.collect() })
}

/// The paths of an update, once each has the value it needs.
pub fn update_paths(req: &UpdateConversationRequest) -> Answered<Vec<String>> {
    let paths = req.update_mask.as_ref().map(|mask| mask.paths.clone()).unwrap_or_default();
    if paths.is_empty() {
        return Err(invalid("update_mask is required"));
    }
    let known = ["read_message_id", "viewed", "muted", "notify_policy"];
    if let Some(path) = paths.iter().find(|path| !known.contains(&path.as_str())) {
        return Err(invalid(format!("field {path} can't be updated")));
    }
    let has = |name: &str| paths.iter().any(|path| path == name);
    if paths.iter().any(|path| path != "notify_policy") {
        required(&req.conversation_id, "conversation_id")?;
    }
    if has("read_message_id") {
        required(&req.read_message_id, "read_message_id")?;
    }
    if has("viewed") && !req.viewed {
        return Err(invalid("viewed must be true"));
    }
    if has("notify_policy") && req.notify_policy.is_none() {
        return Err(invalid("notify_policy is required"));
    }
    Ok(paths)
}

async fn update(
    chats: TeamsChats,
    req: UpdateConversationRequest,
) -> Answered<UpdateConversationResponse> {
    let paths = update_paths(&req)?;
    let chat = &req.conversation_id;
    for path in &paths {
        match path.as_str() {
            "read_message_id" => {
                let read = req.read_message_id.clone();
                let mark = change(&chats, chat.clone(), read, |w, chat, message| async move {
                    w.chats.set_read_position(&chat, &message, &w.credential, &w.ctx).await
                });
                mark.await?;
                chats.viewed(chat);
            }
            "viewed" => chats.viewed(chat),
            "muted" => chats.set_muted(chat, req.muted),
            _ => {
                let policy = req.notify_policy.unwrap_or_default();
                chats.set_policy(alerts(&policy), policy.do_not_disturb);
            }
        }
    }
    let notify_policy = paths.iter().any(|path| path == "notify_policy").then(|| {
        let ChatSettings { groups, do_not_disturb, .. } = chats.status().settings;
        notify_policy(groups, do_not_disturb)
    });
    Ok(UpdateConversationResponse { notify_policy })
}
