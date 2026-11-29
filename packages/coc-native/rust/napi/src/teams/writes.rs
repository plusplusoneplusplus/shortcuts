use napi_derive::napi;
use std::time::{Duration, UNIX_EPOCH};
use teams::{
    ic3::{Ic3Client, Region, WriteCredential},
    ErrorCode, OperationContext, UserId,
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

pub(super) struct WriteOperation {
    pub(super) client: Ic3Client,
    pub(super) credential: WriteCredential,
    pub(super) ctx: OperationContext,
}
impl WriteOperation {
    pub(super) fn new(options: TeamsIc3WriteOptions) -> teams::Result<Self> {
        let invalid = || teams::Error::new(ErrorCode::Configuration);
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
            sender: options.user_id.map(UserId::new).transpose()?,
            display_name: options.display_name,
        };
        Ok(Self {
            client: Ic3Client::new(region)?,
            credential,
            ctx: OperationContext::with_timeout(Duration::from_millis(timeout as u64)),
        })
    }

    pub(super) fn cancel(&self) {
        self.ctx.cancellation.cancel();
    }
}
impl Drop for WriteOperation {
    fn drop(&mut self) {
        self.cancel();
    }
}
