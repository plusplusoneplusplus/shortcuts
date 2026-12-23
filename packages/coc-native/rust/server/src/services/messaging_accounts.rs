//! The `coc.v1.MessagingService` methods for the account connected on a network
//! such as Slack or Telegram, over [`AccountChats`]: its messages, and its
//! connection in Admin. coc's twin is `server/rpc/messaging-accounts.ts`. A
//! workspace is a team and its channels are that team's channels.
//!
//! `messaging_service.rs` sends each request to the network it is about. The
//! same methods are on the internal channel (`account_chats/call`) for the
//! requests that Node gets itself.

use std::sync::Arc;

use coc_api::v1::watch_messages_response::Event;
use coc_api::v1::{
    Channel, ChannelPost, ChatAttachment, ChatImage, ChatMention, ChatMessage, Conversation,
    ConversationChanged, ConversationKind, ConversationRead, DeleteChatMessageRequest,
    DeleteChatMessageResponse, EditChatMessageRequest, EditChatMessageResponse,
    GetChatImageRequest, GetChatImageResponse, GetMessagingConnectionRequest,
    GetMessagingConnectionResponse, GetMessagingStatusRequest, GetMessagingStatusResponse,
    ListChannelPostsRequest, ListChannelPostsResponse, ListChatMessagesRequest,
    ListChatMessagesResponse, ListConversationsRequest, ListConversationsResponse,
    ListPostRepliesRequest, ListPostRepliesResponse, ListTeamsRequest, ListTeamsResponse,
    MessageDeleted, MessageSearchHit, MessagingAccount, MessagingNotification, MessagingState,
    Reconcile, SearchMessagesRequest, SearchMessagesResponse, SendChannelMessageRequest,
    SendChannelMessageResponse, SendChatMessageRequest, SendChatMessageResponse,
    SendTypingRequest, SendTypingResponse, SetReactionRequest, SetReactionResponse, Team,
    TextRange, Typing, UpdateConversationRequest, UpdateConversationResponse,
    UpdateMessagingConnectionRequest, UpdateMessagingConnectionResponse,
};
use coc_base::store_owner::StoreId;
use coc_native_core::language_servers::uri_mapping::{decode_uri_component, encode_uri_component};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use messaging_core as core;
use messaging_core::{Draft, ErrorCode as Failed, Mention, MessagingError, OutboundAttachment};
use messaging_session::{ChatSession, SessionEvent};
use messaging_store::SearchQuery;

use super::messaging_service::{
    call, image_type, invalid, notify_policy, reason_name, required, stored_attachments, time,
    update_paths, Answered, MAX_IMAGES, MAX_IMAGE_BYTES,
};
use super::{Code, ConnectError};
use crate::account_chats::networks::{Network, Question};
use crate::account_chats::{Account, AccountChats};
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::json::json_struct;

/// `$each!(Method, handler)` for the methods only a connection has.
macro_rules! connection_methods {
    ($each:ident) => {
        $each!("GetMessagingConnection", get_connection);
        $each!("UpdateMessagingConnection", update_connection);
    };
}
pub(super) use connection_methods;

/// Answer Node's `call`: `{ network, method, request }`, the request as Connect
/// JSON text. The result is the response's JSON text, or `{ code, message }`.
pub fn register_calls(registry: &mut Registry, chats: &AccountChats) {
    let chats = chats.clone();
    registry.register(StoreId::AccountChats.as_str(), "call", move |body| {
        let chats = chats.clone();
        async move {
            let network = Network::ALL.into_iter().find(|network| body["network"] == network.id());
            let invalid = || ChannelError::new(ErrorCode::InvalidArgument, "network is required");
            let account = chats.account(network.ok_or_else(invalid)?);
            let method = body["method"].as_str().unwrap_or_default();
            let request = body["request"].as_str().unwrap_or_default();
            macro_rules! dispatch {
                ($method:literal, $handler:ident) => {
                    if method == $method {
                        return call(request, |request| $handler(account, request)).await;
                    }
                };
            }
            super::messaging_service::methods!(dispatch);
            connection_methods!(dispatch);
            Err(ChannelError::new(ErrorCode::NotFound, format!("no method `{method}`")))
        }
    });
}

/// Never a provider's words. A write with an unknown outcome says so.
fn failed(account: &Account, error: MessagingError) -> ConnectError {
    let name = account.network.name();
    let (code, message) = match error.code {
        Failed::Authentication => {
            (Code::Unauthenticated, format!("{name} no longer accepts this sign-in"))
        }
        Failed::Permission => (Code::PermissionDenied, format!("{name} does not allow this")),
        Failed::NotFound => {
            (Code::NotFound, format!("{name} could not find this conversation or message"))
        }
        Failed::RateLimited => (
            Code::ResourceExhausted,
            format!("{name} is rate limiting requests; try again shortly"),
        ),
        Failed::Rejected => (Code::InvalidArgument, format!("{name} rejected the request")),
        Failed::Invalid => (Code::InvalidArgument, format!("{name} can't take this request")),
        Failed::SizeLimit => (Code::InvalidArgument, format!("This is too large for {name}")),
        Failed::Unsupported => (Code::Unimplemented, format!("{name} does not support this")),
        Failed::Storage => (Code::Internal, format!("Could not read the saved {name} messages")),
        Failed::Timeout => (Code::DeadlineExceeded, format!("{name} did not answer in time")),
        _ => (Code::Unavailable, format!("Could not reach {name}")),
    };
    let unknown = error.delivery == core::Delivery::Unknown;
    let note = if unknown { " (it may have been delivered; not retried)" } else { "" };
    ConnectError::new(code, message + note)
}

/// The workspace's team id, or the account's where there are none.
fn team_id(account: &Account) -> String {
    let connected = account.status().settings.account;
    let id = connected.map(|connected| {
        if connected.workspace_id.is_empty() { connected.user_id } else { connected.workspace_id }
    });
    format!("{}/{}", account.network.id(), encode_uri_component(&id.unwrap_or_default()))
}

/// The id of a channel's messages; coc-api's `channelConversationId`.
fn channel_id(team: &str, channel: &str) -> String {
    format!("{team}/channel/{}", encode_uri_component(channel))
}

/// The API's ids of the connected account's conversations.
struct Ids<'a> {
    team: String,
    session: &'a ChatSession,
}

impl<'a> Ids<'a> {
    fn new(account: &Account, session: &'a ChatSession) -> Self {
        Self { team: team_id(account), session }
    }

    fn of(&self, id: &core::ConversationId) -> String {
        self.with_kind(id, self.session.kind(id))
    }

    fn with_kind(&self, id: &core::ConversationId, kind: Option<core::ConversationKind>) -> String {
        if kind == Some(core::ConversationKind::Channel) {
            channel_id(&self.team, id.as_str())
        } else {
            format!("{}/{}", self.team, id.as_str())
        }
    }
}

/// The network's own id of a channel; fails for another account's.
fn native_channel(account: &Account, team: &str, channel: &str) -> Answered<core::ConversationId> {
    if required(team, "team_id")? != team_id(account) {
        return Err(ConnectError::new(Code::NotFound, "team not found"));
    }
    Ok(required(channel, "channel_id")?.into())
}

/// The network's own id of a conversation; fails for another account's.
fn native(account: &Account, id: &str) -> Answered<core::ConversationId> {
    let id = required(id, "conversation_id")?;
    let mut parts = id.splitn(4, '/');
    let parts = [(); 4].map(|()| parts.next().unwrap_or_default());
    if let [network, team, "channel", channel] = parts {
        let whole = !team.is_empty() && !channel.is_empty() && !channel.contains('/');
        if let Some(channel) = decode_uri_component(channel).filter(|_| whole) {
            return native_channel(account, &format!("{network}/{team}"), &channel);
        }
    }
    let conversation = id.strip_prefix(&team_id(account)).and_then(|rest| rest.strip_prefix('/'));
    let conversation = conversation.filter(|id| !id.is_empty());
    let missing = || ConnectError::new(Code::NotFound, "conversation not found");
    Ok(conversation.ok_or_else(missing)?.into())
}

/// Message ids never contain a slash, so an attachment id can carry its message's.
fn attachment_of(id: &str) -> Answered<(core::MessageId, &str)> {
    let parts = required(id, "attachment_id")?.split_once('/');
    let parts = parts.filter(|(message, _)| !message.is_empty());
    let (message, attachment) = parts.ok_or_else(|| invalid("attachment_id is not valid"))?;
    Ok((message.into(), attachment))
}

fn message(account: &Account, m: core::Message, conversation: &str) -> ChatMessage {
    let reply_to = m.reply_to.map(|id| id.as_str().to_owned()).unwrap_or_default();
    let mut attachments: Vec<ChatAttachment> = stored_attachments(m.attachments);
    for attachment in attachments.iter_mut().filter(|a| !a.id.is_empty()) {
        attachment.id = format!("{}/{}", m.id.as_str(), attachment.id);
    }
    ChatMessage {
        id: m.id.as_str().to_owned(),
        conversation_id: conversation.to_owned(),
        thread_root_id: if account.network.threads() { reply_to.clone() } else { String::new() },
        reply_to_id: reply_to,
        sender_id: match m.author {
            Some(core::Author::User(id)) => id.as_str().to_owned(),
            Some(core::Author::App(name)) => name,
            None => String::new(),
        },
        sender_name: m.author_name.unwrap_or_default(),
        from_me: m.from_self,
        sent_at: Some(time(m.sent_at.unwrap_or_default())),
        edited_at: m.edited_at.map(time),
        deleted: m.deleted,
        text: m.body.text,
        attachments,
        ..Default::default()
    }
}

fn conversation(account: &Account, ids: &Ids, c: core::Conversation) -> Conversation {
    let id = ids.with_kind(&c.id, Some(c.kind));
    let kind = match c.kind {
        core::ConversationKind::Direct => ConversationKind::Direct,
        core::ConversationKind::Group => ConversationKind::Group,
        core::ConversationKind::SelfNotes => ConversationKind::Self_,
        _ => ConversationKind::Unspecified,
    };
    Conversation {
        kind: kind.into(),
        title: c.title.unwrap_or_default(),
        last_activity_at: c.last_activity.map(time),
        unread: c.unread.unwrap_or_default(),
        last_message: c.last_message.map(|m| message(account, m, &id)),
        muted: c.muted.unwrap_or_default(),
        id,
    }
}

/// What a viewer gets for a live event of the account's session.
pub fn live_event(account: &Account, session: &ChatSession, event: SessionEvent) -> Option<Event> {
    let ids = Ids::new(account, session);
    let of_message = |m: core::Message| {
        let id = ids.of(&m.conversation);
        message(account, m, &id)
    };
    let deleted = |conversation, message: core::MessageId| MessageDeleted {
        conversation_id: ids.of(&conversation),
        message_id: message.as_str().to_owned(),
    };
    Some(match event {
        SessionEvent::MessageAdded(m) => Event::MessageAdded(of_message(*m)),
        SessionEvent::MessageEdited(m) => Event::MessageEdited(of_message(*m)),
        SessionEvent::MessageDeleted { conversation, message } => {
            Event::MessageDeleted(deleted(conversation, message))
        }
        SessionEvent::Typing { conversation, user } => Event::Typing(Typing {
            conversation_id: ids.of(&conversation),
            user_id: user.as_str().to_owned(),
        }),
        SessionEvent::Changed { conversation } => Event::ConversationChanged(ConversationChanged {
            conversation_id: ids.of(&conversation),
            ..Default::default()
        }),
        SessionEvent::Refreshed => Event::Reconcile(Reconcile { reason: "synced".into() }),
        SessionEvent::Notify { notification: n, .. } => Event::Notify(MessagingNotification {
            conversation_id: ids.of(&n.conversation),
            message_id: n.message.as_str().to_owned(),
            title: n.title.unwrap_or_default(),
            sender_name: n.sender.unwrap_or_default(),
            preview: n.preview,
            reason: reason_name(n.reason).into(),
            unread: n.unread,
            sent_at: n.at.map(time),
        }),
        SessionEvent::Retract { conversation, message, .. } => {
            Event::Retract(deleted(conversation, message))
        }
        SessionEvent::Clear { conversation, .. } => {
            Event::Cleared(ConversationRead { conversation_id: ids.of(&conversation) })
        }
        SessionEvent::Status(_) => return None,
    })
}

fn draft(
    text: String,
    mentions: Vec<ChatMention>,
    images: Vec<ChatImage>,
    reply_to: String,
) -> Answered<Draft> {
    for mention in &mentions {
        required(&mention.user_id, "mentions.user_id")?;
        required(&mention.display_name, "mentions.display_name")?;
    }
    if images.len() > MAX_IMAGES {
        return Err(invalid(format!("at most {MAX_IMAGES} images")));
    }
    if images.iter().any(|i| i.data.is_empty() || i.data.len() > MAX_IMAGE_BYTES) {
        return Err(invalid("each image must be 1 byte to 10 MB"));
    }
    let mention =
        |m: ChatMention| Mention { user: m.user_id.into(), display_name: m.display_name };
    let file = |image: ChatImage| OutboundAttachment {
        bytes: image.data,
        filename: if image.filename.is_empty() { "image".into() } else { image.filename },
        mime_type: image.mime_type,
    };
    Ok(Draft {
        text,
        html: false,
        mentions: mentions.into_iter().map(mention).collect(),
        reply_to: Some(reply_to).filter(|id| !id.is_empty()).map(Into::into),
        attachments: images.into_iter().map(file).collect(),
    })
}

pub async fn get_status(
    account: Arc<Account>,
    _: GetMessagingStatusRequest,
) -> Answered<GetMessagingStatusResponse> {
    let status = account.status();
    let connected = status.settings.account;
    Ok(GetMessagingStatusResponse {
        state: status.state.into(),
        error: status.error,
        account: connected.map(|connected| MessagingAccount {
            provider: account.network.provider().into(),
            user_id: connected.user_id,
            display_name: connected.display_name,
            workspace_name: connected.workspace_name,
        }),
        notify_policy: Some(notify_policy(status.settings.groups, status.settings.do_not_disturb)),
    })
}

pub async fn list_conversations(
    account: Arc<Account>,
    _: ListConversationsRequest,
) -> Answered<ListConversationsResponse> {
    let session = account.session()?;
    let chats = session.chats().await.map_err(|error| failed(&account, error))?;
    let ids = Ids::new(&account, &session);
    let conversations = chats.into_iter().map(|c| conversation(&account, &ids, c)).collect();
    Ok(ListConversationsResponse { conversations, ..Default::default() })
}

pub async fn list_messages(
    account: Arc<Account>,
    req: ListChatMessagesRequest,
) -> Answered<ListChatMessagesResponse> {
    let id = native(&account, &req.conversation_id)?;
    let session = account.session()?;
    let failed = |error| failed(&account, error);
    let (messages, next) = if req.thread_root_id.is_empty() {
        let token = Some(req.page_token.as_str()).filter(|token| !token.is_empty());
        let page = session.messages(&id, token).await.map_err(failed)?;
        (page.messages, page.next)
    } else {
        let root = req.thread_root_id.as_str().into();
        let mut thread = session.thread(&id, &root).await.map_err(failed)?;
        thread.reverse();
        (thread, None)
    };
    let shown = |m| message(&account, m, &req.conversation_id);
    Ok(ListChatMessagesResponse {
        messages: messages.into_iter().map(shown).collect(),
        next_page_token: next.unwrap_or_default(),
    })
}

async fn send_draft(
    account: &Account,
    conversation: &core::ConversationId,
    draft: Draft,
) -> Answered<String> {
    let sent = account.session()?.send(conversation, draft).await;
    Ok(sent.map_err(|error| failed(account, error))?.as_str().to_owned())
}

pub async fn send(
    account: Arc<Account>,
    req: SendChatMessageRequest,
) -> Answered<SendChatMessageResponse> {
    let conversation = native(&account, &req.conversation_id)?;
    let text = if req.images.is_empty() {
        required(js_trim(&req.text), "text")?.to_owned()
    } else {
        req.text
    };
    let quoted = req.quote.map(|quote| quote.message_id).unwrap_or_default();
    let reply_to = if req.thread_root_id.is_empty() { quoted } else { req.thread_root_id };
    let draft = draft(text, req.mentions, req.images, reply_to)?;
    let message_id = send_draft(&account, &conversation, draft).await?;
    Ok(SendChatMessageResponse { message_id })
}

pub async fn get_image(
    account: Arc<Account>,
    req: GetChatImageRequest,
) -> Answered<GetChatImageResponse> {
    let (message, attachment) = attachment_of(&req.attachment_id)?;
    let conversation = native(&account, &req.conversation_id)?;
    let session = account.session()?;
    let data = session.download(&conversation, &message, attachment, MAX_IMAGE_BYTES).await;
    let data = data.map_err(|error| failed(&account, error))?;
    Ok(GetChatImageResponse { mime_type: image_type(&data).to_owned(), data })
}

pub async fn edit(
    account: Arc<Account>,
    req: EditChatMessageRequest,
) -> Answered<EditChatMessageResponse> {
    let conversation = native(&account, &req.conversation_id)?;
    let message = required(&req.message_id, "message_id")?.into();
    required(&req.text, "text")?;
    let draft = draft(req.text, req.mentions, Vec::new(), String::new())?;
    let edited = account.session()?.edit(&conversation, &message, draft).await;
    edited.map_err(|error| failed(&account, error))?;
    Ok(EditChatMessageResponse {})
}

pub async fn delete(
    account: Arc<Account>,
    req: DeleteChatMessageRequest,
) -> Answered<DeleteChatMessageResponse> {
    let conversation = native(&account, &req.conversation_id)?;
    let message = required(&req.message_id, "message_id")?.into();
    let deleted = account.session()?.delete(&conversation, &message).await;
    deleted.map_err(|error| failed(&account, error))?;
    Ok(DeleteChatMessageResponse {})
}

pub async fn react(
    account: Arc<Account>,
    req: SetReactionRequest,
) -> Answered<SetReactionResponse> {
    let reaction = match required(&req.reaction, "reaction")? {
        "like" => "\u{1F44D}",
        reaction => reaction,
    };
    let conversation = native(&account, &req.conversation_id)?;
    let message = required(&req.message_id, "message_id")?.into();
    let reacted = account.session()?.react(&conversation, &message, reaction).await;
    reacted.map_err(|error| failed(&account, error))?;
    Ok(SetReactionResponse {})
}

pub async fn typing(account: Arc<Account>, req: SendTypingRequest) -> Answered<SendTypingResponse> {
    if account.network.typing() {
        let conversation = native(&account, &req.conversation_id)?;
        let typing = account.session()?.set_typing(&conversation).await;
        typing.map_err(|error| failed(&account, error))?;
    }
    Ok(SendTypingResponse {})
}

pub async fn search(
    account: Arc<Account>,
    req: SearchMessagesRequest,
) -> Answered<SearchMessagesResponse> {
    let text = required(js_trim(&req.query), "query")?.to_owned();
    if !(0..=200).contains(&req.limit) {
        return Err(invalid("limit must be 1-200"));
    }
    let one = Some(&req.conversation_id).filter(|id| !id.is_empty());
    let query = SearchQuery {
        text,
        conversation: one.map(|id| native(&account, id)).transpose()?,
        limit: if req.limit == 0 { 50 } else { req.limit as usize },
    };
    let session = account.session()?;
    let hits = session.search(&query).await.map_err(|error| failed(&account, error))?;
    let ids = Ids::new(&account, &session);
    let range =
        |(start, end)| TextRange { start: start as i32, length: (end - start) as i32 };
    let hits = hits.into_iter().map(|hit| MessageSearchHit {
        conversation_id: ids.of(&hit.conversation),
        message_id: hit.position.id.as_str().to_owned(),
        sent_at: Some(time(hit.position.at)),
        snippet: hit.snippet,
        highlights: hit.highlights.into_iter().map(|(s, e): (usize, usize)| range((s, e))).collect(),
    });
    Ok(SearchMessagesResponse { hits: hits.collect() })
}

/// The notification policy is one setting for every network: Node hands it to
/// each (`account_chats/notify`).
pub async fn update(
    account: Arc<Account>,
    req: UpdateConversationRequest,
) -> Answered<UpdateConversationResponse> {
    let paths = update_paths(&req)?;
    let has = |name: &str| paths.iter().any(|path| path == name);
    let conversation = native(&account, &req.conversation_id)?;
    if has("read_message_id") {
        let up_to = req.read_message_id.as_str().into();
        let read = account.session()?.mark_read(&conversation, &up_to).await;
        read.map_err(|error| failed(&account, error))?;
    }
    if has("viewed") {
        account.session()?.viewed(&conversation);
    }
    if has("muted") {
        account.set_muted(conversation.as_str(), req.muted)?;
    }
    Ok(UpdateConversationResponse::default())
}

pub async fn list_teams(account: Arc<Account>, _: ListTeamsRequest) -> Answered<ListTeamsResponse> {
    let status = account.status();
    let connected = status.settings.account.filter(|_| account.network.channels());
    let Some(connected) = connected.filter(|_| status.state == MessagingState::Ready) else {
        return Ok(ListTeamsResponse { state: status.state.into(), ..Default::default() });
    };
    let channels = account.session()?.channels().await;
    let channels = channels.map_err(|error| failed(&account, error))?;
    let team = team_id(&account);
    let channel = |c: core::Conversation| Channel {
        id: c.id.as_str().to_owned(),
        team_id: team.clone(),
        name: c.title.unwrap_or_default(),
        unread: c.unread.unwrap_or_default(),
        ..Default::default()
    };
    Ok(ListTeamsResponse {
        state: MessagingState::Ready.into(),
        teams: vec![Team {
            channels: channels.into_iter().map(channel).collect(),
            name: connected.workspace_name,
            id: team,
            ..Default::default()
        }],
    })
}

pub async fn list_posts(
    account: Arc<Account>,
    req: ListChannelPostsRequest,
) -> Answered<ListChannelPostsResponse> {
    let channel = native_channel(&account, &req.team_id, &req.channel_id)?;
    let token = Some(req.page_token.as_str()).filter(|token| !token.is_empty());
    let page = account.session()?.messages(&channel, token).await;
    let page = page.map_err(|error| failed(&account, error))?;
    let id = channel_id(&req.team_id, &req.channel_id);
    let post = |m: core::Message| ChannelPost {
        reply_count: m.reply_count.unwrap_or_default() as _,
        message: Some(message(&account, m, &id)),
        ..Default::default()
    };
    Ok(ListChannelPostsResponse {
        posts: page.messages.into_iter().map(post).collect(),
        next_page_token: page.next.unwrap_or_default(),
    })
}

pub async fn list_replies(
    account: Arc<Account>,
    req: ListPostRepliesRequest,
) -> Answered<ListPostRepliesResponse> {
    let post: core::MessageId = required(&req.post_id, "post_id")?.into();
    let channel = native_channel(&account, &req.team_id, &req.channel_id)?;
    let thread = account.session()?.thread(&channel, &post).await;
    let thread = thread.map_err(|error| failed(&account, error))?;
    let id = channel_id(&req.team_id, &req.channel_id);
    let replies = thread.into_iter().filter(|m| m.id != post);
    Ok(ListPostRepliesResponse {
        replies: replies.map(|m| message(&account, m, &id)).collect(),
    })
}

pub async fn send_to_channel(
    account: Arc<Account>,
    req: SendChannelMessageRequest,
) -> Answered<SendChannelMessageResponse> {
    let channel = native_channel(&account, &req.team_id, &req.channel_id)?;
    let text = required(js_trim(&req.text), "text")?.to_owned();
    let draft = draft(text, Vec::new(), Vec::new(), req.reply_to_id)?;
    let message_id = send_draft(&account, &channel, draft).await?;
    Ok(SendChannelMessageResponse { message_id })
}

fn object<const N: usize>(fields: [(&str, Js); N]) -> Js {
    Js::Obj(fields.map(|(name, value)| (name.to_owned(), value)).into())
}

/// What the Admin page shows; never a secret.
fn connection(account: &Account) -> Js {
    let status = account.status();
    let text = |text: String| Js::Str(text);
    let account = status.settings.account;
    let of_account = |read: fn(&crate::account_chats::ConnectedAccount) -> &String| {
        account.as_ref().map_or(Js::Null, |account| Js::Str(read(account).clone()))
    };
    object([
        (
            "status",
            text(match status.state {
                MessagingState::SignedOut => "signed-out",
                MessagingState::Connecting => "connecting",
                MessagingState::Ready => "ready",
                _ => "not-configured",
            }.to_owned()),
        ),
        ("error", if status.error.is_empty() { Js::Null } else { text(status.error) }),
        (
            "question",
            match status.question {
                None => Js::Null,
                Some(Question::Code { sent_to }) => {
                    object([("ask", Js::Str("code".into())), ("sentTo", Js::Str(sent_to.into()))])
                }
                Some(Question::Password { hint }) => {
                    object([("ask", Js::Str("password".into())), ("hint", text(hint))])
                }
            },
        ),
        ("workspaceName", of_account(|account| &account.workspace_name)),
        ("displayName", of_account(|account| &account.display_name)),
    ])
}

pub async fn get_connection(
    account: Arc<Account>,
    _: GetMessagingConnectionRequest,
) -> Answered<GetMessagingConnectionResponse> {
    let status = Some(json_struct(&connection(&account)));
    Ok(GetMessagingConnectionResponse { status, ..Default::default() })
}

pub async fn update_connection(
    account: Arc<Account>,
    req: UpdateMessagingConnectionRequest,
) -> Answered<UpdateMessagingConnectionResponse> {
    account.update(req).await?;
    Ok(UpdateMessagingConnectionResponse { status: Some(json_struct(&connection(&account))) })
}
