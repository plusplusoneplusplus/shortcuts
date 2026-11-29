use super::error;
use napi::{bindgen_prelude::PromiseRaw, Env, Result};
use napi_derive::napi;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, UNIX_EPOCH},
};
use teams::{
    ic3::{Ic3Client, MessageTarget, ReactionKey, Region, WriteCredential},
    ChatId, ErrorCode, MessageBody, MessageId, OperationContext, UserId,
};

/// Trusted caller-owned credential metadata, not a JWT validation API. Never persisted.
#[napi(object)]
pub struct TeamsIc3WriteOptions {
    pub region: String,
    pub token: String,
    pub expires_at_ms: f64,
    pub user_id: Option<String>,
    pub display_name: Option<String>,
    pub timeout_ms: Option<u32>,
}

struct State {
    client: Ic3Client,
    credential: WriteCredential,
    ctx: OperationContext,
    started: AtomicBool,
}
impl State {
    fn begin(&self) -> teams::Result<()> {
        if self.started.swap(true, Ordering::AcqRel) {
            return Err(teams::Error::new(ErrorCode::InvalidTarget));
        }
        Ok(())
    }
}

/// One explicit IC3 write per handle. Cancellation never disposes another request.
#[napi]
pub struct NativeTeamsIc3Write {
    state: Arc<State>,
}
#[napi]
impl NativeTeamsIc3Write {
    #[napi(constructor)]
    pub fn new(options: TeamsIc3WriteOptions) -> Result<Self> {
        let invalid = || error(teams::Error::new(ErrorCode::Configuration));
        let region = match options.region.as_str() {
            "amer" => Region::Americas,
            "emea" => Region::EuropeMiddleEastAfrica,
            "apac" => Region::AsiaPacific,
            _ => return Err(invalid()),
        };
        let timeout = options.timeout_ms.unwrap_or(10_000);
        if !(100..=300_000).contains(&timeout)
            || !options.expires_at_ms.is_finite()
            || options.expires_at_ms < 0.0
            || options.expires_at_ms > 8_640_000_000_000_000.0
        {
            return Err(invalid());
        }
        let credential = WriteCredential {
            token: options.token,
            expires_at: UNIX_EPOCH
                .checked_add(Duration::from_millis(options.expires_at_ms as u64))
                .ok_or_else(invalid)?,
            sender: options.user_id.map(UserId::new).transpose().map_err(error)?,
            display_name: options.display_name,
        };
        Ok(Self {
            state: Arc::new(State {
                client: Ic3Client::new(region).map_err(error)?,
                credential,
                ctx: OperationContext::with_timeout(Duration::from_millis(timeout as u64)),
                started: AtomicBool::new(false),
            }),
        })
    }

    #[napi]
    pub fn send_message<'env>(
        &self,
        env: &'env Env,
        conversation_id: String,
        thread_root_id: Option<String>,
        content: String,
        content_type: String,
    ) -> Result<PromiseRaw<'env, String>> {
        self.state.begin().map_err(error)?;
        let target = MessageTarget {
            conversation_id: ChatId::new(conversation_id).map_err(error)?,
            thread_root_id: thread_root_id.map(MessageId::new).transpose().map_err(error)?,
        };
        let body = match content_type.as_str() {
            "text" => MessageBody::text(content),
            "html" => MessageBody::html(content),
            _ => return Err(error(teams::Error::new(ErrorCode::InvalidTarget))),
        };
        let state = self.state.clone();
        env.spawn_future(async move {
            state
                .client
                .send_message(&target, body, &state.credential, &state.ctx)
                .await
                .map(|receipt| receipt.message_id.as_str().to_owned())
                .map_err(error)
        })
    }

    #[napi]
    pub fn set_reaction<'env>(
        &self,
        env: &'env Env,
        conversation_id: String,
        message_id: String,
        reaction: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.state.begin().map_err(error)?;
        let conversation = ChatId::new(conversation_id).map_err(error)?;
        let message = MessageId::new(message_id).map_err(error)?;
        let reaction = ReactionKey::new(reaction).map_err(error)?;
        let state = self.state.clone();
        env.spawn_future(async move {
            state
                .client
                .set_reaction(&conversation, &message, &reaction, &state.credential, &state.ctx)
                .await
                .map_err(error)
        })
    }

    #[napi]
    pub fn cancel(&self) {
        self.state.ctx.cancellation.cancel();
    }
}
impl Drop for NativeTeamsIc3Write {
    fn drop(&mut self) {
        self.state.ctx.cancellation.cancel();
    }
}
