//! Signing in to the Microsoft Teams MCP server, with a made-up Microsoft and
//! a fake Node server: nothing here reaches Microsoft or a credential store.
//! The other sign-ins are compared with Node's by coc's
//! `test/conformance/rust-front-mcp-sign-ins.conformance.test.ts`.

use std::sync::Arc;
use std::time::Duration;

use crate::common::graph::{network, Graph, ME, TENANT};
use crate::common::microsoft::Microsoft;
use crate::common::{Answers, Front};
use coc_native_core::store::process_ops::register_workspace_json;
use coc_server::chat_apps::ChatApps;
use coc_server::chat_database::ChatDatabase;
use coc_server::mcp_sign_ins::McpSignIns;
use coc_server::stores::Stores;
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::TeamsConnection;
use coc_server::teams_sign_in::TeamsSignIn;
use serde_json::{json, Value};

const OTHER: &str = "33333333-3333-4333-8333-333333333333";

fn url() -> String {
    format!("https://teams.example/tenants/{TENANT}/mcp")
}

struct Setup {
    front: Front,
    apps: ChatApps,
    microsoft: Arc<Microsoft>,
    dir: tempfile::TempDir,
}

impl Setup {
    async fn new() -> Setup {
        let dir = tempfile::tempdir().unwrap();
        let (home, repo) = (dir.path().join("home"), dir.path().join("repo"));
        std::fs::create_dir_all(home.join(".copilot")).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        let config =
            json!({ "mcpServers": { "Microsoft Teams": { "type": "http", "url": url() } } });
        std::fs::write(home.join(".copilot").join("mcp-config.json"), config.to_string()).unwrap();
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let repo = json!({ "id": "r", "name": "r", "rootPath": repo }).to_string();
        chats.transaction(move |all| register_workspace_json(all, &repo)).await.unwrap();

        let microsoft = Microsoft::new();
        let sign_ins = McpSignIns::new(Some(microsoft.dependencies()));
        let network = network(&Graph::with_channel());
        let network = Network { sign_in: Some(microsoft.dependencies()), ..network };
        let teams = TeamsConnection::new(chats.clone(), Some(network), Default::default());
        teams.configure(dir.path().to_str().unwrap(), "host");
        teams.change(json!({ "tenantId": TENANT })).await.unwrap();
        let stores = Stores {
            chats: Some(chats),
            mcp_sign_ins: Some(sign_ins),
            teams_connection: Some(teams),
            ..Stores::default()
        };
        let apps = ChatApps::new(&stores);
        let answers =
            Answers::from([("mcp-sign-in", json!({ "home": home, "copilot": false }).into())]);
        let front = Front::start_with("EXTENSION_SERVICE", stores, answers, None).await;
        Setup { front, apps, microsoft, dir }
    }

    async fn ask(&self, method: &str, body: Value) -> Value {
        self.front.rpc(&format!("ExtensionService/{method}"), body).await
    }

    async fn create(&self, force: bool) -> Value {
        let body = json!({ "serverName": "Microsoft Teams", "repoId": "r", "force": force });
        self.ask("CreateMcpAuthRequest", body).await
    }

    /// Starts a sign-in: its id and Microsoft's page.
    async fn start(&self, force: bool) -> (String, String) {
        let started = self.create(force).await["request"].take();
        let text = |key: &str| started[key].as_str().unwrap_or_else(|| panic!("{started}"));
        (text("id").to_owned(), text("authorizationUrl").to_owned())
    }

    async fn get(&self, id: &str) -> Value {
        self.ask("GetMcpAuthRequest", json!({ "id": id })).await["request"].take()
    }

    async fn finish(&self, id: &str, status: &str) -> Value {
        let body = json!({ "id": id, "status": format!("MCP_AUTH_STATUS_{status}") });
        self.ask("UpdateMcpAuthRequest", body).await
    }

    /// The request once its sign-in is over.
    async fn over(&self, id: &str) -> Value {
        for _ in 0..500 {
            let entry = self.get(id).await;
            if entry["status"] != "MCP_AUTH_STATUS_PENDING" {
                return entry;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the sign-in did not end");
    }

    fn stored(&self) -> usize {
        self.microsoft.store.0.lock().unwrap().len()
    }
}

#[tokio::test]
async fn signs_in_to_teams_here() {
    let setup = Setup::new().await;
    let (id, page) = setup.start(false).await;
    assert!(page.starts_with("https://login.microsoftonline.com/"), "{page}");
    let entry = setup.get(&id).await;
    assert_eq!((&entry["repoId"], &entry["authorizationUrl"]), (&json!("r"), &json!(page)));
    // Nobody can say it is done before it is, and only one runs at a time.
    assert_eq!(setup.finish(&id, "COMPLETED").await["code"], "failed_precondition");
    let second = setup.create(true).await;
    assert_eq!(second["message"], "A sign-in to Microsoft Teams is already in progress");

    setup.microsoft.sign_in(&page, ME).await;
    assert_eq!(setup.over(&id).await["status"], "MCP_AUTH_STATUS_COMPLETED");
    assert_eq!(setup.finish(&id, "COMPLETED").await["request"]["id"], json!(id));
    assert_eq!(setup.create(false).await, json!({ "alreadyAuthenticated": true }));

    // Another account can't take its place, and the first one stays.
    let (id, page) = setup.start(true).await;
    setup.microsoft.sign_in(&page, OTHER).await;
    let entry = setup.over(&id).await;
    let failed = json!(["MCP_AUTH_STATUS_FAILED", "AccountMismatch"]);
    assert_eq!(json!([entry["status"], entry["error"]]), failed);
    let sign_in = TeamsSignIn::mcp(setup.dir.path(), &url()).unwrap();
    assert_eq!((sign_in.account().unwrap().id, setup.stored()), (ME.into(), 1));
    // Node had no part in it.
    let asked = setup.front.node_got();
    assert!(!asked.iter().any(|(path, _)| path.contains("teams")), "{asked:?}");
}

#[tokio::test]
async fn a_cancelled_sign_in_leaves_nothing() {
    let setup = Setup::new().await;
    let (first, _) = setup.start(false).await;
    let entry = setup.finish(&first, "FAILED").await["request"].take();
    assert_eq!(entry["status"], "MCP_AUTH_STATUS_FAILED");
    // Its account is missing, so it can't be called done.
    assert_eq!(setup.finish(&first, "COMPLETED").await["code"], "failed_precondition");

    let (second, _) = setup.start(false).await;
    // The first is over, so removing it leaves the second alone.
    assert_eq!(setup.ask("DeleteMcpAuthRequest", json!({ "id": first })).await, json!({}));
    assert_eq!(setup.get(&second).await["status"], "MCP_AUTH_STATUS_PENDING");
    assert_eq!(setup.ask("DeleteMcpAuthRequest", json!({ "id": second })).await, json!({}));

    // One that Node forgets with its list does not block the next.
    setup.start(false).await;
    setup.front.store("mcp_sign_ins/clear", json!({})).await;
    let (last, page) = setup.start(false).await;
    assert_eq!(setup.stored(), 0);
    setup.microsoft.sign_in(&page, ME).await;
    assert_eq!(setup.over(&last).await["status"], "MCP_AUTH_STATUS_COMPLETED");
    assert_eq!(setup.stored(), 1);
}

#[tokio::test]
async fn the_sign_in_of_the_teams_channel_is_in_the_list_too() {
    let setup = Setup::new().await;
    let begun = setup.apps.sign_in().await.unwrap();
    let id = begun["requestId"].as_str().unwrap();
    assert_eq!(setup.get(id).await["serverName"], "Teams messaging");
    assert_eq!(setup.finish(id, "COMPLETED").await["code"], "failed_precondition");
    assert!(setup.apps.waits(id));
    let failed = setup.finish(id, "FAILED").await["request"].take();
    assert_eq!(failed["status"], "MCP_AUTH_STATUS_FAILED");
    assert!(!setup.apps.waits(id));
}
