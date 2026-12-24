//! The connected account of a repo and its token, read by the front itself. A
//! stand-in Node server answers which repo a folder is; the token store is the
//! file one in a temporary folder.

use std::path::Path;
use std::sync::{Arc, Mutex};

use auth::github::{GitHubToken, GitHubTokenStore, GitHubTokenStoreOptions};
use auth::Secret;
use base64::Engine;
use coc_native_core::github::{GitHubClient, GitHubClientOptions, Json};
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::token::{AccessToken, AdoCliAccount};
use coc_native_core::providers::ProviderError;
use coc_server::credentials::{read_accounts, AccountScope, CredentialError, Credentials};
use coc_server::rpc::Upstream;
use hyper::header::HeaderValue;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// Answers every request with `result`; keeps the requests' text.
async fn node(status: &str, answer: Value) -> (Upstream, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (record, body) = (seen.clone(), answer.to_string());
    let reply = format!(
        "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut text = Vec::new();
            let mut chunk = [0; 4096];
            // The body is one small JSON object, the last thing sent.
            while !text.ends_with(b"}") {
                match stream.read(&mut chunk).await {
                    Ok(n) if n > 0 => text.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
            }
            record.lock().unwrap().push(String::from_utf8_lossy(&text).into_owned());
            let _ = stream.write_all(reply.as_bytes()).await;
        }
    });
    (Upstream { addr, secret: HeaderValue::from_static("front-secret") }, seen)
}

struct Fixture {
    dir: tempfile::TempDir,
}

impl Fixture {
    fn new(accounts: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut locks = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut locks, 0o700);
        locks.create(dir.path().join("locks")).unwrap();
        std::fs::write(dir.path().join("accounts.json"), accounts).unwrap();
        Self { dir }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Saves a token as the Node server does.
    async fn save(&self, id: &str, token: &str) {
        let store = GitHubTokenStore::new(GitHubTokenStoreOptions {
            namespace: "test".into(),
            file: self.path().join("secrets.json"),
            coordination_dir: self.path().join("locks"),
            os_store: false,
        })
        .unwrap();
        let token = GitHubToken::plain("github.com", Secret::new(token.into())).unwrap();
        store.save(id, &token).await.unwrap();
    }

    fn answer(&self, context: Value) -> Value {
        json!({ "result": {
            "dataDir": self.path(),
            "tokenStore": {
                "namespace": "test",
                "file": self.path().join("secrets.json"),
                "coordinationDirectory": self.path().join("locks"),
                "osStore": false,
            },
            "context": context,
        } })
    }

    async fn env(&self, tokens: &Credentials, context: Value) -> Outcome {
        let (node, _) = node("200 OK", self.answer(context)).await;
        tokens.git_env_for_root(&node, "/repo").await
    }
}

type Outcome = Result<Vec<(String, String)>, CredentialError>;

fn header(outcome: Outcome) -> String {
    let env = outcome.unwrap();
    assert_eq!(env[0], ("GIT_CONFIG_COUNT".into(), "1".into()));
    env[2].1.clone()
}

fn basic(token: &str) -> String {
    let pair = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
    format!("Authorization: Basic {pair}")
}

const GITHUB: &str = r#"{"version":1,
    "accounts":[
        {"id":"github:github.com:me","provider":"github","host":"github.com","login":"me","source":"pat","addedAt":"2026-01-01T00:00:00Z"},
        {"id":"github:github.com:work","provider":"github","host":"github.com","login":"work","source":"oauth","addedAt":"2026-01-01T00:00:00Z"}],
    "defaults":{"github.com":"me"},
    "bindings":[{"scope":"repo","key":"ws-1","host":"github.com","login":"work"}]}"#;

fn github(repo_id: Option<&str>) -> Value {
    json!({ "remoteUrl": "https://github.com/acme/app.git", "repoId": repo_id })
}

#[tokio::test]
async fn picks_the_account_and_reads_its_token_from_the_shared_store() {
    let fixture = Fixture::new(GITHUB);
    fixture.save("github:github.com:me", "ghp_mine").await;
    fixture.save("github:github.com:work", "gho_work").await;
    let tokens = Credentials::default();

    let (server, seen) = node("200 OK", fixture.answer(github(Some("ws-1")))).await;
    let env = tokens.git_env_for_root(&server, "/repo \"x\"").await;
    assert_eq!(env.as_ref().unwrap()[1].1, "http.https://github.com/.extraheader");
    assert_eq!(header(env), basic("gho_work"));
    // Node was asked for the folder, with the front's secret and naming no client.
    let request = seen.lock().unwrap().join("");
    assert!(request.starts_with("POST /__coc_internal/v1/query/account-context "), "{request}");
    assert!(request.contains("x-coc-front: front-secret"), "{request}");
    assert!(!request.to_lowercase().contains("x-forwarded-for"), "{request}");
    assert!(request.ends_with(r#"{"root":"/repo \"x\""}"#), "{request}");

    assert_eq!(header(fixture.env(&tokens, github(None)).await), basic("ghp_mine"));
    // A token saved again is used at once.
    fixture.save("github:github.com:me", "ghp_new").await;
    assert_eq!(header(fixture.env(&tokens, github(None)).await), basic("ghp_new"));
    // The header is for https remotes only.
    let ssh = json!({ "remoteUrl": "git@github.com:acme/app.git" });
    assert_eq!(fixture.env(&tokens, ssh).await, Ok(vec![]));
}

#[tokio::test]
async fn no_account_is_not_an_error() {
    let fixture = Fixture::new(GITHUB);
    let tokens = Credentials::default();
    assert_eq!(fixture.env(&tokens, Value::Null).await, Ok(vec![]));
    let elsewhere = json!({ "remoteUrl": "https://git.example.test/a/b" });
    assert_eq!(fixture.env(&tokens, elsewhere).await, Ok(vec![]));
}

#[tokio::test]
async fn a_chosen_account_without_a_token_fails_and_no_other_is_tried() {
    let fixture = Fixture::new(GITHUB);
    fixture.save("github:github.com:me", "ghp_mine").await;
    let tokens = Credentials::default();
    let error = fixture.env(&tokens, github(Some("ws-1"))).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "This repo uses the github.com account \"work\" (its token is missing or has ended), which is not signed in on this server. Sign in under Settings > Accounts."
    );

    let gone = Fixture::new(r#"{"defaults":{"github.com":"gone"}}"#);
    let error = gone.env(&tokens, github(None)).await.unwrap_err();
    assert_eq!(
        error,
        CredentialError::NotSignedIn {
            host: "github.com".into(),
            login: "gone".into(),
            reason: "default".into()
        }
    );
}

#[tokio::test]
async fn a_damaged_accounts_file_fails_and_stays_as_it_is() {
    let fixture = Fixture::new(r#"{"accounts":[{"id":"#);
    fixture.save("github:github.com:me", "ghp_mine").await;
    let error = fixture.env(&Credentials::default(), github(None)).await.unwrap_err();
    assert!(error.to_string().starts_with("accounts.json in CoC's data folder is damaged."));
    let left = std::fs::read_to_string(fixture.path().join("accounts.json")).unwrap();
    assert_eq!(left, r#"{"accounts":[{"id":"#);
}

#[tokio::test]
async fn azure_devops_asks_for_exactly_the_chosen_account() {
    let ado = |tenant: &str| {
        Fixture::new(&format!(
            r#"{{"accounts":[{{"id":"a","provider":"ado","host":"dev.azure.com","login":"alice@contoso.test"{tenant},"source":"azure-cli","addedAt":""}}],"defaults":{{"dev.azure.com":"alice@contoso.test"}}}}"#
        ))
    };
    let asked = Arc::new(Mutex::new(Vec::new()));
    let record = asked.clone();
    let tokens = Credentials::with_ado_tokens(Arc::new(move |request| {
        record.lock().unwrap().push(request.account.clone());
        Box::pin(async move {
            let account = request.account.ok_or_else(|| ProviderError::other("no account"))?;
            Ok(AccessToken {
                access_token: "azure-token".into(),
                expires_at: i64::MAX,
                account_id: account.upn,
            })
        })
    }));
    let context = json!({ "remoteUrl": "https://dev.azure.com/contoso/p/_git/r" });

    let fixture = ado(r#","tenant":"t-1","subscription":"s-1""#);
    let env = fixture.env(&tokens, context.clone()).await;
    assert_eq!(header(env), "Authorization: Bearer azure-token");
    let account = AdoCliAccount {
        upn: "alice@contoso.test".into(),
        tenant: "t-1".into(),
        subscription: "s-1".into(),
    };
    assert_eq!(*asked.lock().unwrap(), vec![Some(account)]);

    // Without a tenant `az` would answer for whichever account is active.
    let incomplete = ado("");
    let error = incomplete.env(&tokens, context).await.unwrap_err();
    assert!(matches!(error, CredentialError::NotSignedIn { .. }), "{error}");
    let accounts = read_accounts(incomplete.path()).await.unwrap();
    let error = tokens.ado_token(incomplete.path(), accounts.accounts.first()).await.err().unwrap();
    assert!(matches!(error, CredentialError::NotSignedIn { .. }), "{error}");
    assert_eq!(asked.lock().unwrap().len(), 1);
    // Only a remote that no account is picked for may ask for that one.
    assert!(tokens.ado_token(incomplete.path(), None).await.is_err());
    assert_eq!(asked.lock().unwrap()[1..], [None]);
}

#[tokio::test]
async fn fails_when_node_does_not_say_which_account() {
    let tokens = Credentials::default();
    let refused = json!({ "error": { "code": "internal", "message": "the call failed" } });
    let (server, _) = node("500 Internal Server Error", refused).await;
    let error = tokens.git_env_for_root(&server, "/repo").await.unwrap_err();
    assert!(matches!(error, CredentialError::Failed(_)), "{error}");

    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    let gone = Upstream { addr, secret: HeaderValue::from_static("front-secret") };
    assert_eq!(tokens.git_env_for_root(&gone, "/repo").await, Err(CredentialError::Unavailable));
}

/// The host, login and token for API requests about `remote_url`.
async fn api(
    fixture: &Fixture,
    remote_url: &str,
    repo_id: Option<&str>,
) -> Result<Option<(String, Option<String>, String)>, CredentialError> {
    let scope: AccountScope =
        serde_json::from_value(fixture.answer(Value::Null)["result"].take()).unwrap();
    let context = AccountContext {
        remote_url: remote_url.into(),
        repo_id: repo_id.map(Into::into),
        ..Default::default()
    };
    let found = Credentials::default().github(&scope, &context).await?;
    Ok(found.map(|found| (found.host, found.login, found.token.expose().to_owned())))
}

const APP: &str = "https://github.com/acme/app.git";

#[tokio::test]
async fn the_old_token_stands_in_only_when_no_account_is_picked() {
    let old = |fixture: Fixture, token: &str| {
        let text = json!({ "providers": { "github": { "token": token } } }).to_string();
        std::fs::write(fixture.path().join("providers.json"), text).unwrap();
        fixture
    };
    let found = |login: Option<&str>, token: &str| {
        Ok(Some(("github.com".to_owned(), login.map(str::to_owned), token.to_owned())))
    };

    let none = old(Fixture::new("{}"), "ghp_old");
    for remote in [APP, "git@GitHub.com:acme/app.git"] {
        assert_eq!(api(&none, remote, None).await, found(None, "ghp_old"), "{remote}");
    }
    for remote in
        ["https://ghe.example.test/a/b", "https://dev.azure.com/contoso/p/_git/r", "", "/srv/repo"]
    {
        assert_eq!(api(&none, remote, None).await, Ok(None), "{remote}");
    }
    // It is read again each time, and Git commands never get it.
    let none = old(none, "ghp_newer");
    assert_eq!(api(&none, APP, None).await, found(None, "ghp_newer"));
    assert_eq!(none.env(&Credentials::default(), github(None)).await, Ok(vec![]));
    std::fs::remove_file(none.path().join("providers.json")).unwrap();
    assert_eq!(api(&none, APP, None).await, Ok(None));

    // A picked account comes first, and without a token it is an error.
    let connected = old(Fixture::new(GITHUB), "ghp_old");
    connected.save("github:github.com:me", "ghp_mine").await;
    assert_eq!(api(&connected, APP, None).await, found(Some("me"), "ghp_mine"));
    let error = api(&connected, APP, Some("ws-1")).await.unwrap_err();
    assert!(matches!(error, CredentialError::NotSignedIn { ref login, .. } if login == "work"));

    let gone = old(Fixture::new(r#"{"defaults":{"github.com":"gone"}}"#), "ghp_old");
    let error = api(&gone, APP, None).await.unwrap_err();
    assert!(matches!(error, CredentialError::NotSignedIn { .. }), "{error}");

    let damaged = old(Fixture::new(r#"{"accounts":[{"id":"#), "ghp_old");
    let error = api(&damaged, APP, None).await.unwrap_err();
    assert!(matches!(error, CredentialError::Failed(_)), "{error}");

    // A token store that can't be read says nothing about the sign-in.
    let locked = old(Fixture::new(GITHUB), "ghp_old");
    std::fs::write(locked.path().join("secrets.json"), "not a token store").unwrap();
    let error = api(&locked, APP, None).await.unwrap_err();
    assert!(!error.to_string().contains("ghp_"), "{error}");
}

/// A GitHub API with one private repository, `acme/app`, which it shows only to
/// `token`; to everyone else it does not exist, as on github.com.
async fn private_github(token: &'static str) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            while !request.ends_with(b"\r\n\r\n") {
                match stream.read(&mut chunk).await {
                    Ok(n) if n > 0 => request.extend_from_slice(&chunk[..n]),
                    _ => break,
                }
            }
            let request = String::from_utf8_lossy(&request).into_owned();
            let sent = request.lines().find_map(|line| {
                let (name, value) = line.split_once(": ")?;
                name.eq_ignore_ascii_case("authorization").then_some(value)
            });
            let known = sent.and_then(|value| value.split_once(' ')).map(|(_, sent)| sent);
            let (status, body) =
                if request.starts_with("GET /repos/acme/app ") && known == Some(token) {
                    ("200 OK", r#"{"full_name":"acme/app","private":true}"#)
                } else {
                    ("404 Not Found", r#"{"message":"Not Found"}"#)
                };
            let reply = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(reply.as_bytes()).await;
        }
    });
    format!("http://{addr}")
}

#[tokio::test]
async fn the_old_token_reads_a_private_repo_and_git_gets_none() {
    let github_url = private_github("ghp_old").await;
    // The status GitHub answers CoC's own client with.
    let read = |token: Option<String>| {
        let base_url = Some(github_url.clone());
        let options = GitHubClientOptions { token, base_url, ..Default::default() };
        async move {
            let client = GitHubClient::new(options).unwrap();
            let answer = client.request("GET /repos/acme/app", &Json::Obj(vec![])).await.unwrap();
            answer.map(|response| response.status).map_err(|error| error.status)
        }
    };
    let save = |fixture: &Fixture, token: &str| {
        let text = json!({ "providers": { "github": { "token": token } } }).to_string();
        std::fs::write(fixture.path().join("providers.json"), text).unwrap();
    };
    // The repository is private: without the token nobody sees it.
    assert_eq!(read(None).await, Err(404));

    let fixture = Fixture::new("{}");
    save(&fixture, "ghp_old");
    let (_, login, token) = api(&fixture, APP, None).await.unwrap().unwrap();
    assert_eq!(login, None);
    assert_eq!(read(Some(token)).await, Ok(200));
    // Git runs with nothing added, though the token would work.
    assert_eq!(fixture.env(&Credentials::default(), github(None)).await, Ok(vec![]));

    save(&fixture, "ghp_revoked");
    let (_, _, token) = api(&fixture, APP, None).await.unwrap().unwrap();
    assert_eq!(read(Some(token)).await, Err(404));
}
