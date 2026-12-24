//! `ShareService` against the mock OneDrive (`mock-onedrive`), from the sign-in
//! to the link, for a personal and a work account.

mod common;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_native_core::canvas::CanvasStore;
use coc_native_core::transcripts::json::Json;
use coc_server::storage_accounts::microsoft::{App, MOCK_ENV};
use coc_server::stores::Stores;
use common::{Answers, Front};
use mock_onedrive::{MockOneDrive, Person, Trouble, PERSONAL, WORK};
use serde_json::{json, Value};

struct Server {
    front: Front,
    mock: MockOneDrive,
    dir: tempfile::TempDir,
}

impl Server {
    async fn start() -> Self {
        let mock = MockOneDrive::start(0).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        Self { front: front(&dir, Some(App::of_mock(mock.address()))).await, mock, dir }
    }

    async fn rpc(&self, method: &str, request: Value) -> Value {
        self.front.rpc(&format!("ShareService/{method}"), request).await
    }

    /// Asks for a code.
    async fn ask(&self) -> Value {
        let asked = json!({ "provider": "STORAGE_PROVIDER_ONEDRIVE" });
        let sign_in = self.rpc("CreateStorageSignIn", asked).await["signIn"].clone();
        assert_eq!(sign_in["state"], "STORAGE_SIGN_IN_STATE_WAITING", "{sign_in}");
        let page = sign_in["verificationUri"].as_str().unwrap();
        assert!(page.starts_with(self.mock.address()), "{page}");
        sign_in
    }

    /// `who` answers the sign-in page; `None` declines. Answers how it ended.
    async fn answer(&self, sign_in: &Value, who: Option<&'static Person>) -> Value {
        assert!(self.mock.state().answer(sign_in["userCode"].as_str().unwrap(), who));
        loop {
            let now = self.rpc("GetStorageSignIn", json!({ "id": sign_in["id"] })).await;
            if now["signIn"]["state"] != "STORAGE_SIGN_IN_STATE_WAITING" {
                return now["signIn"].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// Connects `who`, and answers the account's id.
    async fn connect(&self, who: &'static Person) -> Value {
        let done = self.answer(&self.ask().await, Some(who)).await;
        assert_eq!(done["account"]["login"], who.login, "{done}");
        done["account"]["id"].clone()
    }

    fn artifact(&self, fields: &str) -> String {
        self.artifact_of("repo", fields)
    }

    fn artifact_of(&self, workspace: &str, fields: &str) -> String {
        let store = CanvasStore::new(self.dir.path().to_str().unwrap());
        let input = Json::parse(&format!(r#"{{"workspaceId":"{workspace}",{fields}}}"#)).unwrap();
        let record = store.create_canvas(&input, "2026-12-24T00:00:00.000Z").unwrap();
        let id = coc_native_core::transcripts::json::field_str(Some(&record), "id").unwrap();
        document_id(workspace, id)
    }

    fn note(&self) -> String {
        self.artifact(r##""type":"markdown","title":"Plan","content":"# One","editor":"user""##)
    }

    fn change(&self, id: &str, content: &str) {
        let parts: Vec<String> =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(id).unwrap()).unwrap();
        let store = CanvasStore::new(self.dir.path().to_str().unwrap());
        let input = Json::parse(&json!({ "content": content }).to_string()).unwrap();
        let now = "2026-12-24T00:00:01.000Z";
        coc_native_core::canvas::edits::save(&store, "repo", &parts[2], &input, now).unwrap();
    }

    fn opened(&self, share: &Value) -> Option<String> {
        let opened = self.mock.state().opened(share["url"].as_str().unwrap());
        opened.map(|bytes| String::from_utf8(bytes).unwrap())
    }
}

async fn front(dir: &tempfile::TempDir, app: Option<App>) -> Front {
    let stores = Stores { storage_app: app, ..Stores::default() };
    let data_dir = json!({ "dataDir": dir.path() });
    let answers = Answers::from([("data-dir", data_dir.into())]);
    Front::start_with("COMMENT_SERVICE", stores, answers, None).await
}

fn document_id(workspace: &str, artifact: &str) -> String {
    URL_SAFE_NO_PAD.encode(json!(["a", workspace, artifact]).to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn an_artifact_is_shared_updated_and_no_longer_shared() {
    let server = Server::start().await;
    let accounts = server.rpc("ListStorageAccounts", json!({})).await;
    assert_eq!(accounts, json!({ "providers": ["STORAGE_PROVIDER_ONEDRIVE"] }));

    let account = server.connect(&PERSONAL).await;
    let note = server.note();
    let of_note = json!({ "documentId": note });
    let asked = json!({ "documentId": note, "accountId": account });
    let share = server.rpc("CreateShare", asked.clone()).await["share"].clone();
    assert_eq!(share["documentId"], note.as_str(), "{share}");
    assert_eq!(share["accountId"], account);
    assert_eq!(share["audience"], "SHARE_AUDIENCE_ANYONE");
    assert_eq!(server.opened(&share).unwrap(), "# One");
    assert_eq!(server.mock.state().names(), ["Plan.md"]);
    assert_eq!(server.rpc("CreateShare", asked).await["code"], "already_exists");

    server.change(&note, "# Two");
    let listed = server.rpc("ListShares", of_note.clone()).await;
    assert_eq!(listed["shares"][0]["isOutOfDate"], true);
    assert_eq!(server.opened(&share).unwrap(), "# One");
    let updated = server.rpc("UpdateShare", of_note.clone()).await["share"].clone();
    assert_eq!(updated, share);
    assert_eq!(server.opened(&share).unwrap(), "# Two");
    let other = json!({ "documentId": document_id("elsewhere", "x") });
    assert_eq!(server.rpc("ListShares", other).await, json!({}));

    let in_use = server.rpc("DeleteStorageAccount", json!({ "id": account })).await;
    assert_eq!(in_use["code"], "failed_precondition");
    assert_eq!(server.rpc("DeleteShare", of_note.clone()).await, json!({}));
    assert_eq!(server.opened(&share), None);
    assert_eq!(server.mock.state().names(), [""; 0]);
    assert_eq!(server.rpc("ListShares", json!({})).await, json!({}));
    assert_eq!(server.rpc("DeleteShare", of_note).await["code"], "not_found");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_artifacts_folder_is_named_and_sharing_can_still_be_stopped() {
    let server = Server::start().await;
    let account = server.connect(&PERSONAL).await;
    let note = r##""type":"markdown","title":"Plan","content":"# One","editor":"user""##;
    let [shared, other] = [(); 2].map(|()| server.artifact_of("group-a", note));
    let of_shared = json!({ "documentId": shared });
    let asked = json!({ "documentId": shared, "accountId": account });
    let share = server.rpc("CreateShare", asked).await["share"].clone();

    let gone = server.dir.path().join("unplugged");
    let setting = server.dir.path().join("repos/group-a/artifacts-folder.json");
    let chosen = json!({ "chosen": { "folder": gone, "id": "drive" } });
    std::fs::write(setting, chosen.to_string()).unwrap();
    for (method, asked) in [
        ("CreateShare", json!({ "documentId": other, "accountId": account })),
        ("UpdateShare", of_shared.clone()),
    ] {
        let refused = server.rpc(method, asked).await;
        assert_eq!(refused["code"], "failed_precondition", "{refused}");
        let message = refused["message"].as_str().unwrap();
        assert!(message.starts_with("Can't find the artifacts folder"), "{message}");
    }
    let listed = server.rpc("ListShares", json!({})).await;
    assert_eq!(listed["shares"][0]["url"], share["url"], "{listed}");
    assert_eq!(server.opened(&share).unwrap(), "# One");
    assert_eq!(server.rpc("DeleteShare", of_shared).await, json!({}));
    assert_eq!(server.opened(&share), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn both_kinds_of_accounts_are_connected_at_once() {
    let server = Server::start().await;
    let (personal, work) = (server.connect(&PERSONAL).await, server.connect(&WORK).await);
    let listed = server.rpc("ListStorageAccounts", json!({})).await;
    let anyone = "SHARE_AUDIENCE_ANYONE";
    let organization = "SHARE_AUDIENCE_ORGANIZATION";
    assert_eq!(listed["accounts"][0]["audiences"], json!([anyone]));
    assert_eq!(listed["accounts"][1]["audiences"], json!([organization, anyone]));
    assert_eq!(listed["accounts"][1]["displayName"], WORK.name);

    let note = server.note();
    let asked = json!({ "documentId": note, "accountId": personal, "audience": organization });
    assert_eq!(server.rpc("CreateShare", asked).await["code"], "invalid_argument");
    let asked = json!({ "documentId": note, "accountId": work });
    let share = server.rpc("CreateShare", asked).await["share"].clone();
    assert_eq!(share["audience"], organization);

    // The other one goes; the tokens of this one are renewed.
    assert_eq!(server.rpc("DeleteStorageAccount", json!({ "id": personal })).await, json!({}));
    server.mock.state().expire_tokens();
    server.change(&note, "# Two");
    let updated = server.rpc("UpdateShare", json!({ "documentId": note })).await;
    assert_eq!(updated["share"], share, "{updated}");
    let asked = json!({ "documentId": server.note(), "accountId": personal });
    assert_eq!(server.rpc("CreateShare", asked).await["code"], "failed_precondition");
}

#[tokio::test(flavor = "multi_thread")]
async fn accounts_and_shares_outlive_the_server_and_a_new_sign_in_renews_one() {
    let mut server = Server::start().await;
    let account = server.connect(&WORK).await;
    let note = server.note();
    let of_note = json!({ "documentId": note });
    let asked = json!({ "documentId": note, "accountId": account });
    let share = server.rpc("CreateShare", asked).await["share"].clone();

    server.front = front(&server.dir, Some(App::of_mock(server.mock.address()))).await;
    assert_eq!(server.rpc("UpdateShare", of_note.clone()).await["share"], share);

    server.mock.state().sign_everyone_out();
    let refused = server.rpc("DeleteShare", of_note.clone()).await;
    assert_eq!(refused["code"], "failed_precondition");
    assert!(refused["message"].as_str().unwrap().contains("sign in again"), "{refused}");
    assert_eq!(server.connect(&WORK).await, account);
    let accounts = server.rpc("ListStorageAccounts", json!({})).await;
    assert_eq!(accounts["accounts"].as_array().unwrap().len(), 1);
    assert_eq!(server.rpc("DeleteShare", of_note).await, json!({}));

    // Nothing of a mock is among a real account's files, and no other user
    // reads the secrets.
    let folder = server.dir.path().join("onedrive-mock");
    assert!(folder.join("storage-secrets.json").is_file());
    assert!(!server.dir.path().join("storage-accounts.json").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let secrets = folder.join("storage-secrets.json").metadata().unwrap();
        assert_eq!(secrets.permissions().mode() & 0o777, 0o600);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_is_declined_cancelled_or_not_usable_connects_nothing() {
    let server = Server::start().await;
    let declined = server.answer(&server.ask().await, None).await;
    assert_eq!(declined["state"], "STORAGE_SIGN_IN_STATE_FAILED");
    assert_eq!(declined["error"], "Microsoft or your organization declined the sign-in");

    let of_cancelled = json!({ "id": server.ask().await["id"] });
    assert_eq!(server.rpc("DeleteStorageSignIn", of_cancelled.clone()).await, json!({}));
    for method in ["GetStorageSignIn", "DeleteStorageSignIn"] {
        assert_eq!(server.rpc(method, of_cancelled.clone()).await["code"], "not_found");
    }

    // Signed in, but OneDrive refuses: the credential goes again.
    server.mock.state().trouble.fail = Some(("GET", 403));
    let failed = server.answer(&server.ask().await, Some(&WORK)).await;
    assert_eq!(failed["state"], "STORAGE_SIGN_IN_STATE_FAILED", "{failed}");
    let secrets = server.dir.path().join("onedrive-mock/storage-secrets.json");
    let secrets = std::fs::read_to_string(secrets).unwrap_or_default();
    assert!(!secrets.contains(WORK.object_id), "{secrets}");
    let accounts = server.rpc("ListStorageAccounts", json!({})).await;
    assert_eq!(accounts["accounts"], Value::Null);
    let unknown = server.rpc("CreateStorageSignIn", json!({})).await;
    assert_eq!(unknown["code"], "invalid_argument");
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_shared_says_why() {
    let server = Server::start().await;
    let account = server.connect(&PERSONAL).await;
    let share = |id: &str| json!({ "documentId": id, "accountId": account });
    let canvas = server.artifact(r#""type":"kusto","title":"Q","content":"","editor":"user""#);
    assert_eq!(server.rpc("CreateShare", share(&canvas)).await["code"], "invalid_argument");
    for (id, code) in [
        (document_id("repo", "gone"), "not_found"),
        (document_id("repo", "../x"), "not_found"),
        ("?".to_owned(), "not_found"),
        (String::new(), "invalid_argument"),
    ] {
        assert_eq!(server.rpc("CreateShare", share(&id)).await["code"], code, "{id}");
    }

    let note = server.note();
    let troubles = [
        (Trouble { no_links_for_anyone: true, ..Default::default() }, "permission_denied"),
        (Trouble { is_full: true, ..Default::default() }, "resource_exhausted"),
        (Trouble { fail_links: Some(503), ..Default::default() }, "unavailable"),
    ];
    for (trouble, code) in troubles {
        server.mock.state().trouble = trouble;
        let refused = server.rpc("CreateShare", share(&note)).await;
        assert_eq!(refused["code"], code, "{refused}");
        server.mock.state().trouble = Default::default();
        assert_eq!(server.mock.state().names(), [""; 0]);
    }
    assert_eq!(server.rpc("ListShares", json!({})).await, json!({}));

    // Left halfway: listed without a link, and removed later.
    server.mock.state().trouble.fail = Some(("DELETE", 503));
    server.mock.state().trouble.fail_links = Some(503);
    server.rpc("CreateShare", share(&note)).await;
    let listed = server.rpc("ListShares", json!({})).await["shares"][0].clone();
    assert_eq!((&listed["documentId"], &listed["url"]), (&json!(note), &Value::Null));
    server.mock.state().trouble = Default::default();
    assert_eq!(server.rpc("DeleteShare", json!({ "documentId": note })).await, json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_microsoft_app_there_is_no_such_service() {
    assert_eq!(MOCK_ENV, mock_onedrive::ENV);
    let front = front(&tempfile::tempdir().unwrap(), None).await;
    assert_eq!(front.rpc("ShareService/ListStorageAccounts", json!({})).await, "node");
}
