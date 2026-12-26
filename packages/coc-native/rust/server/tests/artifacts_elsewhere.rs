//! An `artifact://<id>` link in a chat that runs on another server is read
//! there, over the event channel.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::remote::Remote;
use crate::common::{Answers, Front};
use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::PeerEvent;
use coc_native_core::peer_channel::{HandleFuture, Inbound, Options, Peer, PeerChannel};
use coc_native_core::store::documents::Documents;
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::stores::Stores;
use serde_json::{json, Value};

const GET: &str = "FileService/GetFile";

/// The other server, which has the record `note-1` alone. It keeps the calls.
#[derive(Default)]
struct There(Mutex<Vec<(String, Value)>>);

impl Inbound for There {
    fn handle(&self, _: &str, event: PeerEvent) -> HandleFuture {
        let call: Value = serde_json::from_str(&event.payload_json).unwrap();
        let body = BASE64_STANDARD.decode(call["body"].as_str().unwrap()).unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        let method = call["path"].as_str().unwrap().rsplit('/').next().unwrap().to_owned();
        let file = json!({ "path": "there", "name": "Far note" });
        let (status, answer) = match (method.as_str(), body["path"].as_str()) {
            ("GetFile", Some("note-1")) => (200, json!({ "file": file, "content": "far" })),
            ("ListFiles", Some("note-1")) => (200, json!({ "files": [file] })),
            _ => (404, json!({ "code": "not_found", "message": "no such document" })),
        };
        self.0.lock().unwrap().push((method, body));
        let body = BASE64_STANDARD.encode(answer.to_string());
        let answer = json!({ "status": status, "header": {}, "trailer": {}, "body": body });
        Box::pin(async move { Ok(Some(answer.to_string())) })
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_record_of_a_chat_on_another_server_is_read_there() {
    let data = tempfile::tempdir().unwrap();
    let folder = data.path().to_str().unwrap();
    let chats = ChatDatabase::default();
    chats.open(folder).unwrap();
    let links = PeerLinks::default();
    links.open_at("here", None, Some(Duration::from_millis(200))).unwrap();
    let stores = Stores {
        chats: Some(chats.clone()),
        remote_servers: Some(RemoteServers::new(chats.clone(), Default::default())),
        peer_channel: Some(links.clone()),
        ..Stores::default()
    };
    let answers = Answers::from([("data-dir", json!({ "dataDir": folder }).into())]);
    let front = Front::start_with("FILE_SERVICE", stores, answers, None).await;

    let remote = Remote::start("there").await;
    front.store("remote_servers/open", json!({})).await;
    let address = format!("http://127.0.0.1:{}", remote.port);
    let input = json!({ "input": { "kind": "url", "label": "Far box", "url": address } });
    let added = front.store("remote_servers/create", input).await;
    let id = added["result"]["value"]["id"].as_str().unwrap().to_owned();
    let threads = Documents::new(chats.get().unwrap(), "remote-project-chats").unwrap();
    for (link, server) in [("thread-1", id.as_str()), ("thread-2", "gone"), ("thread-3", "local")] {
        let chat = format!("chat-of-{link}");
        let link_json = json!({ "id": link, "serverId": server, "processId": chat });
        threads.put("group-p", link, &link_json.to_string(), 0).unwrap();
    }

    let root = |chat: &str| json!({ "kind": "ROOT_KIND_ARTIFACTS", "name": chat });
    let get = |chat: &str, path: &str| front.rpc(GET, json!({ "root": root(chat), "path": path }));
    assert_eq!(get("chat-of-thread-1", "note-1").await["code"], "unavailable", "not linked yet");

    let mut options = Options::new("there", None);
    options.retry_max = Duration::from_millis(200);
    let there = Arc::new(There::default());
    let other = PeerChannel::open(options, there.clone()).unwrap();
    other.set_peers(vec![Peer { identity: "here".into(), url: front.url() }]);
    let mut read = Value::Null;
    for _ in 0..500 {
        read = get("chat-of-thread-1", "note-1").await;
        if read["code"] != "unavailable" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!((&read["content"], &read["file"]["name"]), (&json!("far"), &json!("Far note")));
    let asked = there.0.lock().unwrap().pop().unwrap();
    let there_root = root("chat-of-thread-1");
    assert_eq!(asked, ("GetFile".into(), json!({ "root": there_root, "path": "note-1" })));

    // The link's own id names the same chat.
    let versions = json!({ "root": root("thread-1"), "path": "note-1", "versions": true });
    let versions = front.rpc("FileService/ListFiles", versions).await;
    assert_eq!(versions["files"][0]["name"], "Far note");
    let asked = there.0.lock().unwrap().pop().unwrap();
    assert_eq!(asked.1["root"], there_root);
    let missing = get("thread-1", "note-2").await;
    assert_eq!(
        (&missing["code"], &missing["message"]),
        (&json!("not_found"), &json!("no such document"))
    );

    // A chat of this server, or of one that is no longer known, has none.
    there.0.lock().unwrap().clear();
    for chat in ["chat-of-thread-2", "chat-of-thread-3", "nobody"] {
        assert_eq!(get(chat, "note-1").await["code"], "not_found", "{chat}");
    }
    assert!(there.0.lock().unwrap().is_empty());
}
