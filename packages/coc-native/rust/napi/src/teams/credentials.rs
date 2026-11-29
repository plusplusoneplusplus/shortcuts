use async_trait::async_trait;
use napi::{
    bindgen_prelude::{Function, Promise},
    threadsafe_function::ThreadsafeFunction,
    Status,
};
use napi_derive::napi;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use teams::{
    auth::{AccessToken, Audience, TokenProvider},
    Account, ErrorCode, TenantId, UserId,
};

#[napi(object)]
pub struct TeamsIc3CredentialRequest {
    pub request_id: u32,
    pub purpose: String,
    pub force_refresh: bool,
}

/// Trusted provider metadata. Tokens remain transient; this is not JWT validation.
#[napi(object)]
pub struct TeamsIc3Credential {
    pub token: String,
    pub expires_at_ms: f64,
    pub tenant_id: String,
    pub user_id: String,
    pub display_name: Option<String>,
}
impl TeamsIc3Credential {
    pub(super) fn account(&self) -> teams::Result<Account> {
        Ok(Account::new(
            TenantId::new(self.tenant_id.to_ascii_lowercase())?,
            UserId::new(self.user_id.to_ascii_lowercase())?,
        ))
    }
    pub(super) fn expiry(&self) -> teams::Result<SystemTime> {
        let invalid = || teams::Error::new(ErrorCode::Authentication);
        if !self.expires_at_ms.is_finite()
            || self.expires_at_ms < 0.0
            || self.expires_at_ms > 8_640_000_000_000_000.0
        {
            return Err(invalid());
        }
        let expiry = UNIX_EPOCH
            .checked_add(Duration::from_millis(self.expires_at_ms as u64))
            .ok_or_else(invalid)?;
        if self.token.is_empty()
            || self.token.chars().any(|c| c.is_whitespace() || c.is_control())
            || expiry.duration_since(SystemTime::now()).unwrap_or_default()
                < Duration::from_secs(30)
        {
            return Err(invalid());
        }
        Ok(expiry)
    }
}

type Callback = ThreadsafeFunction<
    TeamsIc3CredentialRequest,
    Promise<TeamsIc3Credential>,
    TeamsIc3CredentialRequest,
    Status,
    false,
    true,
>;
pub(super) struct Provider(Callback);
tokio::task_local! { pub(super) static REQUEST_ID: u32; }
impl Provider {
    pub(super) fn new(
        callback: Function<'_, TeamsIc3CredentialRequest, Promise<TeamsIc3Credential>>,
    ) -> napi::Result<Self> {
        Ok(Self(
            callback
                .build_threadsafe_function()
                .callee_handled::<false>()
                .weak::<true>()
                .build()?,
        ))
    }
    pub(super) async fn get(
        &self,
        request_id: u32,
        write: bool,
        force_refresh: bool,
    ) -> teams::Result<TeamsIc3Credential> {
        let invalid = |_| teams::Error::new(ErrorCode::Authentication);
        let credential = self
            .0
            .call_async_catch(TeamsIc3CredentialRequest {
                request_id,
                purpose: if write { "write" } else { "read" }.into(),
                force_refresh,
            })
            .await
            .map_err(invalid)?
            .await
            .map_err(invalid)?;
        credential.expiry()?;
        Ok(credential)
    }
}
#[async_trait]
impl TokenProvider for Provider {
    async fn acquire(
        &self,
        account: &Account,
        audience: Audience,
        force_refresh: bool,
    ) -> teams::Result<AccessToken> {
        let id = REQUEST_ID
            .try_with(|id| *id)
            .map_err(|_| teams::Error::new(ErrorCode::Configuration))?;
        let credential = self.get(id, false, force_refresh).await?;
        if credential.account()? != *account {
            return Err(teams::Error::new(ErrorCode::Authentication));
        }
        Ok(AccessToken {
            account: account.clone(),
            audience,
            expires_at: credential.expiry()?,
            secret: credential.token,
        })
    }
}
