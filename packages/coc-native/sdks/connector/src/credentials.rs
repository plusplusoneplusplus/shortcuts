//! Teams bearer-token claim checks. The token itself is opaque to CoC; only
//! the audience, expiry and the selected account are read here, and any doubt
//! fails closed.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
#[cfg(feature = "napi")]
use napi_derive::napi;
use serde_json::Value;

const IC3_RESOURCE: &str = "https://ic3.teams.office.com";
const GRAPH_AUDIENCES: [&str; 3] = [
    "https://graph.microsoft.com",
    "https://graph.microsoft.com/",
    "00000003-0000-0000-c000-000000000000",
];
const MARGIN_MS: f64 = 60_000.0;

fn claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value.is_object().then_some(value)
}

fn is_guid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&groups)
            .all(|(len, group)| group.len() == *len && group.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn guid_claim(claims: &Value, name: &str) -> Option<String> {
    claims
        .get(name)?
        .as_str()
        .filter(|value| is_guid(value))
        .map(str::to_owned)
}

/// Seconds-to-milliseconds expiry that is still valid past the margin.
fn expiry(claims: &Value, now_ms: f64) -> Option<f64> {
    let exp = claims.get("exp")?.as_f64().filter(|exp| exp.is_finite())? * 1000.0;
    (exp > now_ms + MARGIN_MS).then_some(exp)
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeIc3Claims {
    pub expires_at_ms: f64,
    pub object_id: Option<String>,
    pub tenant_id: Option<String>,
    pub display_name: Option<String>,
}

/// Claims of an IC3-audience token, or `None` when it is malformed, for another
/// audience, or about to expire.
#[cfg_attr(feature = "napi", napi)]
pub fn teams_ic3_claims(token: String, now_ms: f64) -> Option<NativeIc3Claims> {
    let claims = claims(&token)?;
    if claims.get("aud")?.as_str()? != IC3_RESOURCE {
        return None;
    }
    Some(NativeIc3Claims {
        expires_at_ms: expiry(&claims, now_ms)?,
        object_id: guid_claim(&claims, "oid"),
        tenant_id: guid_claim(&claims, "tid"),
        display_name: claims
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.trim().is_empty())
            .map(str::to_owned),
    })
}

#[cfg_attr(feature = "napi", napi(object))]
pub struct NativeGraphCheck {
    /// Set when the token is unusable; the text is safe to show.
    pub failure: Option<String>,
    pub expires_at_ms: f64,
}

fn rejected(message: &str) -> NativeGraphCheck {
    NativeGraphCheck {
        failure: Some(message.into()),
        expires_at_ms: 0.0,
    }
}

/// Checks a Graph token for the selected account and the scope the `purpose`
/// (`read` or `write`) needs.
#[cfg_attr(feature = "napi", napi)]
pub fn teams_graph_check(
    token: String,
    now_ms: f64,
    tenant_id: String,
    object_id: String,
    purpose: String,
) -> NativeGraphCheck {
    let Some(claims) = claims(&token) else {
        return rejected("Invalid Graph credential");
    };
    let audience = claims
        .get("aud")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let Some(expires_at_ms) =
        expiry(&claims, now_ms).filter(|_| GRAPH_AUDIENCES.contains(&audience))
    else {
        return rejected("Invalid Graph credential audience or expiry");
    };
    let same = |name: &str, want: &str| {
        claims
            .get(name)
            .and_then(Value::as_str)
            .is_some_and(|got| got.to_lowercase() == want.to_lowercase())
    };
    if !same("tid", &tenant_id) || !same("oid", &object_id) {
        return rejected(
            "Graph account identity mismatch; sign in with the selected messaging account and reconnect",
        );
    }
    let scopes: Vec<&str> = claims
        .get("scp")
        .and_then(Value::as_str)
        .map(|scp| scp.split_whitespace().collect())
        .unwrap_or_default();
    let has = |names: &[&str]| scopes.iter().any(|scope| names.contains(scope));
    if purpose == "read"
        && !has(&[
            "ChannelMessage.Read.All",
            "Group.Read.All",
            "Group.ReadWrite.All",
        ])
    {
        return rejected(
            "Graph channel reads require delegated ChannelMessage.Read.All consent, separately from ChannelMessage.Send. Request least-privilege ChannelMessage.Read.All for the Graph client, sign in on the server host with the selected account, then reconnect; Azure CLI sign-in alone does not grant consent",
        );
    }
    // Graph documents Group.ReadWrite.All compatibility for both channel posts and replies.
    if purpose != "read" && !has(&["ChannelMessage.Send", "Group.ReadWrite.All"]) {
        return rejected(
            "Graph outbound requires delegated ChannelMessage.Send or an existing Group.ReadWrite.All grant. Request least-privilege ChannelMessage.Send consent for new Entra public clients; backend selection or Azure CLI sign-in alone does not grant consent",
        );
    }
    NativeGraphCheck {
        failure: None,
        expires_at_ms,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "22222222-2222-4222-8222-222222222222";
    const TID: &str = "11111111-1111-4111-8111-111111111111";
    const NOW: f64 = 1_000_000.0;

    fn token(claims: Value) -> String {
        format!("h.{}.s", URL_SAFE_NO_PAD.encode(claims.to_string()))
    }

    fn graph(scp: &str, purpose: &str, exp: f64) -> NativeGraphCheck {
        let token = token(serde_json::json!({
            "aud": "https://graph.microsoft.com", "tid": TID, "oid": OID, "scp": scp, "exp": exp,
        }));
        teams_graph_check(token, NOW, TID.to_uppercase(), OID.into(), purpose.into())
    }

    #[test]
    fn ic3_claims_need_audience_and_unexpired_token() {
        let good = token(serde_json::json!({
            "aud": IC3_RESOURCE, "exp": 5000, "oid": OID, "tid": "not-a-guid", "name": " Ada ",
        }));
        let claims = teams_ic3_claims(good, NOW).unwrap();
        assert_eq!(claims.expires_at_ms, 5_000_000.0);
        assert_eq!(claims.object_id.as_deref(), Some(OID));
        assert_eq!(claims.tenant_id, None);
        assert_eq!(claims.display_name.as_deref(), Some(" Ada "));
        let other = token(serde_json::json!({ "aud": "x", "exp": 5000 }));
        assert!(teams_ic3_claims(other, NOW).is_none());
        let soon = token(serde_json::json!({ "aud": IC3_RESOURCE, "exp": 1030 }));
        assert!(teams_ic3_claims(soon, NOW).is_none());
        assert!(teams_ic3_claims("garbage".into(), NOW).is_none());
    }

    #[test]
    fn graph_scopes_depend_on_purpose() {
        assert!(graph("ChannelMessage.Read.All", "read", 5000.0)
            .failure
            .is_none());
        assert!(graph("ChannelMessage.Send", "read", 5000.0)
            .failure
            .is_some());
        assert!(graph("ChannelMessage.Send", "write", 5000.0)
            .failure
            .is_none());
        assert!(graph("Group.ReadWrite.All", "write", 5000.0)
            .failure
            .is_none());
        assert!(graph("User.Read", "write", 5000.0).failure.is_some());
    }

    #[test]
    fn graph_rejects_wrong_account_and_stale_tokens() {
        assert!(graph("ChannelMessage.Send", "write", 1030.0)
            .failure
            .unwrap()
            .contains("audience or expiry"));
        let token = token(serde_json::json!({
            "aud": "https://graph.microsoft.com", "tid": TID, "oid": TID,
            "scp": "ChannelMessage.Send", "exp": 5000,
        }));
        let check = teams_graph_check(token, NOW, TID.into(), OID.into(), "write".into());
        assert!(check.failure.unwrap().contains("identity mismatch"));
    }
}
