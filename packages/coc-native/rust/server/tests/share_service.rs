//! `ShareService` from the sign-in to the link, for a personal and a work
//! account. What holds for any provider runs with each of [`Cloud`]: the mock
//! OneDrive (`mock-onedrive`), a minimal one in memory (`memory_storage`) and
//! buckets (`bucket_server`).

#[path = "bucket_server/mod.rs"]
mod bucket_server;
#[path = "memory_storage/mod.rs"]
mod memory_storage;

use std::sync::Arc;

use crate::common::{Answers, Front};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use bucket_server::{BucketServer, BUCKET, SECRET};
use coc_native_core::canvas::CanvasStore;
use coc_native_core::cloud_storage::buckets::Service;
use coc_native_core::transcripts::json::Json;
use coc_server::storage_accounts::buckets;
use coc_server::storage_accounts::microsoft::{App, MOCK_ENV};
use coc_server::storage_accounts::provider::StorageApp;
use coc_server::stores::Stores;
use hyper::Method;
use memory_storage::Memory;
use mock_onedrive::{MockOneDrive, Trouble, PERSONAL, WORK};
use serde_json::{json, Value};

const WAITING: &str = "STORAGE_SIGN_IN_STATE_WAITING";
const NOTE: &str = r#""type":"code","title":"Plan","content":"One","editor":"user""#;
const FAILED: &str = "STORAGE_SIGN_IN_STATE_FAILED";

/// A provider, as a test sees it from its own side.
enum Cloud {
    OneDrive(MockOneDrive),
    Memory(Memory),
    Bucket(BucketServer),
}

/// The two people that each provider with a sign-in has.
#[derive(Clone, Copy)]
enum Who {
    Personal,
    Work,
}

impl Cloud {
    async fn onedrive() -> Self {
        Self::OneDrive(MockOneDrive::start(0).await.unwrap())
    }

    async fn bucket(service: Service) -> Self {
        Self::Bucket(BucketServer::start(service).await)
    }

    /// Those that people sign in to.
    async fn each_with_sign_in() -> [Self; 2] {
        [Self::onedrive().await, Self::Memory(Memory::default())]
    }

    fn app(&self) -> Arc<dyn StorageApp> {
        match self {
            Self::OneDrive(mock) => Arc::new(App::of_mock(mock.address())),
            Self::Memory(memory) => Arc::new(memory.clone()),
            Self::Bucket(server) => {
                Arc::new(buckets::App::of_mock(server.service, &server.address))
            }
        }
    }

    fn provider(&self) -> [&'static str; 2] {
        match self {
            Self::OneDrive(_) => ["onedrive", "OneDrive"],
            Self::Memory(_) => ["memory", "Memory"],
            Self::Bucket(server) => [server.service.id(), server.service.name()],
        }
    }

    fn login(&self, who: Who) -> &'static str {
        match (self, who) {
            (Self::OneDrive(_), Who::Personal) => PERSONAL.login,
            (Self::OneDrive(_), Who::Work) => WORK.login,
            (Self::Memory(_), Who::Personal) => memory_storage::PERSONAL.login,
            (Self::Memory(_), Who::Work) => memory_storage::WORK.login,
            (Self::Bucket(_), _) => unreachable!("nobody signs in to a bucket"),
        }
    }

    async fn opened(&self, share: &Value) -> Option<Vec<u8>> {
        let url = share["url"].as_str().unwrap_or_else(|| panic!("{share}"));
        match self {
            Self::OneDrive(mock) => mock.state().opened(url),
            Self::Memory(memory) => memory.state().opened(url),
            Self::Bucket(server) => server.opened(url).await,
        }
    }

    fn names(&self) -> Vec<String> {
        match self {
            Self::OneDrive(mock) => {
                mock.state().names().iter().map(|name| name.to_string()).collect()
            }
            Self::Memory(memory) => memory.state().names(),
            Self::Bucket(server) => server.names(),
        }
    }

    fn sign_everyone_out(&self) {
        match self {
            Self::OneDrive(mock) => mock.state().sign_everyone_out(),
            Self::Memory(memory) => memory.state().sign_everyone_out(),
            Self::Bucket(_) => unreachable!("nobody signs in to a bucket"),
        }
    }

    /// Whether it makes links, and deletes files.
    fn works(&self, links: bool, deletes: bool) {
        match self {
            Self::OneDrive(mock) => {
                mock.state().trouble = Trouble {
                    fail_links: (!links).then_some(503),
                    fail: (!deletes).then_some(("DELETE", 503)),
                    ..Default::default()
                };
            }
            Self::Memory(memory) => {
                let mut state = memory.state();
                (state.fail_links, state.fail_deletes) = (!links, !deletes);
            }
            Self::Bucket(server) => {
                assert!(links, "a link takes no request");
                server.state().fail = (!deletes).then_some((Method::DELETE, 500));
            }
        }
    }
}

struct Server {
    front: Front,
    cloud: Cloud,
    dir: tempfile::TempDir,
}

impl Server {
    async fn start(cloud: Cloud) -> Self {
        let dir = tempfile::tempdir().unwrap();
        Self { front: front(&dir, vec![cloud.app()]).await, cloud, dir }
    }

    /// One for each provider that people sign in to.
    async fn each_with_sign_in() -> Vec<Self> {
        let mut servers = Vec::new();
        for cloud in Cloud::each_with_sign_in().await {
            servers.push(Self::start(cloud).await);
        }
        servers
    }

    async fn each_bucket() -> Vec<Self> {
        let mut servers = Vec::new();
        for service in [Service::S3, Service::Azure, Service::Google] {
            servers.push(Self::start(Cloud::bucket(service).await).await);
        }
        servers
    }

    /// One for each provider, with an account that is connected.
    async fn each() -> Vec<(Self, Value)> {
        let mut servers = Vec::new();
        for server in Self::each_with_sign_in().await {
            let account = server.connect(Who::Personal).await;
            servers.push((server, account));
        }
        for server in Self::each_bucket().await {
            let account = server.connect_bucket("EXPIRING").await["id"].clone();
            servers.push((server, account));
        }
        servers
    }

    fn bucket(&self) -> &BucketServer {
        let Cloud::Bucket(server) = &self.cloud else { unreachable!("not a bucket") };
        server
    }

    async fn fill_in(&self, answers: Value, links: &str) -> Value {
        let form = json!({
            "providerId": self.cloud.provider()[0], "fields": answers,
            "links": format!("STORAGE_LINKS_{links}"),
        });
        self.rpc("CreateStorageAccount", form).await
    }

    /// Connects the bucket, and answers its account.
    async fn connect_bucket(&self, links: &str) -> Value {
        let connected = self.fill_in(self.bucket().answers(), links).await;
        assert!(connected["account"].is_object(), "{connected}");
        connected["account"].clone()
    }

    /// One with the mock OneDrive.
    async fn onedrive() -> (Self, MockOneDrive) {
        let mock = MockOneDrive::start(0).await.unwrap();
        (Self::start(Cloud::OneDrive(mock.clone())).await, mock)
    }

    async fn rpc(&self, method: &str, request: Value) -> Value {
        self.front.rpc(&format!("ShareService/{method}"), request).await
    }

    async fn ask(&self) -> Value {
        let asked = json!({ "providerId": self.cloud.provider()[0] });
        let sign_in = self.rpc("CreateStorageSignIn", asked).await["signIn"].clone();
        assert_eq!(sign_in["state"], WAITING, "{sign_in}");
        assert_eq!(sign_in["providerId"], self.cloud.provider()[0]);
        sign_in
    }

    /// `who` answers the sign-in page; `None` doesn't get in. Answers how it
    /// ended.
    async fn answer(&self, sign_in: &Value, who: Option<Who>) -> Value {
        let page = sign_in["verificationUri"].as_str().unwrap();
        match &self.cloud {
            Cloud::OneDrive(mock) => {
                assert!(page.starts_with(mock.address()), "{page}");
                let who = who.map(|who| match who {
                    Who::Personal => &PERSONAL,
                    Who::Work => &WORK,
                });
                assert!(mock.state().answer(sign_in["userCode"].as_str().unwrap(), who));
            }
            Cloud::Memory(_) => {
                assert_eq!((page, &sign_in["userCode"]), (memory_storage::PAGE, &Value::Null));
                let code = who.map_or("wrong", |who| match who {
                    Who::Personal => memory_storage::PERSONAL.code,
                    Who::Work => memory_storage::WORK.code,
                });
                let entered = json!({ "id": sign_in["id"], "code": code });
                assert_eq!(self.rpc("AnswerStorageSignIn", entered).await, json!({}));
            }
            Cloud::Bucket(_) => unreachable!("nobody signs in to a bucket"),
        }
        loop {
            let now = self.rpc("GetStorageSignIn", json!({ "id": sign_in["id"] })).await;
            if now["signIn"]["state"] != WAITING {
                return now["signIn"].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// Connects `who`, and answers the account's id.
    async fn connect(&self, who: Who) -> Value {
        let done = self.answer(&self.ask().await, Some(who)).await;
        assert_eq!(done["account"]["login"], self.cloud.login(who), "{done}");
        assert_eq!(done["account"]["providerId"], self.cloud.provider()[0]);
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
        self.artifact(NOTE)
    }

    fn change(&self, id: &str, content: &str) {
        let parts: Vec<String> =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(id).unwrap()).unwrap();
        let store = CanvasStore::new(self.dir.path().to_str().unwrap());
        let input = Json::parse(&json!({ "content": content }).to_string()).unwrap();
        let now = "2026-12-24T00:00:01.000Z";
        coc_native_core::canvas::edits::save(&store, "repo", &parts[2], &input, now).unwrap();
    }

    async fn opened(&self, share: &Value) -> Option<String> {
        self.cloud.opened(share).await.map(|bytes| String::from_utf8(bytes).unwrap())
    }
}

async fn front(dir: &tempfile::TempDir, apps: Vec<Arc<dyn StorageApp>>) -> Front {
    let stores = Stores { storage_apps: apps, ..Stores::default() };
    let data_dir = json!({ "dataDir": dir.path() });
    let answers = Answers::from([("data-dir", data_dir.into())]);
    Front::start_with("COMMENT_SERVICE", stores, answers, None).await
}

fn document_id(workspace: &str, artifact: &str) -> String {
    URL_SAFE_NO_PAD.encode(json!(["a", workspace, artifact]).to_string())
}

#[tokio::test(flavor = "multi_thread")]
async fn an_artifact_is_shared_updated_and_no_longer_shared() {
    for (server, account) in Server::each().await {
        let listed = server.rpc("ListStorageAccounts", json!({})).await;
        assert_eq!(listed["accounts"][0]["id"], account, "{listed}");

        let note = server.note();
        let of_note = json!({ "documentId": note });
        let asked = json!({ "documentId": note, "accountId": account });
        let share = server.rpc("CreateShare", asked.clone()).await["share"].clone();
        assert_eq!(share["documentId"], note.as_str(), "{share}");
        assert_eq!(share["accountId"], account);
        assert_eq!(share["audience"], "SHARE_AUDIENCE_ANYONE");
        assert_eq!(server.opened(&share).await.unwrap(), "One");
        assert_eq!(server.cloud.names(), ["Plan.txt"]);
        assert_eq!(server.rpc("CreateShare", asked).await["code"], "already_exists");

        server.change(&note, "Two");
        let listed = server.rpc("ListShares", of_note.clone()).await;
        assert_eq!(listed["shares"][0]["isOutOfDate"], true);
        assert_eq!(server.opened(&share).await.unwrap(), "One");
        let updated = server.rpc("UpdateShare", of_note.clone()).await["share"].clone();
        assert_eq!(updated, share);
        assert_eq!(server.opened(&share).await.unwrap(), "Two");
        let other = json!({ "documentId": document_id("elsewhere", "x") });
        assert_eq!(server.rpc("ListShares", other).await, json!({}));

        let in_use = server.rpc("DeleteStorageAccount", json!({ "id": account })).await;
        assert_eq!(in_use["code"], "failed_precondition");
        assert_eq!(server.rpc("DeleteShare", of_note.clone()).await, json!({}));
        assert_eq!(server.opened(&share).await, None);
        assert_eq!(server.cloud.names(), [""; 0]);
        assert_eq!(server.rpc("ListShares", json!({})).await, json!({}));
        assert_eq!(server.rpc("DeleteShare", of_note).await["code"], "not_found");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_artifacts_folder_is_named_and_sharing_can_still_be_stopped() {
    for (server, account) in Server::each().await {
        let [shared, other] = [(); 2].map(|()| server.artifact_of("group-a", NOTE));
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
        assert_eq!(server.opened(&share).await.unwrap(), "One");
        assert_eq!(server.rpc("DeleteShare", of_shared).await, json!({}));
        assert_eq!(server.opened(&share).await, None);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn both_kinds_of_accounts_are_connected_at_once() {
    for server in Server::each_with_sign_in().await {
        let (personal, work) =
            (server.connect(Who::Personal).await, server.connect(Who::Work).await);
        let listed = server.rpc("ListStorageAccounts", json!({})).await;
        let anyone = "SHARE_AUDIENCE_ANYONE";
        let organization = "SHARE_AUDIENCE_ORGANIZATION";
        assert_eq!(listed["accounts"][0]["audiences"], json!([anyone]));
        assert_eq!(listed["accounts"][1]["audiences"], json!([organization, anyone]));

        let note = server.note();
        let asked = json!({ "documentId": note, "accountId": personal, "audience": organization });
        assert_eq!(server.rpc("CreateShare", asked).await["code"], "invalid_argument");
        let asked = json!({ "documentId": note, "accountId": work });
        let share = server.rpc("CreateShare", asked).await["share"].clone();
        assert_eq!(share["audience"], organization);

        // The other one goes; the tokens of this one are renewed.
        assert_eq!(server.rpc("DeleteStorageAccount", json!({ "id": personal })).await, json!({}));
        if let Cloud::OneDrive(mock) = &server.cloud {
            mock.state().expire_tokens();
        }
        server.change(&note, "Two");
        let updated = server.rpc("UpdateShare", json!({ "documentId": note })).await;
        assert_eq!(updated["share"], share, "{updated}");
        let asked = json!({ "documentId": server.note(), "accountId": personal });
        assert_eq!(server.rpc("CreateShare", asked).await["code"], "failed_precondition");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn accounts_and_shares_outlive_the_server_and_a_new_sign_in_renews_one() {
    for mut server in Server::each_with_sign_in().await {
        let account = server.connect(Who::Work).await;
        let note = server.note();
        let of_note = json!({ "documentId": note });
        let asked = json!({ "documentId": note, "accountId": account });
        let share = server.rpc("CreateShare", asked).await["share"].clone();

        server.front = front(&server.dir, vec![server.cloud.app()]).await;
        assert_eq!(server.rpc("UpdateShare", of_note.clone()).await["share"], share);

        server.cloud.sign_everyone_out();
        let refused = server.rpc("DeleteShare", of_note.clone()).await;
        assert_eq!(refused["code"], "failed_precondition");
        assert!(refused["message"].as_str().unwrap().contains("sign in again"), "{refused}");
        assert_eq!(server.connect(Who::Work).await, account);
        let accounts = server.rpc("ListStorageAccounts", json!({})).await;
        assert_eq!(accounts["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(server.rpc("DeleteShare", of_note).await, json!({}));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_mock_keeps_its_files_apart_and_its_secrets_private() {
    let (server, _) = Server::onedrive().await;
    server.connect(Who::Work).await;
    // Nothing of a mock is among a real account's files, and no other user
    // reads the secrets.
    let folder = server.dir.path().join("storage-mock");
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
async fn a_sign_in_that_fails_or_is_cancelled_connects_nothing() {
    for server in Server::each_with_sign_in().await {
        let failed = server.answer(&server.ask().await, None).await;
        assert_eq!(failed["state"], FAILED);
        assert_ne!(failed["error"], Value::Null);

        let cancelled = json!({ "id": server.ask().await["id"] });
        assert_eq!(server.rpc("DeleteStorageSignIn", cancelled.clone()).await, json!({}));
        for method in ["GetStorageSignIn", "DeleteStorageSignIn"] {
            assert_eq!(server.rpc(method, cancelled.clone()).await["code"], "not_found");
        }
        let accounts = server.rpc("ListStorageAccounts", json!({})).await;
        assert_eq!(accounts["accounts"], Value::Null);
        for unknown in [json!({}), json!({ "providerId": "floppy" })] {
            let refused = server.rpc("CreateStorageSignIn", unknown).await;
            assert_eq!(refused["code"], "invalid_argument");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_code_is_taken_once_and_only_by_a_sign_in_that_waits_for_one() {
    for server in Server::each_with_sign_in().await {
        let sign_in = server.ask().await;
        let answer = json!({ "id": sign_in["id"], "code": "work" });
        if matches!(server.cloud, Cloud::Memory(_)) {
            assert_eq!(server.rpc("AnswerStorageSignIn", answer.clone()).await, json!({}));
        }
        let refused = server.rpc("AnswerStorageSignIn", answer).await;
        assert_eq!(refused["code"], "failed_precondition");
        let empty = server.rpc("AnswerStorageSignIn", json!({ "id": sign_in["id"] })).await;
        assert_eq!(empty["code"], "invalid_argument");
        let unknown = server.rpc("AnswerStorageSignIn", json!({ "id": "x", "code": "work" }));
        assert_eq!(unknown.await["code"], "not_found");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_onedrive_does_not_accept_leaves_no_credential() {
    let (server, mock) = Server::onedrive().await;
    let declined = server.answer(&server.ask().await, None).await;
    assert_eq!(declined["error"], "Microsoft or your organization declined the sign-in");

    // Signed in, but OneDrive refuses: the credential goes again.
    mock.state().trouble.fail = Some(("GET", 403));
    let failed = server.answer(&server.ask().await, Some(Who::Work)).await;
    assert_eq!(failed["state"], FAILED, "{failed}");
    let secrets = server.dir.path().join("storage-mock/storage-secrets.json");
    let secrets = std::fs::read_to_string(secrets).unwrap_or_default();
    assert!(!secrets.contains(WORK.object_id), "{secrets}");
}

#[tokio::test(flavor = "multi_thread")]
async fn several_providers_are_offered_side_by_side() {
    let clouds = Cloud::each_with_sign_in().await;
    let dir = tempfile::tempdir().unwrap();
    let front = front(&dir, clouds.iter().map(Cloud::app).collect()).await;
    let listed = front.rpc("ShareService/ListStorageAccounts", json!({})).await;
    let named = |cloud: &Cloud| {
        let [id, name] = cloud.provider();
        json!({ "id": id, "name": name })
    };
    assert_eq!(listed["providers"], json!(clouds.each_ref().map(named)));

    let [onedrive, memory] = clouds;
    let mut server = Server { front, cloud: onedrive, dir };
    let first = server.connect(Who::Personal).await;
    let first_note = server.note();
    let asked = json!({ "documentId": first_note, "accountId": first });
    let first_share = server.rpc("CreateShare", asked).await["share"].clone();
    let onedrive = std::mem::replace(&mut server.cloud, memory);
    let second = server.connect(Who::Personal).await;
    let asked = json!({ "documentId": server.note(), "accountId": second });
    let second_share = server.rpc("CreateShare", asked).await["share"].clone();
    assert!(onedrive.opened(&first_share).await.is_some());
    assert_eq!(server.opened(&second_share).await.unwrap(), "One");
    let of_first = json!({ "documentId": first_note });
    assert_eq!(server.rpc("DeleteShare", of_first).await, json!({}));
    assert_eq!((onedrive.names().len(), server.cloud.names().len()), (0, 1));
}

#[tokio::test(flavor = "multi_thread")]
async fn what_cannot_be_shared_says_why() {
    for (server, account) in Server::each().await {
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
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_onedrive_refuses_says_why_and_leaves_no_copy() {
    let (server, mock) = Server::onedrive().await;
    let account = server.connect(Who::Personal).await;
    let note = server.note();
    let troubles = [
        (Trouble { no_links_for_anyone: true, ..Default::default() }, "permission_denied"),
        (Trouble { is_full: true, ..Default::default() }, "resource_exhausted"),
        (Trouble { fail_links: Some(503), ..Default::default() }, "unavailable"),
    ];
    for (trouble, code) in troubles {
        mock.state().trouble = trouble;
        let refused =
            server.rpc("CreateShare", json!({ "documentId": note, "accountId": account })).await;
        assert_eq!(refused["code"], code, "{refused}");
        mock.state().trouble = Default::default();
        assert_eq!(server.cloud.names(), [""; 0]);
    }
    assert_eq!(server.rpc("ListShares", json!({})).await, json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_copy_left_halfway_is_listed_and_can_be_removed() {
    for server in Server::each_with_sign_in().await {
        let account = server.connect(Who::Personal).await;
        let note = server.note();
        server.cloud.works(false, false);
        let asked = json!({ "documentId": note, "accountId": account });
        assert_eq!(server.rpc("CreateShare", asked).await["code"], "unavailable");
        let listed = server.rpc("ListShares", json!({})).await["shares"][0].clone();
        assert_eq!((&listed["documentId"], &listed["url"]), (&json!(note), &Value::Null));
        server.cloud.works(true, true);
        assert_eq!(server.rpc("DeleteShare", json!({ "documentId": note })).await, json!({}));
        assert_eq!(server.cloud.names(), [""; 0]);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_web_page_is_shared_as_the_pdf_of_what_it_shows() {
    let server = Server::start(Cloud::Memory(Memory::default())).await;
    let account = server.connect(Who::Personal).await;
    // Something on this machine that the page must not get to.
    let private = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    private.set_nonblocking(true).unwrap();
    let url = format!("http://{}/", private.local_addr().unwrap());
    let content = format!(
        "<p id=a></p><img src='{url}'><iframe src='{url}'></iframe>\
         <script>a.textContent='Drawn'; fetch('{url}', {{mode:'no-cors'}}); \
         new WebSocket('{url}'.replace('http','ws')); open('{url}')</script>"
    );
    let page = server.artifact(&format!(
        r#""type":"html","title":"Report","content":{},"editor":"user""#,
        json!(content)
    ));
    let share =
        server.rpc("CreateShare", json!({ "documentId": page, "accountId": account })).await;
    if share["code"] == "failed_precondition" {
        let message = share["message"].as_str().unwrap();
        assert!(message.contains("Chrom"), "{message}");
        return;
    }
    assert!(server.cloud.opened(&share["share"]).await.unwrap().starts_with(b"%PDF"));
    assert_eq!(server.cloud.names(), ["Report.pdf"]);
    let reached = private.accept();
    assert!(reached.is_err(), "the page reached {reached:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_provider_there_is_no_such_service() {
    assert_eq!(MOCK_ENV, mock_onedrive::ENV);
    let front = front(&tempfile::tempdir().unwrap(), Vec::new()).await;
    assert_eq!(front.rpc("ShareService/ListStorageAccounts", json!({})).await, "node");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bucket_is_connected_with_a_form_and_its_key_is_kept_apart() {
    for mut server in Server::each_bucket().await {
        let listed = server.rpc("ListStorageAccounts", json!({})).await;
        let fields = listed["providers"][0]["fields"].as_array().unwrap().clone();
        let answers = server.bucket().answers();
        for field in &fields {
            let is_given = answers.get(field["id"].as_str().unwrap()).is_some();
            assert!(is_given || field["isOptional"] == true, "{field}");
        }
        let account = server.connect_bucket("EXPIRING").await;
        assert_eq!(account["links"], "STORAGE_LINKS_EXPIRING");
        assert_eq!(account["audiences"], json!(["SHARE_AUDIENCE_ANYONE"]));
        assert!(account["login"].as_str().unwrap().ends_with(BUCKET), "{account}");
        assert_eq!(server.cloud.names(), [""; 0], "the test file is gone");

        let folder = server.dir.path().join("storage-mock");
        let read = |name: &str| std::fs::read_to_string(folder.join(name)).unwrap();
        let accounts = read("storage-accounts.json");
        assert!(!accounts.contains(SECRET) && !accounts.contains("PRIVATE KEY"), "{accounts}");
        let keys = read("storage-keys.json");
        assert!(keys.contains(SECRET) || keys.contains("PRIVATE KEY"));

        // It works after a restart, and a second time it is the same account.
        let asked = json!({ "documentId": server.note(), "accountId": account["id"] });
        server.front = front(&server.dir, vec![server.cloud.app()]).await;
        let share = server.rpc("CreateShare", asked).await["share"].clone();
        assert_eq!(server.opened(&share).await.unwrap(), "One");
        assert_eq!(server.connect_bucket("EXPIRING").await["id"], account["id"]);
        let listed = server.rpc("ListStorageAccounts", json!({})).await;
        assert_eq!(listed["accounts"].as_array().unwrap().len(), 1);

        let of_note = json!({ "documentId": share["documentId"] });
        assert_eq!(server.rpc("DeleteShare", of_note).await, json!({}));
        let gone = server.rpc("DeleteStorageAccount", json!({ "id": account["id"] })).await;
        assert_eq!(gone, json!({}));
        let keys = read("storage-keys.json");
        assert!(!keys.contains(SECRET) && !keys.contains("PRIVATE KEY"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_private_bucket_has_links_that_end_and_can_be_made_again() {
    for server in Server::each_bucket().await {
        let account = server.connect_bucket("EXPIRING").await["id"].clone();
        let asked = json!({ "documentId": server.note(), "accountId": account });
        let share = server.rpc("CreateShare", asked).await["share"].clone();
        let end: u64 = share["expiresAt"].as_str().unwrap().parse().unwrap();
        let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64;
        let week = 7 * 24 * 3600 * 1000;
        assert!((now + week - 60_000..=now + week).contains(&end), "{end}");
        let bare = share["url"].as_str().unwrap().split('?').next().unwrap();
        assert_eq!(server.cloud.opened(&json!({ "url": bare })).await, None);

        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let of_note = json!({ "documentId": share["documentId"] });
        let renewed = server.rpc("RenewShare", of_note).await["share"].clone();
        assert!(renewed["expiresAt"].as_str().unwrap().parse::<u64>().unwrap() > end);
        assert_ne!(renewed["url"], share["url"]);
        for link in [&renewed, &share] {
            assert_eq!(server.opened(link).await.unwrap(), "One");
        }
        assert_eq!(server.rpc("ListShares", json!({})).await["shares"], json!([renewed]));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_public_bucket_has_links_that_stay() {
    for server in Server::each_bucket().await {
        server.bucket().state().anyone_reads = true;
        let account = server.connect_bucket("PERMANENT").await;
        assert_eq!(account["links"], "STORAGE_LINKS_PERMANENT");
        let titled = r#""type":"code","title":"Größe & 计划 #1?","content":"One","editor":"user""#;
        let note = server.artifact(titled);
        let asked = json!({ "documentId": note, "accountId": account["id"] });
        let share = server.rpc("CreateShare", asked).await["share"].clone();
        assert_eq!(share["expiresAt"], Value::Null, "{share}");
        assert!(!share["url"].as_str().unwrap().contains('?'), "{share}");
        assert_eq!(server.opened(&share).await.unwrap(), "One");
        {
            let state = server.bucket().state();
            let file = state.files.values().next().unwrap();
            let kept = (file.content_type.as_str(), file.cache_control.as_str());
            assert_eq!(kept, ("text/plain; charset=utf-8", "no-cache"));
        }
        let of_note = json!({ "documentId": note });
        let refused = server.rpc("RenewShare", of_note.clone()).await;
        assert_eq!(refused["code"], "failed_precondition");

        // The bucket is made private: the old link is dead until a new one.
        server.bucket().state().anyone_reads = false;
        server.connect_bucket("EXPIRING").await;
        assert_eq!(server.opened(&share).await, None);
        let renewed = server.rpc("RenewShare", of_note).await["share"].clone();
        assert_eq!(server.opened(&renewed).await.unwrap(), "One");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bucket_can_have_its_public_address_elsewhere() {
    let server = Server::start(Cloud::bucket(Service::S3).await).await;
    server.bucket().state().anyone_reads = true;
    let mut answers = server.bucket().answers();
    // Another host that leads to the same bucket.
    let public = format!("{}/{BUCKET}/", server.bucket().address);
    answers["publicAddress"] = public.replace("127.0.0.1", "localhost").into();
    let account = server.fill_in(answers, "PERMANENT").await["account"]["id"].clone();
    let asked = json!({ "documentId": server.note(), "accountId": account });
    let share = server.rpc("CreateShare", asked).await["share"].clone();
    let url = share["url"].as_str().unwrap();
    assert!(url.starts_with("http://localhost:") && !url.contains("//coc"), "{url}");
    assert_eq!(reqwest::get(url).await.unwrap().text().await.unwrap(), "One");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bucket_that_does_not_fit_says_what_to_change_and_is_not_connected() {
    for server in Server::each_bucket().await {
        let answers = server.bucket().answers();
        let refused = |reads: bool, lists: bool, links: &'static str| {
            let mut state = server.bucket().state();
            (state.anyone_reads, state.anyone_lists) = (reads, lists);
            server.fill_in(answers.clone(), links)
        };
        for (answer, why) in [
            (refused(false, false, "PERMANENT").await, "Allow anyone to read"),
            (refused(true, true, "PERMANENT").await, "not to list"),
            (refused(true, false, "EXPIRING").await, "never end"),
        ] {
            assert_eq!(answer["code"], "permission_denied", "{answer}");
            assert!(answer["message"].as_str().unwrap().contains(why), "{answer}");
            assert_eq!(server.cloud.names(), [""; 0]);
        }
        let listed = server.rpc("ListStorageAccounts", json!({})).await;
        assert_eq!(listed["accounts"], Value::Null);
        let keys = server.dir.path().join("storage-mock/storage-keys.json");
        assert!(!std::fs::read_to_string(keys).unwrap_or_default().contains("sto"));

        // A wrong answer doesn't replace what works.
        server.bucket().state().anyone_reads = false;
        let account = server.connect_bucket("EXPIRING").await;
        server.bucket().state().fail = Some((Method::PUT, 403));
        let answer = server.fill_in(answers.clone(), "EXPIRING").await;
        assert_eq!(answer["code"], "permission_denied", "{answer}");
        let message = answer["message"].as_str().unwrap();
        assert!(message.ends_with("(MadeUpTrouble)"), "{message}");
        assert!(!message.contains(BUCKET) && !message.contains("http"), "{message}");
        server.bucket().state().fail = None;
        let asked = json!({ "documentId": server.note(), "accountId": account["id"] });
        let share = server.rpc("CreateShare", asked).await["share"].clone();
        assert_eq!(server.opened(&share).await.unwrap(), "One");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_form_with_a_wrong_answer_says_which() {
    for server in Server::each_bucket().await {
        let is_google = server.bucket().service == Service::Google;
        let answers = server.bucket().answers();
        let with = |id: &str, answer: &str| {
            let mut changed = answers.clone();
            changed[id] = answer.into();
            changed
        };
        let name = if server.bucket().service == Service::Azure { "container" } else { "bucket" };
        let mut wrong =
            vec![(with(name, " "), "is missing"), (with(name, "a/../b"), "only the name")];
        if is_google {
            wrong.push((with("serviceAccountKey", "{}"), "isn't the JSON key file"));
            let made_up = r#"{"client_email":"a@b","private_key":"hidden"}"#;
            wrong.push((with("serviceAccountKey", made_up), "check the key"));
        } else {
            wrong.push((with("address", "example.com"), "isn't an address"));
        }
        for (answers, why) in wrong {
            let refused = server.fill_in(answers, "EXPIRING").await;
            assert_eq!(refused["code"], "invalid_argument", "{refused}");
            assert!(refused["message"].as_str().unwrap().contains(why), "{refused}");
            assert!(!refused["message"].as_str().unwrap().contains("hidden"), "{refused}");
        }
        let unset = server.fill_in(answers.clone(), "UNSPECIFIED").await;
        assert_eq!(unset["code"], "invalid_argument");
        let sign_in = json!({ "providerId": server.cloud.provider()[0] });
        let refused = server.rpc("CreateStorageSignIn", sign_in).await;
        assert_eq!(refused["code"], "invalid_argument");
    }
    let (server, _) = Server::onedrive().await;
    assert_eq!(server.fill_in(json!({}), "EXPIRING").await["code"], "invalid_argument");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_could_not_be_deleted_stays_listed() {
    for server in Server::each_bucket().await {
        let account = server.connect_bucket("EXPIRING").await["id"].clone();
        let note = server.note();
        let of_note = json!({ "documentId": note });
        let asked = json!({ "documentId": note, "accountId": account });
        server.rpc("CreateShare", asked).await;
        server.cloud.works(true, false);
        let refused = server.rpc("DeleteShare", of_note.clone()).await;
        assert_eq!(refused["code"], "unavailable", "{refused}");
        let listed = server.rpc("ListShares", json!({})).await;
        assert_eq!(listed["shares"][0]["documentId"], note.as_str(), "{listed}");

        // It is gone already, such as deleted by hand.
        server.cloud.works(true, true);
        server.bucket().state().files.clear();
        assert_eq!(server.rpc("DeleteShare", of_note).await, json!({}));
        assert_eq!(server.rpc("ListShares", json!({})).await, json!({}));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn markdown_is_a_pdf_where_nothing_renders_it() {
    let note = r##""type":"markdown","title":"Plan","content":"# One","editor":"user""##;
    let (server, _) = Server::onedrive().await;
    let account = server.connect(Who::Personal).await;
    let asked = json!({ "documentId": server.artifact(note), "accountId": account });
    let share = server.rpc("CreateShare", asked).await["share"].clone();
    assert_eq!(server.opened(&share).await.unwrap(), "# One");
    assert_eq!(server.cloud.names(), ["Plan.md"]);

    let server = Server::start(Cloud::bucket(Service::S3).await).await;
    let account = server.connect_bucket("EXPIRING").await["id"].clone();
    let asked = json!({ "documentId": server.artifact(note), "accountId": account });
    let share = server.rpc("CreateShare", asked).await;
    if share["code"] == "failed_precondition" {
        assert!(share["message"].as_str().unwrap().contains("Chrom"), "{share}");
        return;
    }
    assert!(server.cloud.opened(&share["share"]).await.unwrap().starts_with(b"%PDF"));
    assert_eq!(server.cloud.names(), ["Plan.pdf"]);
}
