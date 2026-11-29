use super::{
    error,
    reads::{
        Collection, NativeTeamsIc3Cursor, ReadOperation, TeamsIc3ChatPage, TeamsIc3HistoryPage,
    },
    writes::{TeamsIc3WriteOptions, WriteOperation},
    Lifetime,
};
use napi::{
    bindgen_prelude::{PromiseRaw, Reference},
    Env, Result,
};
use napi_derive::napi;
use std::{
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use teams::{
    ic3::{MessageTarget, ReactionKey},
    Chat, ChatId, Delivery, ErrorCode, MessageBody, MessageDetail, MessageId, Page,
};
use tokio::{sync::oneshot, task::JoinHandle};

#[napi(discriminant = "kind", discriminant_case = "camelCase", object_to_js = false)]
pub enum TeamsIc3ReadRequest {
    ListChats {
        cursor: Option<Reference<NativeTeamsIc3Cursor>>,
    },
    ReadMessages {
        conversation_id: String,
        thread_root_id: Option<String>,
        cursor: Option<Reference<NativeTeamsIc3Cursor>>,
    },
}

#[napi(discriminant = "type", discriminant_case = "camelCase", object_to_js = false)]
pub enum TeamsIc3Content {
    Text { value: String },
    Html { value: String },
}

#[napi(discriminant = "kind", discriminant_case = "camelCase", object_to_js = false)]
pub enum TeamsIc3WriteRequest {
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
}

#[napi(discriminant = "kind", discriminant_case = "camelCase", object_from_js = false)]
pub enum TeamsIc3Result {
    Chats { page: TeamsIc3ChatPage },
    Messages { page: TeamsIc3HistoryPage },
    Sent { message_id: String },
    ReactionSet {},
}

enum Output {
    Chats(Page<Chat>),
    Messages { chat: ChatId, collection: Collection, page: Page<MessageDetail> },
    Sent(String),
    ReactionSet,
}

enum Owner {
    Read(ReadOperation),
    Write(Arc<WriteOperation>),
}
impl Owner {
    fn cancel(&self) {
        match self {
            Self::Read(read) => read.cancel(),
            Self::Write(write) => write.cancel(),
        }
    }

    fn publish(&self, output: Output) -> teams::Result<TeamsIc3Result> {
        match (self, output) {
            (Self::Read(read), Output::Chats(page)) => {
                Ok(TeamsIc3Result::Chats { page: read.state.publish_chats(page)? })
            }
            (Self::Read(read), Output::Messages { chat, collection, page }) => {
                let next = read.state.continuation(collection, page.next.clone());
                let mut page = read.state.publish_history(chat, page)?;
                page.next = next;
                Ok(TeamsIc3Result::Messages { page })
            }
            (Self::Write(write), output) => {
                // A successful write can become uncertain before Node observes it.
                let code = if write.ctx.cancellation.is_cancelled() {
                    Some(ErrorCode::Cancelled)
                } else if tokio::time::Instant::now() >= write.ctx.deadline {
                    Some(ErrorCode::Timeout)
                } else {
                    None
                };
                if let Some(code) = code {
                    return Err(uncertain(code));
                }
                match output {
                    Output::Sent(message_id) => Ok(TeamsIc3Result::Sent { message_id }),
                    Output::ReactionSet => Ok(TeamsIc3Result::ReactionSet {}),
                    _ => Err(uncertain(ErrorCode::Protocol)),
                }
            }
            _ => Err(teams::Error::new(ErrorCode::Protocol)),
        }
    }
}

/// A dispatched operation. Observe its result once; observing never replays a request.
/// Cancel and drop affect this operation only. Successful results are checked again on Node publication.
#[napi]
pub struct NativeTeamsIc3Operation {
    owner: Arc<Owner>,
    result: Mutex<Option<oneshot::Receiver<teams::Result<Output>>>>,
    task: JoinHandle<()>,
}

#[napi]
impl NativeTeamsIc3Operation {
    #[napi]
    pub fn result<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, TeamsIc3Result>> {
        let task = self
            .result
            .lock()
            .map_err(|_| error(teams::Error::new(ErrorCode::Closed)))?
            .take()
            .ok_or_else(|| error(teams::Error::new(ErrorCode::InvalidTarget)))?;
        let owner = self.owner.clone();
        env.spawn_future_with_callback(
            async move {
                task.await.map_err(|_| error(uncertain(ErrorCode::Protocol)))?.map_err(error)
            },
            move |_, output| owner.publish(output).map_err(error),
        )
    }

    #[napi]
    pub fn cancel(&self) {
        self.owner.cancel();
    }
}
impl Drop for NativeTeamsIc3Operation {
    fn drop(&mut self) {
        self.owner.cancel();
        self.task.abort();
    }
}

pub(super) fn start_read(
    lifetime: Arc<Lifetime>,
    timeout: Duration,
    request: TeamsIc3ReadRequest,
) -> teams::Result<NativeTeamsIc3Operation> {
    let read = ReadOperation::new(lifetime, timeout)?;
    let (collection, cursor) = match request {
        TeamsIc3ReadRequest::ListChats { cursor } => (Collection::Chats, cursor),
        TeamsIc3ReadRequest::ReadMessages { conversation_id, thread_root_id, cursor } => {
            let chat = ChatId::new(conversation_id)?;
            let collection = match thread_root_id {
                Some(root) => Collection::ThreadHistory(chat, MessageId::new(root)?),
                None => Collection::History(chat),
            };
            (collection, cursor)
        }
    };
    // Never move a JavaScript class reference onto Tokio.
    let cursor = read.state.cursor(&collection, cursor.as_deref())?;
    let state = read.state.clone();
    Ok(dispatch(Owner::Read(read), async move {
        match collection {
            Collection::Chats => Ok(Output::Chats(state.chats(cursor.as_ref()).await?)),
            Collection::History(ref chat) => {
                let page = state.history(chat, cursor.as_ref()).await?;
                Ok(Output::Messages { chat: chat.clone(), collection, page })
            }
            Collection::ThreadHistory(ref chat, ref root) => {
                let page = state.thread_history(chat, root, cursor.as_ref()).await?;
                Ok(Output::Messages { chat: chat.clone(), collection, page })
            }
        }
    }))
}

/// Dispatch exactly one caller-authorized IC3 write. Credentials are transient and never persisted.
#[napi]
pub fn start_ic3_write(
    options: TeamsIc3WriteOptions,
    request: TeamsIc3WriteRequest,
) -> Result<NativeTeamsIc3Operation> {
    enum Write {
        Send(MessageTarget, MessageBody),
        React(ChatId, MessageId, ReactionKey),
    }
    // Validate targets on Node before dispatching any task.
    let request = match request {
        TeamsIc3WriteRequest::SendMessage { conversation_id, thread_root_id, content } => {
            Write::Send(
                MessageTarget {
                    conversation_id: ChatId::new(conversation_id).map_err(error)?,
                    thread_root_id: thread_root_id
                        .map(MessageId::new)
                        .transpose()
                        .map_err(error)?,
                },
                match content {
                    TeamsIc3Content::Text { value } => MessageBody::text(value),
                    TeamsIc3Content::Html { value } => MessageBody::html(value),
                },
            )
        }
        TeamsIc3WriteRequest::SetReaction { conversation_id, message_id, reaction } => {
            Write::React(
                ChatId::new(conversation_id).map_err(error)?,
                MessageId::new(message_id).map_err(error)?,
                ReactionKey::new(reaction).map_err(error)?,
            )
        }
    };
    let write = Arc::new(WriteOperation::new(options).map_err(error)?);
    let state = write.clone();
    Ok(dispatch(Owner::Write(write), async move {
        match request {
            Write::Send(target, body) => state
                .client
                .send_message(&target, body, &state.credential, &state.ctx)
                .await
                .map(|receipt| Output::Sent(receipt.message_id.as_str().to_owned())),
            Write::React(chat, message, reaction) => state
                .client
                .set_reaction(&chat, &message, &reaction, &state.credential, &state.ctx)
                .await
                .map(|_| Output::ReactionSet),
        }
    }))
}

fn uncertain(code: ErrorCode) -> teams::Error {
    let mut error = teams::Error::new(code);
    error.delivery = Delivery::Unknown;
    error
}

fn dispatch(
    owner: Owner,
    future: impl Future<Output = teams::Result<Output>> + Send + 'static,
) -> NativeTeamsIc3Operation {
    let (send, result) = oneshot::channel();
    let task = napi::bindgen_prelude::spawn(async move {
        let _ = send.send(future.await);
    });
    NativeTeamsIc3Operation { owner: Arc::new(owner), result: Mutex::new(Some(result)), task }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::SystemTime,
    };
    use teams::{
        auth::{AccessToken, Audience, TokenProvider},
        ic3::{Ic3Client, Region, WriteCredential},
        Account, OperationContext, TeamsClient, TenantId, UserId,
    };

    struct UnusedTokens;
    #[async_trait]
    impl TokenProvider for UnusedTokens {
        async fn acquire(&self, _: &Account, _: Audience, _: bool) -> teams::Result<AccessToken> {
            panic!("publication tests must not acquire credentials")
        }
    }

    fn read() -> (Arc<Lifetime>, ReadOperation) {
        let owner = Arc::new(Lifetime::default());
        let session = TeamsClient::builder(Arc::new(UnusedTokens))
            .build()
            .unwrap()
            .session(Account::new(TenantId::new("tenant").unwrap(), UserId::new("user").unwrap()));
        let ctx = owner.begin(Duration::from_secs(5)).unwrap();
        owner.publish(&ctx, session).unwrap();
        let read = ReadOperation::new(owner.clone(), Duration::from_secs(5)).unwrap();
        (owner, read)
    }

    fn write(timeout: Duration) -> Arc<WriteOperation> {
        Arc::new(WriteOperation {
            client: Ic3Client::new(Region::Americas).unwrap(),
            credential: WriteCredential {
                token: "synthetic".into(),
                expires_at: SystemTime::now() + Duration::from_secs(3600),
                sender: None,
                display_name: None,
            },
            ctx: OperationContext::with_timeout(timeout),
        })
    }

    async fn output(operation: &NativeTeamsIc3Operation) -> teams::Result<Output> {
        let result = operation.result.lock().unwrap().take().expect("observe only once");
        tokio::time::timeout(Duration::from_secs(2), result).await.unwrap().unwrap()
    }

    #[tokio::test]
    async fn dispatch_starts_before_observation_and_never_replays() {
        let executions = Arc::new(AtomicUsize::new(0));
        let count = executions.clone();
        let operation = dispatch(Owner::Write(write(Duration::from_secs(5))), async move {
            count.fetch_add(1, Ordering::SeqCst);
            Ok(Output::Sent("123".into()))
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while executions.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(matches!(operation.owner.publish(output(&operation).await.unwrap()).unwrap(),
            TeamsIc3Result::Sent { message_id } if message_id == "123"));
        assert!(operation.result.lock().unwrap().is_none());
        assert_eq!(executions.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn publication_rechecks_read_session_and_write_cancellation() {
        let (lifetime, read) = read();
        let operation = dispatch(Owner::Read(read), async {
            Ok(Output::Chats(Page { items: vec![], next: None, raw_count: 0 }))
        });
        let result = output(&operation).await.unwrap();
        lifetime.close();
        assert_eq!(operation.owner.publish(result).err().unwrap().code, ErrorCode::Closed);

        let operation = dispatch(Owner::Write(write(Duration::from_secs(5))), async {
            Ok(Output::ReactionSet)
        });
        let result = output(&operation).await.unwrap();
        operation.cancel();
        let failure = operation.owner.publish(result).err().unwrap();
        assert_eq!((failure.code, failure.delivery), (ErrorCode::Cancelled, Delivery::Unknown));

        let owner = Owner::Write(write(Duration::ZERO));
        let failure = owner.publish(Output::Sent("123".into())).err().unwrap();
        assert_eq!((failure.code, failure.delivery), (ErrorCode::Timeout, Delivery::Unknown));
    }

    #[tokio::test]
    async fn cancel_and_drop_leave_other_operations_and_the_read_session_usable() {
        let (lifetime, first_read) = read();
        let first = dispatch(Owner::Read(first_read), std::future::pending());
        let second_read = ReadOperation::new(lifetime.clone(), Duration::from_secs(5)).unwrap();
        let state = second_read.state.clone();
        let second = dispatch(Owner::Read(second_read), std::future::pending());
        first.cancel();
        assert!(state.check().is_ok());
        assert!(!lifetime.cancellation.is_cancelled());
        let task = first.task.abort_handle();
        drop(first);
        tokio::time::timeout(Duration::from_secs(2), async {
            while !task.is_finished() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert!(state.check().is_ok());
        drop(second);
        assert_eq!(state.check().err().unwrap().code, ErrorCode::Cancelled);
        assert!(!lifetime.cancellation.is_cancelled());
    }

    #[tokio::test]
    async fn failures_keep_delivery_status_and_retry_metadata() {
        let expected = teams::Error {
            code: ErrorCode::RateLimited,
            delivery: Delivery::Rejected,
            status: Some(429),
            retry_after: Some(Duration::from_secs(2)),
        };
        let failure = expected.clone();
        let operation =
            dispatch(Owner::Write(write(Duration::from_secs(5))), async move { Err(failure) });
        assert_eq!(output(&operation).await.err().unwrap(), expected);
    }
}
