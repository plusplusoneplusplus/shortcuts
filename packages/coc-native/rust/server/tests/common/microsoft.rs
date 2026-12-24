//! A made-up Microsoft sign-in page, and the credential store it ends in.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use auth::microsoft::{Dependencies, HttpResponse, HttpTransport, ProcessCliRunner};
use auth::{CredentialStore, Secret, SystemClock};
use aws_lc_rs::rand::SystemRandom;
use aws_lc_rs::rsa::{KeyPair, KeySize};
use aws_lc_rs::signature::{KeyPair as _, RSA_PKCS1_SHA256};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use reqwest::Url;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::graph::TENANT;

/// The stored credentials.
#[derive(Default)]
pub struct Store(pub Mutex<HashMap<String, Secret>>);

impl CredentialStore for Store {
    fn read(&self, key: &str) -> auth::Result<Option<Secret>> {
        Ok(self.0.lock().unwrap().get(key).cloned())
    }
    fn write(&self, key: &str, value: &Secret) -> auth::Result<()> {
        self.0.lock().unwrap().insert(key.to_owned(), value.clone());
        Ok(())
    }
    fn delete(&self, key: &str) -> auth::Result<()> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

pub struct Microsoft {
    pub store: Arc<Store>,
    key: KeyPair,
    /// Who signs in, and the nonce and app of the page that was opened.
    signing_in: Mutex<Value>,
}

impl Microsoft {
    pub fn new() -> Arc<Self> {
        let key = KeyPair::generate(KeySize::Rsa2048).unwrap();
        Arc::new(Self { store: Arc::default(), key, signing_in: Mutex::default() })
    }

    pub fn dependencies(self: &Arc<Self>) -> Arc<Dependencies> {
        Arc::new(Dependencies {
            clock: Arc::new(SystemClock),
            store: self.store.clone(),
            http: Arc::new(Page(self.clone())),
            cli: Arc::new(ProcessCliRunner::default()),
        })
    }

    /// `user` signs in on the page at `address`, and the browser goes back.
    pub async fn sign_in(&self, address: &str, user: &str) {
        let page: HashMap<String, String> =
            Url::parse(address).unwrap().query_pairs().into_owned().collect();
        *self.signing_in.lock().unwrap() =
            json!({ "oid": user, "nonce": page["nonce"], "aud": page["client_id"] });
        let back = Url::parse(&page["redirect_uri"]).unwrap();
        let mut stream =
            tokio::net::TcpStream::connect(("127.0.0.1", back.port().unwrap())).await.unwrap();
        let request = format!("GET /?code=c&state={} HTTP/1.1\r\n\r\n", page["state"]);
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).await.unwrap();
        assert!(answer.contains("200 OK"), "{answer}");
    }

    fn id_token(&self) -> String {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs();
        let mut claims = self.signing_in.lock().unwrap().clone();
        claims["iss"] = format!("https://login.microsoftonline.com/{TENANT}/v2.0").into();
        claims["tid"] = TENANT.into();
        (claims["iat"], claims["exp"]) = (now.into(), (now + 3600).into());
        let part = |value: Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let text = format!("{}.{}", part(json!({ "alg": "RS256", "kid": "k" })), part(claims));
        let mut signature = vec![0; self.key.public_modulus_len()];
        let random = SystemRandom::new();
        self.key.sign(&RSA_PKCS1_SHA256, &random, text.as_bytes(), &mut signature).unwrap();
        format!("{text}.{}", URL_SAFE_NO_PAD.encode(signature))
    }
}

struct Page(Arc<Microsoft>);

#[async_trait]
impl HttpTransport for Page {
    async fn request(
        &self,
        url: &str,
        form: Option<&[(String, String)]>,
    ) -> auth::Result<HttpResponse> {
        let base = format!("https://login.microsoftonline.com/{TENANT}");
        let body = if url.ends_with("openid-configuration") {
            json!({
                "issuer": format!("{base}/v2.0"),
                "authorization_endpoint": format!("{base}/oauth2/v2.0/authorize"),
                "token_endpoint": format!("{base}/oauth2/v2.0/token"),
                "jwks_uri": "https://login.microsoftonline.com/common/discovery/v2.0/keys",
            })
        } else if url.ends_with("/keys") {
            // In DER, 9 bytes come before the modulus.
            let modulus = &self.0.key.public_key().as_ref()[9..][..256];
            json!({ "keys": [{
                "kty": "RSA", "use": "sig", "kid": "k",
                "n": URL_SAFE_NO_PAD.encode(modulus), "e": "AQAB",
            }] })
        } else {
            let scope = &form.unwrap().iter().find(|(name, _)| name == "scope").unwrap().1;
            json!({
                "access_token": "token", "token_type": "Bearer", "expires_in": 3600,
                "refresh_token": "refresh", "scope": scope, "id_token": self.0.id_token(),
            })
        };
        Ok(HttpResponse { status: 200, body: Secret::new(body.to_string()) })
    }
}
