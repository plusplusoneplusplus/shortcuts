//! With auth-sdk's network and credential store replaced: nothing here reaches
//! Microsoft or the system's keychain.

use std::collections::HashMap;
use std::sync::Mutex;

use auth::microsoft::{HttpResponse, HttpTransport, ProcessCliRunner};
use auth::{CredentialStore, Secret, SystemClock};

use super::*;

const TENANT: &str = "11111111-1111-4111-8111-111111111111";
const USER: &str = "22222222-2222-4222-8222-222222222222";
const URL: &str = "https://resource.example/tenants/11111111-1111-4111-8111-111111111111/mcp";

/// Any key but those written has the credential of `USER`'s sign-in.
#[derive(Default)]
struct Store(Mutex<HashMap<String, Secret>>);

impl CredentialStore for Store {
    fn read(&self, key: &str) -> auth::Result<Option<Secret>> {
        let stored = self.0.lock().unwrap().get(key).cloned();
        Ok(Some(stored.unwrap_or_else(|| Secret::new(format!("v1\n{TENANT}\n{USER}\nfirst")))))
    }
    fn write(&self, key: &str, value: &Secret) -> auth::Result<()> {
        self.0.lock().unwrap().insert(key.to_owned(), value.clone());
        Ok(())
    }
    fn delete(&self, _key: &str) -> auth::Result<()> {
        unreachable!("only Node signs out")
    }
}

/// Microsoft, which counts the tokens it gave.
#[derive(Default)]
struct Microsoft(Mutex<u32>);

#[async_trait]
impl HttpTransport for Microsoft {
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
        } else {
            assert!(form
                .unwrap()
                .iter()
                .any(|(_, value)| value.contains(&format!("{URL}/.default"))));
            let mut given = self.0.lock().unwrap();
            *given += 1;
            json!({
                "access_token": format!("token-{given}"), "token_type": "Bearer",
                "expires_in": 3600, "refresh_token": "next", "scope": format!("{URL}/.default"),
            })
        };
        Ok(HttpResponse { status: 200, body: Secret::new(body.to_string()) })
    }
}

struct Setup {
    _dir: tempfile::TempDir,
    tokens: TeamsMcpTokens,
}

fn setup() -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let servers = json!({
        "Microsoft Teams": { "type": "http", "url": URL },
        "other": { "type": "http", "url": URL },
    });
    let dependencies = Dependencies {
        clock: Arc::new(SystemClock),
        store: Arc::new(Store::default()),
        http: Arc::new(Microsoft::default()),
        cli: Arc::new(ProcessCliRunner::default()),
    };
    let tokens = TeamsMcpTokens::new(dir.path(), servers.as_object().unwrap())
        .with_dependencies(Arc::new(dependencies));
    Setup { _dir: dir, tokens }
}

impl Setup {
    /// What Node saves when the user has signed in.
    fn sign_in(&self, tenant: &str) -> PathBuf {
        let options = TeamsSignIn::mcp(&self.tokens.data_dir, URL).unwrap().options;
        let folder = options.coordination_dir;
        std::fs::create_dir_all(&folder).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let private = std::fs::Permissions::from_mode(0o700);
            std::fs::set_permissions(&folder, private).unwrap();
        }
        let account = json!({
            "fingerprint": folder.file_name().unwrap().to_str(),
            "account": { "id": USER, "tenant": tenant },
        });
        let file = folder.join("account.json");
        std::fs::write(&file, account.to_string()).unwrap();
        file
    }

    async fn ask(&self, name: &str, url: &str, reason: &str) -> Result<Value, String> {
        let request = json!({ "serverName": name, "serverUrl": url, "reason": reason });
        self.tokens.answer(&request).await
    }
}

/// The value is pinned on Node's side too (coc-native's `test/auth.test.ts`):
/// with another one, a sign-in made there is not found here.
#[cfg(unix)]
#[test]
fn a_sign_in_has_the_same_name_as_in_node() {
    let options = TeamsSignIn::mcp(Path::new("/data/coc"), &format!("{URL}/")).unwrap().options;
    let fingerprint = "aa31a020ed51af59bb302c4811510a415a922e58f89ac2d512d4cf582cc6c6e0";
    assert_eq!(options.namespace, format!("teams-{fingerprint}"));
    assert_eq!(options.target, URL);
    assert_eq!(options.coordination_dir, Path::new("/data/coc/teams-auth").join(fingerprint));
}

#[tokio::test]
async fn the_users_sign_in_gives_the_token() {
    let setup = setup();
    setup.sign_in(TENANT);
    assert_eq!(setup.tokens.managed().keys().collect::<Vec<_>>(), [SERVER_NAME]);

    let first = setup.ask(SERVER_NAME, URL, "initial").await.unwrap();
    assert_eq!((&first["kind"], &first["accessToken"]), (&json!("token"), &json!("token-1")));
    assert_eq!(first["tokenType"], "Bearer");
    assert!((3500..=3600).contains(&first["expiresIn"].as_u64().unwrap()), "{first}");

    // The server refused the first one.
    let next = setup.ask(SERVER_NAME, URL, "refresh").await.unwrap();
    assert_eq!(next["accessToken"], "token-2");
}

#[tokio::test]
async fn only_the_configured_teams_server_gets_a_token() {
    let setup = setup();
    setup.sign_in(TENANT);
    let cancelled = Ok(json!({ "kind": "cancelled" }));
    assert_eq!(setup.ask("other", URL, "initial").await, cancelled);
    assert_eq!(setup.ask(SERVER_NAME, "https://elsewhere.example", "initial").await, cancelled);
    assert_eq!(setup.ask(SERVER_NAME, URL, "upscope").await, cancelled);
}

#[tokio::test]
async fn without_the_users_sign_in_it_says_so() {
    let setup = setup();
    let signed_out = "CoC is not signed in to Microsoft Teams. \
        Sign in to that MCP server, then try again.";
    assert_eq!(setup.ask(SERVER_NAME, URL, "initial").await, Err(signed_out.to_owned()));

    let file = setup.sign_in(USER);
    let other = setup.ask(SERVER_NAME, URL, "initial").await.unwrap_err();
    assert!(other.ends_with("AccountMismatch."), "{other}");
    std::fs::write(&file, "{").unwrap();
    let broken = setup.ask(SERVER_NAME, URL, "initial").await.unwrap_err();
    assert!(broken.ends_with("StorageFailed."), "{broken}");

    setup.sign_in(TENANT);
    assert!(setup.ask(SERVER_NAME, URL, "initial").await.is_ok());
    std::fs::remove_file(&file).unwrap();
    assert_eq!(setup.ask(SERVER_NAME, URL, "initial").await, Err(signed_out.to_owned()));
}

#[test]
fn an_address_that_is_no_teams_server_is_refused() {
    for url in [
        "http://resource.example/tenants/11111111-1111-4111-8111-111111111111",
        "https://user:pw@resource.example/tenants/11111111-1111-4111-8111-111111111111",
        "https://resource.example/tenants/11111111-1111-4111-8111-111111111111?a",
        "https://resource.example/tenants/common/mcp",
        "https://resource.example/mcp",
        "not an address",
    ] {
        let refused = TeamsSignIn::mcp(Path::new("/data"), url).err().unwrap();
        assert_eq!(refused.code, ErrorCode::InvalidConfiguration, "{url}");
    }
}
