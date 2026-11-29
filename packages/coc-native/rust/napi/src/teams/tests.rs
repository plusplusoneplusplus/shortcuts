use super::*;
use async_trait::async_trait;
use teams::{
    auth::{AccessToken, Audience, TokenProvider},
    Account, Delivery, TenantId, UserId,
};

struct UnusedTokens;
#[async_trait]
impl TokenProvider for UnusedTokens {
    async fn acquire(&self, _: &Account, _: Audience, _: bool) -> teams::Result<AccessToken> {
        panic!("lifecycle tests must not acquire credentials")
    }
}

fn session() -> Session {
    TeamsClient::builder(Arc::new(UnusedTokens))
        .ic3_region(Region::Americas)
        .build()
        .unwrap()
        .session(Account::new(
            TenantId::new("fixture-tenant").unwrap(),
            UserId::new("fixture-user").unwrap(),
        ))
}

fn options(region: &str, timeout_ms: Option<u32>) -> TeamsIc3SessionOptions {
    TeamsIc3SessionOptions { region: region.into(), timeout_ms }
}

#[test]
fn configuration_requires_region_and_bounded_deadline() {
    for region in ["amer", "emea", "apac"] {
        assert!(options(region, None).validate().is_ok());
    }
    for region in ["", "auto", "AMER", " amer", "https://fixture.example"] {
        assert_eq!(options(region, None).validate().err().unwrap().code, ErrorCode::Configuration);
    }
    for timeout in [0, 99, 30_001, u32::MAX] {
        assert_eq!(
            options("amer", Some(timeout)).validate().err().unwrap().code,
            ErrorCode::Configuration
        );
    }
    for timeout in [100, 30_000] {
        assert!(options("amer", Some(timeout)).validate().is_ok());
    }
}

#[test]
fn initialization_is_one_shot_even_when_it_fails() {
    let lifetime = Lifetime::default();
    lifetime.begin(Duration::from_secs(1)).unwrap();
    assert_eq!(
        lifetime.begin(Duration::from_secs(1)).err().unwrap().code,
        ErrorCode::InvalidTarget
    );
    lifetime.close();
    assert_eq!(lifetime.begin(Duration::from_secs(1)).err().unwrap().code, ErrorCode::Closed);
}

#[test]
fn publication_checks_close_and_disposal_releases_pinned_session() {
    let lifetime = Lifetime::default();
    let ctx = lifetime.begin(Duration::from_secs(1)).unwrap();
    let candidate = session();
    let account = lifetime.publish(&ctx, candidate.clone()).unwrap();
    assert_eq!(account.tenant_id, "fixture-tenant");
    assert_eq!(account.user_id, "fixture-user");
    lifetime.close();
    lifetime.close();
    assert!(candidate.is_closed());
    assert!(lifetime.session.lock().unwrap().is_none());
    let late = session();
    assert_eq!(lifetime.publish(&ctx, late.clone()).err().unwrap().code, ErrorCode::Closed);
    assert!(late.is_closed());
    assert!(lifetime.session.lock().unwrap().is_none());
}

#[test]
fn diagnostics_preserve_only_safe_error_fields() {
    let mut failure = teams::Error::new(ErrorCode::RateLimited);
    failure.delivery = Delivery::Rejected;
    failure.status = Some(429);
    failure.retry_after = Some(Duration::from_secs(2));
    assert_eq!(
        error(failure).reason,
        "[teams-sdk:RateLimited:Rejected:429:2000] Teams operation failed."
    );
}
