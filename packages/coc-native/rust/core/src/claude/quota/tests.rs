use super::*;
use serde_json::json;

fn one(snapshots: Vec<(String, QuotaSnapshot)>) -> (String, QuotaSnapshot) {
    assert_eq!(snapshots.len(), 1);
    snapshots.into_iter().next().unwrap()
}

#[test]
fn rate_limit_percentages_and_fractions() {
    let (key, snap) = one(rate_limit_quota(&json!({
        "status": "allowed_warning", "rateLimitType": "seven_day_sonnet",
        "utilization": 86, "resetsAt": 1_780_000_000, "overageStatus": "allowed"
    })));
    assert_eq!(key, "seven_day_sonnet");
    assert_eq!(snap.used_requests, 86.0);
    assert!((snap.remaining_percentage - 0.14).abs() < 1e-9);
    assert!(snap.usage_allowed_with_exhausted_quota);
    assert_eq!(snap.reset_date.as_deref(), Some("2026-05-28T20:26:40.000Z"));
    let (_, fraction) =
        one(rate_limit_quota(&json!({ "utilization": 0.25, "resetsAt": 1_780_000_000_123_u64 })));
    assert_eq!(fraction.used_requests, 25.0);
    assert_eq!(fraction.reset_date.as_deref(), Some("2026-05-28T20:26:40.123Z"));
}

#[test]
fn rate_limit_without_numbers_and_over_the_cap() {
    let (key, rejected) =
        one(rate_limit_quota(&json!({ "status": "rejected", "rateLimitType": "  " })));
    assert_eq!(key, "claude");
    assert_eq!((rejected.used_requests, rejected.remaining_percentage), (100.0, 0.0));
    let (_, allowed) = one(rate_limit_quota(&json!({ "status": "allowed" })));
    assert_eq!((allowed.used_requests, allowed.remaining_percentage), (0.0, 1.0));
    let (_, over) =
        one(rate_limit_quota(&json!({ "utilization": 120, "surpassedThreshold": 0.5 })));
    assert_eq!((over.used_requests, over.overage, over.remaining_percentage), (100.0, 0.0, 0.0));
    let (_, threshold) =
        one(rate_limit_quota(&json!({ "surpassedThreshold": 0.905, "isUsingOverage": true })));
    assert_eq!(threshold.used_requests, 91.0);
    assert!(threshold.usage_allowed_with_exhausted_quota);
    let (_, no_reset) = one(rate_limit_quota(&json!({ "resetsAt": 0 })));
    assert_eq!(no_reset.reset_date, None);
}

#[test]
fn account_info_keys() {
    let key = |info| one(account_info_quota(&info)).0;
    assert_eq!(key(json!({ "subscriptionType": "pro" })), "pro");
    assert_eq!(key(json!({ "subscriptionType": " max ", "apiProvider": "vertex" })), "max");
    assert_eq!(key(json!({ "apiProvider": "vertex" })), "vertex");
    assert_eq!(key(json!({ "apiProvider": "firstParty" })), "subscription");
    assert_eq!(key(json!({ "subscriptionType": "   " })), "subscription");
    assert_eq!(key(json!({})), "subscription");
    let (_, snap) = one(account_info_quota(&json!({})));
    assert_eq!(snap, QuotaSnapshot::from_used(0.0, 1.0, false, None));
}

#[test]
fn oauth_usage_windows() {
    let snaps = oauth_usage_quota(&json!({
        "seven_day": { "utilization": 45, "resets_at": "2026-06-11T00:00:00.000Z" },
        "five_hour": { "utilization": 72.5, "resets_at": "" },
        "other": { "utilization": 10 }
    }));
    assert_eq!(
        snaps.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
        ["five_hour", "seven_day"]
    );
    assert_eq!(snaps[0].1.used_requests, 73.0);
    assert_eq!(snaps[0].1.reset_date, None);
    assert_eq!(snaps[1].1.reset_date.as_deref(), Some("2026-06-11T00:00:00.000Z"));
    let over = oauth_usage_quota(&json!({ "five_hour": { "utilization": 110 } }));
    assert_eq!(
        (over[0].1.used_requests, over[0].1.overage, over[0].1.remaining_percentage),
        (110.0, 10.0, 0.0)
    );
    assert!(oauth_usage_quota(
        &json!({ "five_hour": { "resets_at": "x" }, "seven_day": { "utilization": "n" } })
    )
    .is_empty());
    assert!(oauth_usage_quota(&json!({ "five_hour": 3 })).is_empty());
}
