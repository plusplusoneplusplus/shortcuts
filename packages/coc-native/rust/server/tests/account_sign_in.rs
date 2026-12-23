//! Connecting, checking and removing accounts in the front, with stand-ins for
//! GitHub, the Azure CLI and the Node server. Tokens go to the file store in a
//! temporary folder; no answer may hold one.

mod common;

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use auth::oauth::{HttpResponse, HttpTransport};
use auth::Secret;
use coc_native_core::providers::accounts::{AccountsFetch, FetchResponse};
use coc_server::accounts::Providers;
use common::Front;
use serde_json::{json, Value};

const AZ_LIST: &str = r#"[
    {"id":"sub-a","tenantId":"tenant-a","name":"A","isDefault":true,"user":{"name":"alice@contoso.test","type":"user"}},
    {"id":"tenant-b","tenantId":"tenant-b","isDefault":false,"user":{"name":"bob@fabrikam.test","type":"user"}}
]"#;
const CODE: &str = r#"{"device_code":"dev-secret","user_code":"ABCD-1234","verification_uri":"https://github.com/login/device","expires_in":900,"interval":1}"#;

/// GitHub's `/user` by token; a missing token is refused, `offline` fails.
type Users = Arc<Mutex<HashMap<&'static str, &'static str>>>;

fn github(users: &Users) -> AccountsFetch {
    let users = Arc::clone(users);
    Arc::new(move |request| {
        let token = request.headers.iter().find(|(name, _)| name == "Authorization");
        let token = token.map(|(_, value)| value.replace("Bearer ", "")).unwrap_or_default();
        let login = users.lock().unwrap().get(token.as_str()).copied();
        Box::pin(async move {
            let reply = |status, body: Value| FetchResponse {
                status,
                headers: HashMap::from([("x-oauth-scopes".into(), "repo".into())]),
                body: body.to_string(),
            };
            Ok(match login {
                Some("offline") => return Err("connection refused".into()),
                _ if request.url.ends_with("git-receive-pack") => reply(403, json!({})),
                Some(login) if request.url.ends_with("/user") => {
                    reply(200, json!({ "login": login, "name": login.to_uppercase() }))
                }
                _ => reply(401, json!({})),
            })
        })
    })
}

/// GitHub's device endpoints: one scripted answer per request.
struct Device(Mutex<VecDeque<&'static str>>);

#[async_trait]
impl HttpTransport for Device {
    async fn request(&self, _: &str, _: Option<&[(String, String)]>) -> auth::Result<HttpResponse> {
        let body = self.0.lock().unwrap().pop_front();
        let body = body.unwrap_or(r#"{"error":"authorization_pending"}"#);
        Ok(HttpResponse { status: 200, body: Secret::new(body.into()) })
    }
}

struct Fixture {
    dir: tempfile::TempDir,
    users: Users,
    providers: Providers,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut locks = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut locks, 0o700);
        locks.create(dir.path().join("locks")).unwrap();
        let users = Users::default();
        users.lock().unwrap().extend([
            ("ghp_me", "me"),
            ("gho_work", "Work"),
            ("ghp_off", "offline"),
        ]);
        let providers = Providers {
            fetch: github(&users),
            direct_fetch: github(&users),
            device_http: Arc::new(Device(Mutex::default())),
            client_id: Some("cid".into()),
            az: Arc::new(|_| Box::pin(async { Ok(AZ_LIST.to_owned()) })),
            az_login: Arc::new(|_, _| Box::pin(async { Err("not expected".to_owned()) })),
        };
        Self { dir, users, providers }
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    async fn start(&self) -> Front {
        let answers = HashMap::from([
            (
                "github-token-store",
                json!({
                    "namespace": "test", "file": self.path().join("secrets.json"),
                    "coordinationDirectory": self.path().join("locks"), "osStore": false,
                }),
            ),
            ("github-repos", json!(["acme/app"])),
        ]);
        let front = Front::with_accounts(self.providers.clone(), answers).await;
        front.store("accounts/open", json!({ "dataDir": self.path() })).await;
        front
    }

    fn file(&self, name: &str) -> Value {
        let text = std::fs::read_to_string(self.path().join(name)).unwrap_or("null".into());
        serde_json::from_str(&text).unwrap()
    }
}

async fn sign_in_end(front: &Front, id: &Value) -> Value {
    for _ in 0..500 {
        let answer = front.rpc("SettingService/GetAccountSignIn", json!({ "id": id })).await;
        let state = answer["signIn"]["state"].as_str().unwrap();
        if state.ends_with("DONE") || state.ends_with("FAILED") {
            return answer["signIn"].clone();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the sign-in did not end");
}

#[tokio::test]
async fn a_pasted_token_is_checked_kept_apart_and_removed() {
    let fixture = Fixture::new();
    let front = fixture.start().await;
    let add = |token: &str| json!({ "githubToken": { "token": token } });

    let added = front.rpc("SettingService/CreateAccount", add(" ghp_me ")).await;
    let account = &added["account"];
    assert_eq!(account["id"], "github:github.com:me");
    assert_eq!(account["source"], "ACCOUNT_SOURCE_PAT");
    assert_eq!(added["access"]["repos"][0]["push"], "TOKEN_PUSH_STATE_READ_ONLY");
    assert!(!added.to_string().contains("ghp_me"));
    assert_eq!(fixture.file("secrets.json"), json!({ "github:github.com:me": "ghp_me" }));
    let saved = &fixture.file("accounts.json")["accounts"][0];
    assert_eq!(saved["displayName"], "ME");
    assert!(saved["addedAt"].as_str().unwrap().ends_with('Z'));
    assert!(saved.get("avatarUrl").is_none());
    let changed = ("/__coc_internal/v1/event/accounts-changed".to_owned(), "{}".to_owned());
    let mut told = front.node_got();
    told.retain(|(path, _)| !path.contains("/query/"));
    assert_eq!(told, [changed]);

    for (token, code) in
        [("  ", "invalid_argument"), ("bad", "invalid_argument"), ("ghp_off", "unavailable")]
    {
        assert_eq!(
            front.rpc("SettingService/CreateAccount", add(token)).await["code"],
            code,
            "{token}"
        );
    }
    assert_eq!(
        front.rpc("SettingService/CreateAccount", json!({})).await["code"],
        "invalid_argument"
    );

    let id = json!({ "id": "github:github.com:me" });
    let access = front.rpc("SettingService/CheckAccountAccess", id.clone()).await;
    assert_eq!(access["access"]["tokenKind"], "classic");
    fixture.users.lock().unwrap().insert("ghp_me", "offline");
    let offline = front.rpc("SettingService/CheckAccountAccess", id.clone()).await;
    assert_eq!(offline["message"], "GitHub could not be reached: connection refused");
    // A GitHub that can't be reached says nothing about the token.
    let listed = front.rpc("SettingService/ListAccounts", json!({ "verify": true })).await;
    assert!(listed["accounts"][0].get("needsSignIn").is_none(), "{listed}");
    fixture.users.lock().unwrap().remove("ghp_me");
    let refused = front.rpc("SettingService/CheckAccountAccess", id.clone()).await;
    assert_eq!(refused["code"], "failed_precondition");
    let listed = front.rpc("SettingService/ListAccounts", json!({ "verify": true })).await;
    assert_eq!(listed["accounts"][0]["needsSignIn"], true);

    // While its token can't be deleted, the account stays.
    let secrets = std::fs::read(fixture.path().join("secrets.json")).unwrap();
    std::fs::write(fixture.path().join("secrets.json"), "{").unwrap();
    assert_eq!(front.rpc("SettingService/DeleteAccount", id.clone()).await["code"], "internal");
    assert_eq!(fixture.file("accounts.json")["accounts"].as_array().unwrap().len(), 1);
    std::fs::write(fixture.path().join("secrets.json"), secrets).unwrap();

    assert_eq!(front.rpc("SettingService/DeleteAccount", id.clone()).await, json!({}));
    assert!(!std::fs::read_to_string(fixture.path().join("secrets.json"))
        .unwrap()
        .contains("ghp_me"));
    assert_eq!(front.rpc("SettingService/DeleteAccount", id.clone()).await["code"], "not_found");
    assert_eq!(front.rpc("SettingService/CheckAccountAccess", id).await["code"], "not_found");
}

#[tokio::test]
async fn the_old_token_is_imported_on_request_only() {
    let fixture = Fixture::new();
    let front = fixture.start().await;
    let import = json!({ "githubLegacyImport": {} });
    assert_eq!(
        front.rpc("SettingService/CreateAccount", import.clone()).await["code"],
        "failed_precondition"
    );
    let old = json!({ "providers": { "github": { "token": "ghp_me" } } });
    std::fs::write(fixture.path().join("providers.json"), old.to_string()).unwrap();
    let listed = front.rpc("SettingService/ListAccounts", json!({ "verify": true })).await;
    assert_eq!(listed, json!({ "legacyGithubToken": true }));
    assert_eq!(
        front.rpc("SettingService/CreateAccount", import.clone()).await["account"]["login"],
        "me"
    );
    assert_eq!(
        front.rpc("SettingService/CreateAccount", import).await["code"],
        "failed_precondition"
    );
}

/// A stand-in `gh` hands out known tokens. Nothing here runs the real one or
/// reads its sign-ins.
#[cfg(unix)]
#[tokio::test]
async fn the_github_cli_sign_ins_are_copied_with_the_tokens_it_gives() {
    use std::os::unix::fs::PermissionsExt;

    let fixture = Fixture::new();
    let tools = fixture.path().join("tools");
    std::fs::create_dir(&tools).unwrap();
    let gh = r#"#!/bin/sh
echo "$*" >> "$GH_CONFIG_DIR/calls"
case "$*" in
  *" work") echo gho_work ;;
  *" me") echo ghp_me ;;
  *" old") echo gho_revoked ;;
  *) exit 1 ;;
esac
"#;
    std::fs::write(tools.join("gh"), gh).unwrap();
    std::fs::set_permissions(tools.join("gh"), PermissionsExt::from_mode(0o755)).unwrap();
    let hosts = "github.com:\n  users:\n    me: {}\n    work: {}\n    old: {}\n    gone: {}\n";
    std::fs::write(tools.join("hosts.yml"), hosts).unwrap();
    // Only this test reads them.
    let path = std::env::var("PATH").unwrap_or_default();
    std::env::set_var("PATH", format!("{}:{path}", tools.display()));
    std::env::set_var("GH_CONFIG_DIR", &tools);

    let front = fixture.start().await;
    let answer = front.rpc("SettingService/CreateAccount", json!({ "githubCliImport": {} })).await;
    let logins = |list: &Value| -> Vec<String> {
        list.as_array().unwrap().iter().map(|a| a["login"].as_str().unwrap().to_owned()).collect()
    };
    assert_eq!(logins(&answer["imported"]), ["me", "Work"], "{answer}");
    assert_eq!(answer["imported"][0]["source"], "ACCOUNT_SOURCE_GH_CLI");
    assert_eq!(logins(&answer["failed"]), ["old", "gone"], "{answer}");
    assert!(!answer.to_string().contains("ghp_") && !answer.to_string().contains("gho_"));
    assert_eq!(
        fixture.file("secrets.json"),
        json!({ "github:github.com:me": "ghp_me", "github:github.com:work": "gho_work" })
    );

    // Removing the copy leaves the CLI's sign-in alone: `gh` is not run again.
    let calls = std::fs::read_to_string(tools.join("calls")).unwrap();
    assert!(calls.lines().all(|call| call.starts_with("auth token")), "{calls}");
    let id = json!({ "id": "github:github.com:me" });
    assert_eq!(front.rpc("SettingService/DeleteAccount", id).await, json!({}));
    assert_eq!(fixture.file("secrets.json"), json!({ "github:github.com:work": "gho_work" }));
    assert_eq!(std::fs::read_to_string(tools.join("calls")).unwrap(), calls);
    assert_eq!(std::fs::read_to_string(tools.join("hosts.yml")).unwrap(), hosts);
}

#[tokio::test]
async fn github_signs_in_with_a_device_code() {
    let mut fixture = Fixture::new();
    let script = [
        CODE,
        r#"{"access_token":"gho_work","token_type":"bearer","scope":"repo,read:org","expires_in":28800,"refresh_token":"ghr_next"}"#,
        CODE,
        r#"{"error":"access_denied"}"#,
        CODE,
    ];
    fixture.providers.device_http = Arc::new(Device(Mutex::new(script.into())));
    let front = fixture.start().await;
    let start = json!({ "githubSignIn": {} });

    let started = front.rpc("SettingService/CreateAccount", start.clone()).await["signIn"].clone();
    assert_eq!(started["state"], "ACCOUNT_SIGN_IN_STATE_WAITING");
    assert_eq!(started["userCode"], "ABCD-1234");
    let done = sign_in_end(&front, &started["id"]).await;
    assert_eq!(done["account"]["login"], "Work", "{done}");
    assert_eq!(done["account"]["scopes"], json!(["repo", "read:org"]));
    assert!(done.get("userCode").is_none());
    assert!(!done.to_string().contains("gho_work"));
    // What renews the token is kept with it.
    assert!(fixture.file("secrets.json").to_string().contains("ghr_next"));

    let started = front.rpc("SettingService/CreateAccount", start.clone()).await["signIn"].clone();
    let denied = sign_in_end(&front, &started["id"]).await;
    assert_eq!(denied["error"], "Sign-in was denied on GitHub.");

    let started = front.rpc("SettingService/CreateAccount", start.clone()).await["signIn"].clone();
    let id = json!({ "id": started["id"] });
    assert_eq!(front.rpc("SettingService/DeleteAccountSignIn", id).await, json!({}));
    let cancelled = sign_in_end(&front, &started["id"]).await;
    assert_eq!(cancelled["error"], "Sign-in was cancelled.");

    // GitHub answers no code: the text says what to check.
    let failed = front.rpc("SettingService/CreateAccount", start.clone()).await;
    assert_eq!(failed["code"], "unavailable");
    assert!(failed["message"].as_str().unwrap().contains("device flow on"), "{failed}");

    fixture.providers.client_id = None;
    let refused = fixture.start().await.rpc("SettingService/CreateAccount", start).await;
    assert!(refused["message"].as_str().unwrap().contains("COC_GITHUB_CLIENT_ID"), "{refused}");
}

#[tokio::test]
async fn azure_cli_accounts_are_listed_added_and_signed_in() {
    let mut fixture = Fixture::new();
    let signed_in = Arc::new(AtomicBool::new(false));
    let list = Arc::clone(&signed_in);
    fixture.providers.az = Arc::new(move |_| {
        let list = if list.load(Ordering::SeqCst) { AZ_LIST } else { "[]" };
        Box::pin(async move { Ok(list.to_owned()) })
    });
    let approve = Arc::clone(&signed_in);
    fixture.providers.az_login = Arc::new(move |on_output, cancel| {
        let approve = Arc::clone(&approve);
        Box::pin(async move {
            on_output("To sign in, open the page https://microsoft.com/devicelogin and enter");
            on_output(" the code XYZ789 to authenticate.");
            tokio::select! {
                () = cancel.cancelled() => return Err("Sign-in was cancelled.".into()),
                () = tokio::time::sleep(Duration::from_millis(300)) => {}
            }
            approve.store(true, Ordering::SeqCst);
            Ok(())
        })
    });
    let front = fixture.start().await;
    let add = |upn: &str, tenant: &str| json!({ "azureCli": { "upn": upn, "tenant": tenant } });
    let missing =
        front.rpc("SettingService/CreateAccount", add("bob@fabrikam.test", "tenant-b")).await;
    assert!(missing["message"].as_str().unwrap().contains("Run az login first"), "{missing}");
    assert_eq!(
        front.rpc("SettingService/CreateAccount", add(" ", "t")).await["code"],
        "invalid_argument"
    );

    let started = front.rpc("SettingService/CreateAccount", json!({ "azureCliSignIn": {} })).await
        ["signIn"]
        .clone();
    assert_eq!(started["provider"], "ACCOUNT_PROVIDER_ADO");
    let done = sign_in_end(&front, &started["id"]).await;
    assert_eq!(done["account"]["login"], "alice@contoso.test", "{done}");

    let added =
        front.rpc("SettingService/CreateAccount", add("BOB@fabrikam.test", "TENANT-B")).await;
    assert_eq!(added["account"]["id"], "ado:dev.azure.com:bob@fabrikam.test:tenant-b");
    let listed = front.rpc("SettingService/ListAccounts", json!({ "azureCli": true })).await;
    assert_eq!(listed["azureCliAccounts"][0]["upn"], "alice@contoso.test");
    assert_eq!(listed["accounts"].as_array().unwrap().len(), 2);
    let id = json!({ "id": added["account"]["id"] });
    assert_eq!(front.rpc("SettingService/DeleteAccount", id).await, json!({}));
}
