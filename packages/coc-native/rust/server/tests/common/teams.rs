//! A made-up sign-in for messaging-sdk's mock Teams server.

use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use coc_server::teams_chats::client::TokenSource;
use serde_json::json;

pub const ME: &str = "00000000-0000-0000-0000-000000000001";
pub const ANN: &str = "00000000-0000-0000-0000-0000000000aa";

/// The Azure CLI's sign-in: the user id.
pub struct SignIn(pub Mutex<&'static str>);

#[async_trait]
impl TokenSource for SignIn {
    async fn token(&self, _: bool) -> Option<String> {
        let expires = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() + 3600;
        let claims = json!({
            "aud": "https://ic3.teams.office.com", "exp": expires, "oid": *self.0.lock().unwrap(),
            "tid": "00000000-0000-0000-0000-000000000010", "name": "Fixture",
        });
        Some(format!("header.{}.signature", BASE64_URL_SAFE_NO_PAD.encode(claims.to_string())))
    }
}
