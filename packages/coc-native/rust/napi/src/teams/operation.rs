use super::{
    credentials::{Provider, REQUEST_ID},
    error,
    reads::{
        Collection, NativeTeamsIc3Cursor, RequestState, TeamsIc3ChatPage, TeamsIc3HistoryPage,
    },
    Lifetime,
};
use napi::{
    bindgen_prelude::{PromiseRaw, Reference},
    Env, Result,
};
use napi_derive::napi;
use std::{sync::Arc, time::Duration};
use teams::{
    ic3::{Ic3Client, MessageTarget, ReactionKey, Region, WriteCredential},
    ChatId, Delivery, ErrorCode, MessageBody, MessageId,
};

#[napi(discriminant = "type", discriminant_case = "camelCase", object_to_js = false)]
pub enum TeamsIc3Content {
    Text { value: String },
    Html { value: String },
}

#[napi(discriminant = "kind", discriminant_case = "camelCase", object_to_js = false)]
pub enum TeamsIc3Request {
    ListChats {
        cursor: Option<Reference<NativeTeamsIc3Cursor>>,
    },
    ReadMessages {
        conversation_id: String,
        thread_root_id: Option<String>,
        cursor: Option<Reference<NativeTeamsIc3Cursor>>,
    },
    SendMessage {
        conversation_id: String,
        thread_root_id: Option<String>,
        content: TeamsIc3Content,
    },
    SetReaction {
        conversation_id: String,
        message_id: String,
        reaction: String,
    },
    EditMessage {
        conversation_id: String,
        message_id: String,
        content: TeamsIc3Content,
    },
    DeleteMessage {
        conversation_id: String,
        message_id: String,
    },
    RemoveReaction {
        conversation_id: String,
        message_id: String,
        reaction: String,
    },
    SendTyping {
        conversation_id: String,
    },
    MarkRead {
        conversation_id: String,
        up_to_message_id: String,
    },
}
#[napi(discriminant = "kind", discriminant_case = "camelCase", object_from_js = false)]
pub enum TeamsIc3Result {
    Chats { page: TeamsIc3ChatPage },
    Messages { page: TeamsIc3HistoryPage },
    Sent { message_id: String },
    ReactionSet {},
    MessageEdited {},
    MessageDeleted {},
    ReactionRemoved {},
    TypingSent {},
    ReadMarked {},
}

enum Request {
    Read(Collection, Option<teams::Cursor>),
    Send(MessageTarget, MessageBody),
    React(ChatId, MessageId, ReactionKey),
    Edit(ChatId, MessageId, MessageBody),
    Delete(ChatId, MessageId),
    Unreact(ChatId, MessageId, ReactionKey),
    Typing(ChatId),
    MarkRead(ChatId, MessageId),
}

fn body(content: TeamsIc3Content) -> MessageBody {
    match content {
        TeamsIc3Content::Text { value } => MessageBody::text(value),
        TeamsIc3Content::Html { value } => MessageBody::html(value),
    }
}
impl Request {
    fn new(request: TeamsIc3Request, read: &RequestState) -> teams::Result<Self> {
        let (collection, cursor) = match request {
            TeamsIc3Request::ListChats { cursor } => (Collection::Chats, cursor),
            TeamsIc3Request::ReadMessages { conversation_id, thread_root_id, cursor } => {
                let chat = ChatId::new(conversation_id)?;
                (
                    match thread_root_id {
                        Some(root) => Collection::ThreadHistory(chat, MessageId::new(root)?),
                        None => Collection::History(chat),
                    },
                    cursor,
                )
            }
            TeamsIc3Request::SendMessage { conversation_id, thread_root_id, content } => {
                return Ok(Self::Send(
                    MessageTarget {
                        conversation_id: ChatId::new(conversation_id)?,
                        thread_root_id: thread_root_id.map(MessageId::new).transpose()?,
                    },
                    body(content),
                ))
            }
            TeamsIc3Request::SetReaction { conversation_id, message_id, reaction } => {
                return Ok(Self::React(
                    ChatId::new(conversation_id)?,
                    MessageId::new(message_id)?,
                    ReactionKey::new(reaction)?,
                ))
            }
            TeamsIc3Request::EditMessage { conversation_id, message_id, content } => {
                return Ok(Self::Edit(
                    ChatId::new(conversation_id)?,
                    MessageId::new(message_id)?,
                    body(content),
                ))
            }
            TeamsIc3Request::DeleteMessage { conversation_id, message_id } => {
                return Ok(Self::Delete(ChatId::new(conversation_id)?, MessageId::new(message_id)?))
            }
            TeamsIc3Request::RemoveReaction { conversation_id, message_id, reaction } => {
                return Ok(Self::Unreact(
                    ChatId::new(conversation_id)?,
                    MessageId::new(message_id)?,
                    ReactionKey::new(reaction)?,
                ))
            }
            TeamsIc3Request::SendTyping { conversation_id } => {
                return Ok(Self::Typing(ChatId::new(conversation_id)?))
            }
            TeamsIc3Request::MarkRead { conversation_id, up_to_message_id } => {
                return Ok(Self::MarkRead(
                    ChatId::new(conversation_id)?,
                    MessageId::new(up_to_message_id)?,
                ))
            }
        };
        let cursor = read.cursor(&collection, cursor.as_deref())?;
        Ok(Self::Read(collection, cursor))
    }
}

struct Pending {
    read: Arc<RequestState>,
    id: u32,
}
impl Drop for Pending {
    fn drop(&mut self) {
        self.read.ctx.cancellation.cancel();
        self.read.owner.requests.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
    }
}

pub(super) fn request<'env>(
    env: &'env Env,
    lifetime: Arc<Lifetime>,
    provider: Arc<Provider>,
    region: Region,
    timeout: Duration,
    id: u32,
    request: TeamsIc3Request,
) -> Result<PromiseRaw<'env, TeamsIc3Result>> {
    if !(Duration::from_millis(100)..=Duration::from_secs(300)).contains(&timeout) {
        return Err(error(teams::Error::new(ErrorCode::Configuration)));
    }
    let read = RequestState::new(lifetime.clone(), timeout).map_err(error)?;
    let request = Request::new(request, &read).map_err(error)?;
    let write = !matches!(request, Request::Read(..));
    {
        let mut requests =
            lifetime.requests.lock().map_err(|_| error(teams::Error::new(ErrorCode::Closed)))?;
        if requests.contains_key(&id) {
            return Err(error(teams::Error::new(ErrorCode::InvalidTarget)));
        }
        requests.insert(id, read.ctx.cancellation.clone());
    }
    let pending = Pending { read, id };
    let future = async move {
        let result = REQUEST_ID
            .scope(id, request.execute(&pending.read, &provider, region, id))
            .await
            .map_err(error)?;
        Ok((pending, result))
    };
    env.spawn_future_with_callback(future, move |_, (pending, result)| {
        pending.read.check().map_err(|mut failure| {
            if write {
                failure.delivery = Delivery::Unknown;
            }
            error(failure)
        })?;
        Ok(result)
    })
}

impl Request {
    async fn execute(
        self,
        state: &RequestState,
        provider: &Provider,
        region: Region,
        id: u32,
    ) -> teams::Result<TeamsIc3Result> {
        match self {
            Request::Read(collection, cursor) => match collection {
                Collection::Chats => Ok(TeamsIc3Result::Chats {
                    page: state.publish_chats(state.chats(cursor.as_ref()).await?)?,
                }),
                Collection::History(ref chat) | Collection::ThreadHistory(ref chat, _) => {
                    let root = match &collection {
                        Collection::ThreadHistory(_, root) => Some(root),
                        _ => None,
                    };
                    let page = state.history(chat, root, cursor.as_ref()).await?;
                    let next = state.continuation(collection.clone(), page.next.clone());
                    let mut page = state.publish_history(chat.clone(), page)?;
                    page.next = next;
                    Ok(TeamsIc3Result::Messages { page })
                }
            },
            request => {
                let credential = tokio::select! {
                    biased;
                    _ = state.owner.cancellation.cancelled() => return Err(teams::Error::new(ErrorCode::Closed)),
                    _ = state.ctx.cancellation.cancelled() => return Err(teams::Error::new(ErrorCode::Cancelled)),
                    _ = tokio::time::sleep_until(state.ctx.deadline) => return Err(teams::Error::new(ErrorCode::Timeout)),
                    result = provider.get(id, true, false) => result?,
                };
                if credential.account()? != *state.session.account() {
                    return Err(teams::Error::new(ErrorCode::Authentication));
                }
                state.check()?;
                let credential = WriteCredential {
                    expires_at: credential.expiry()?,
                    sender: Some(teams::UserId::new(credential.user_id)?),
                    display_name: credential.display_name,
                    token: credential.token,
                };
                let client = Ic3Client::new(region)?;
                match request {
                    Request::Send(target, body) => client
                        .send_message(&target, body, &credential, &state.ctx)
                        .await
                        .map(|receipt| TeamsIc3Result::Sent {
                            message_id: receipt.message_id.as_str().into(),
                        }),
                    Request::React(chat, message, reaction) => client
                        .set_reaction(&chat, &message, &reaction, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::ReactionSet {}),
                    Request::Edit(chat, message, body) => client
                        .edit_message(&chat, &message, body, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::MessageEdited {}),
                    Request::Delete(chat, message) => client
                        .delete_message(&chat, &message, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::MessageDeleted {}),
                    Request::Unreact(chat, message, reaction) => client
                        .remove_reaction(&chat, &message, &reaction, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::ReactionRemoved {}),
                    Request::Typing(chat) => client
                        .send_typing(&chat, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::TypingSent {}),
                    Request::MarkRead(chat, up_to) => client
                        .set_read_position(&chat, &up_to, &credential, &state.ctx)
                        .await
                        .map(|_| TeamsIc3Result::ReadMarked {}),
                    Request::Read(..) => unreachable!(),
                }
            }
        }
    }
}
