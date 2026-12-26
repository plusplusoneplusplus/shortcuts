//! Microsoft's sign-in for any account (`/common`), with a code the person
//! types on another page. Addresses in the answers are Microsoft's own: CoC
//! checks them, and finds this server by replacing the host.

use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};

use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::signature::{KeyPair as _, RSA_PKCS1_SHA256};
use axum::http::Method;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{json, Value};

use super::{Answered, Call, Device, Grant, Reply, State, TOKEN_LIFE};

pub const HOST: &str = "https://login.microsoftonline.com";
/// Where the person types the code, after `/common`.
pub const CODE_PAGE: &str = "/oauth2/deviceauth";
/// All that an app can ask for here.
pub const SCOPES: [&str; 5] = [
    "openid",
    "profile",
    "offline_access",
    "https://graph.microsoft.com/User.Read",
    "https://graph.microsoft.com/Files.ReadWrite",
];
const KEY_ID: &str = "mock";
const CODE_LIFE: u64 = 900;

pub fn answer(state: &mut State, call: &Call, path: &str) -> Option<Reply> {
    let base = format!("{HOST}/common");
    let reply = match (&call.method, path) {
        (&Method::GET, "/v2.0/.well-known/openid-configuration") => {
            let known = json!({
                "issuer": format!("{HOST}/{{tenantid}}/v2.0"),
                "authorization_endpoint": format!("{base}/oauth2/v2.0/authorize"),
                "device_authorization_endpoint": format!("{base}/oauth2/v2.0/devicecode"),
                "token_endpoint": format!("{base}/oauth2/v2.0/token"),
                "jwks_uri": format!("{base}/discovery/v2.0/keys"),
            });
            Reply::json(200, &known)
        }
        (&Method::GET, "/discovery/v2.0/keys") => {
            // In DER, 9 bytes come before the modulus of a 2048-bit key.
            let modulus = &state.key.public_key().as_ref()[9..][..256];
            let key = json!({
                "kty": "RSA", "use": "sig", "kid": KEY_ID,
                "n": URL_SAFE_NO_PAD.encode(modulus), "e": "AQAB",
            });
            Reply::json(200, &json!({ "keys": [key] }))
        }
        (&Method::POST, "/oauth2/v2.0/devicecode") => begin(state, call.form()),
        (&Method::POST, "/oauth2/v2.0/token") => token(state, &call.form()),
        (_, CODE_PAGE) => return super::pages::code_page(state, call),
        _ => return None,
    };
    Some(reply)
}

fn begin(state: &mut State, mut form: HashMap<String, String>) -> Reply {
    let (client, scope) = (form.remove("client_id"), form.remove("scope").unwrap_or_default());
    let Some(client) = client.filter(|client| uuid::Uuid::try_parse(client).is_ok()) else {
        return refused("unauthorized_client");
    };
    if scope.is_empty() || !scope.split(' ').all(|one| SCOPES.contains(&one)) {
        return refused("invalid_scope");
    }
    let device_code = format!("device-{}", uuid::Uuid::new_v4());
    let user_code = uuid::Uuid::new_v4().simple().to_string()[..8].to_uppercase();
    let device = Device { user_code: user_code.clone(), client, scope, answered: Answered::NotYet };
    state.devices.insert(device_code.clone(), device);
    let begun = json!({
        "device_code": device_code,
        "user_code": user_code,
        "verification_uri": format!("{HOST}/common{CODE_PAGE}"),
        "expires_in": CODE_LIFE,
        "interval": 1,
    });
    Reply::json(200, &begun)
}

fn token(state: &mut State, form: &HashMap<String, String>) -> Reply {
    let field = |name| form.get(name).map(String::as_str).unwrap_or_default();
    let grant = match field("grant_type") {
        "urn:ietf:params:oauth:grant-type:device_code" => {
            let code = field("device_code");
            let Some(device) = state.devices.get(code) else {
                return refused("bad_verification_code");
            };
            let who = match device.answered {
                Answered::NotYet => return refused("authorization_pending"),
                Answered::No => return refused("authorization_declined"),
                Answered::By(who) => who,
            };
            let grant = Grant { who, client: device.client.clone(), scope: device.scope.clone() };
            state.devices.remove(code);
            grant
        }
        "refresh_token" => match state.refresh.remove(field("refresh_token")) {
            Some(grant) => grant,
            None => return refused("invalid_grant"),
        },
        _ => return refused("unsupported_grant_type"),
    };
    if grant.client != field("client_id") {
        return refused("invalid_client");
    }
    let refresh = format!("refresh-{}", uuid::Uuid::new_v4());
    state.refresh.insert(refresh.clone(), grant.clone());
    let Some(id_token) = id_token(state, &grant) else { return refused("server_error") };
    let answer = json!({
        "token_type": "Bearer",
        "access_token": state.grant_access(&grant),
        "expires_in": TOKEN_LIFE.as_secs(),
        "refresh_token": refresh,
        "scope": grant.scope,
        "id_token": id_token,
    });
    Reply::json(200, &answer)
}

fn refused(error: &str) -> Reply {
    Reply::json(400, &json!({ "error": error, "error_description": "The mock refused this" }))
}

fn id_token(state: &State, grant: &Grant) -> Option<String> {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    let who = grant.who;
    let claims = json!({
        "iss": format!("{HOST}/{}/v2.0", who.tenant),
        "aud": grant.client,
        "oid": who.object_id,
        "tid": who.tenant,
        "name": who.name,
        "preferred_username": who.login,
        "iat": now,
        "nbf": now,
        "exp": now + TOKEN_LIFE.as_secs(),
    });
    let part = |value: Value| URL_SAFE_NO_PAD.encode(value.to_string());
    let header = json!({ "typ": "JWT", "alg": "RS256", "kid": KEY_ID });
    let text = format!("{}.{}", part(header), part(claims));
    let mut signature = vec![0; state.key.public_modulus_len()];
    let random = SystemRandom::new();
    state.key.sign(&RSA_PKCS1_SHA256, &random, text.as_bytes(), &mut signature).ok()?;
    Some(format!("{text}.{}", URL_SAFE_NO_PAD.encode(signature)))
}
