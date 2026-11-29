use napi::{bindgen_prelude::PromiseRaw, Env, Error, Result};
use napi_derive::napi;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use teams::{ic3::Region, CancellationToken, ErrorCode, OperationContext, Session, TeamsClient};

fn error(value: teams::Error) -> Error {
    Error::from_reason(format!(
        "[teams-sdk:{:?}:{:?}:{}:{}] Teams operation failed.",
        value.code,
        value.delivery,
        value.status.map(|status| status.to_string()).unwrap_or_default(),
        value.retry_after.map(|delay| delay.as_millis().to_string()).unwrap_or_default(),
    ))
}

#[napi(object)]
pub struct TeamsIc3SessionOptions {
    pub region: String,
    pub timeout_ms: Option<u32>,
}

#[napi(object)]
pub struct TeamsIc3Account {
    pub tenant_id: String,
    pub user_id: String,
}

impl TeamsIc3SessionOptions {
    fn validate(&self) -> teams::Result<Region> {
        let invalid = || teams::Error::new(ErrorCode::Configuration);
        if !(100..=30_000).contains(&self.timeout_ms.unwrap_or(30_000)) {
            return Err(invalid());
        }
        match self.region.as_str() {
            "amer" => Ok(Region::Americas),
            "emea" => Ok(Region::EuropeMiddleEastAfrica),
            "apac" => Ok(Region::AsiaPacific),
            _ => Err(invalid()),
        }
    }
    fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.unwrap_or(30_000) as u64)
    }
}

#[derive(Default)]
struct Lifetime {
    started: AtomicBool,
    cancellation: CancellationToken,
    session: Mutex<Option<Session>>,
    requests: Mutex<std::collections::HashMap<u32, CancellationToken>>,
}

impl Lifetime {
    fn check(&self, ctx: &OperationContext) -> teams::Result<()> {
        if self.cancellation.is_cancelled() {
            return Err(teams::Error::new(ErrorCode::Closed));
        }
        if tokio::time::Instant::now() >= ctx.deadline {
            return Err(teams::Error::new(ErrorCode::Timeout));
        }
        Ok(())
    }

    fn begin(&self, timeout: Duration) -> teams::Result<OperationContext> {
        let mut ctx = OperationContext::with_timeout(timeout);
        ctx.cancellation = self.cancellation.clone();
        self.check(&ctx)?;
        if self.started.swap(true, Ordering::AcqRel) {
            return Err(teams::Error::new(ErrorCode::InvalidTarget));
        }
        Ok(ctx)
    }

    fn publish(&self, ctx: &OperationContext, session: Session) -> teams::Result<TeamsIc3Account> {
        let mut current = self.session.lock().map_err(|_| {
            session.close();
            teams::Error::new(ErrorCode::Closed)
        })?;
        if let Err(failure) = self.check(ctx) {
            session.close();
            return Err(failure);
        }
        let account = session.account();
        let result = TeamsIc3Account {
            tenant_id: account.tenant.as_str().to_owned(),
            user_id: account.user.as_str().to_owned(),
        };
        *current = Some(session);
        Ok(result)
    }

    fn close(&self) {
        self.cancellation.cancel();
        for token in self.requests.lock().unwrap_or_else(|e| e.into_inner()).values() {
            token.cancel();
        }
        if let Some(session) = self.session.lock().unwrap_or_else(|e| e.into_inner()).take() {
            session.close();
        }
    }
}

/// Account-pinned IC3 access; connection alone does not establish live authorization.
#[napi]
pub struct NativeTeamsIc3Session {
    options: TeamsIc3SessionOptions,
    region: Region,
    lifetime: Arc<Lifetime>,
    credentials: Mutex<Option<Arc<credentials::Provider>>>,
}

impl NativeTeamsIc3Session {
    fn credentials(&self) -> Result<Arc<credentials::Provider>> {
        self.credentials
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .ok_or_else(|| error(teams::Error::new(ErrorCode::Closed)))
    }
}

#[napi]
impl NativeTeamsIc3Session {
    #[napi(constructor)]
    pub fn new(
        options: TeamsIc3SessionOptions,
        credentials: napi::bindgen_prelude::Function<
            '_,
            credentials::TeamsIc3CredentialRequest,
            napi::bindgen_prelude::Promise<credentials::TeamsIc3Credential>,
        >,
    ) -> Result<Self> {
        Ok(Self {
            region: options.validate().map_err(error)?,
            options,
            lifetime: Arc::default(),
            credentials: Mutex::new(Some(Arc::new(credentials::Provider::new(credentials)?))),
        })
    }

    /// Pins trusted provider metadata without making a Teams request.
    #[napi]
    pub fn connect(&self, credential: credentials::TeamsIc3Credential) -> Result<TeamsIc3Account> {
        let ctx = self.lifetime.begin(self.options.timeout()).map_err(error)?;
        credential.expiry().map_err(error)?;
        let account = credential.account().map_err(error)?;
        let session = TeamsClient::builder(self.credentials()?)
            .ic3_region(self.region)
            .build()
            .map_err(error)?
            .session(account);
        self.lifetime.publish(&ctx, session).map_err(error)
    }

    #[napi]
    pub fn dispose(&self) {
        self.lifetime.close();
        self.credentials.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    #[napi]
    pub fn request<'env>(
        &self,
        env: &'env Env,
        request_id: u32,
        request: operation::TeamsIc3Request,
        timeout_ms: Option<u32>,
    ) -> Result<PromiseRaw<'env, operation::TeamsIc3Result>> {
        operation::request(
            env,
            self.lifetime.clone(),
            self.credentials()?,
            self.region,
            timeout_ms.map(|ms| Duration::from_millis(ms as u64)).unwrap_or(self.options.timeout()),
            request_id,
            request,
        )
    }

    #[napi]
    pub fn cancel(&self, request_id: u32) {
        if let Some(token) =
            self.lifetime.requests.lock().unwrap_or_else(|e| e.into_inner()).get(&request_id)
        {
            token.cancel();
        }
    }
}

impl Drop for NativeTeamsIc3Session {
    fn drop(&mut self) {
        self.lifetime.close();
    }
}

#[cfg(test)]
mod tests;

mod reads;

mod credentials;

mod operation;
