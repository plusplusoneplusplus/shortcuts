//! The WhatsApp connection with a made-up WhatsApp behind it: nothing here
//! reaches the real one, and the sign-in is a file in a temporary folder.

mod common;

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use coc_server::whatsapp_connection::WhatsAppConnection;
use common::Front;
use serde_json::{json, Value};
use tokio::sync::Notify;
use whatsapp::{
    ConnectorObserver, ConnectorOptions, ConnectorStatus as Status, InboundWAMessage, SendOptions,
    WhatsAppBackend, WhatsAppError, WhatsAppGroup, WhatsAppOutboundMedia,
};

/// The made-up WhatsApp: what it was asked, and what it fails next.
#[derive(Default)]
struct Phone {
    calls: Vec<String>,
    failures: VecDeque<(String, WhatsAppError)>,
    sent: usize,
    groups: usize,
    observer: Option<Arc<dyn ConnectorObserver>>,
    /// Holds back the next start, or the next group, until notified.
    hold: Option<Arc<Notify>>,
}

struct Bot {
    phone: Arc<Mutex<Phone>>,
    observer: Arc<dyn ConnectorObserver>,
}

impl Bot {
    fn call(&self, op: &str, text: String) -> Result<(), WhatsAppError> {
        let mut phone = self.phone.lock().unwrap();
        phone.calls.push(text);
        match phone.failures.iter().position(|(failing, _)| failing == op) {
            Some(at) => Err(phone.failures.remove(at).unwrap().1),
            None => Ok(()),
        }
    }

    async fn held(&self) {
        let hold = self.phone.lock().unwrap().hold.take();
        if let Some(hold) = hold {
            hold.notified().await;
        }
    }
}

#[async_trait]
impl WhatsAppBackend for Bot {
    async fn start(&self) -> Result<(), WhatsAppError> {
        self.observer.on_status_change(Status::Connecting);
        let started = self.call("start", "start".into());
        self.held().await;
        let status = if started.is_ok() { Status::Connected } else { Status::Disconnected };
        self.observer.on_status_change(status);
        started
    }
    async fn stop(&self) {
        let _ = self.call("stop", "stop".into());
        self.observer.on_status_change(Status::Disconnected);
    }
    fn account_key(&self) -> Option<String> {
        Some("account".into())
    }
    async fn list_groups(&self) -> Result<Vec<WhatsAppGroup>, WhatsAppError> {
        self.call("groups", "groups".into())?;
        Ok(vec![WhatsAppGroup { jid: "1@g.us".into(), name: "Home".into() }])
    }
    async fn send(
        &self,
        jid: &str,
        text: &str,
        options: SendOptions,
    ) -> Result<String, WhatsAppError> {
        let reply_to = options.reply_to_id.unwrap_or_default();
        self.call("send", format!("send {jid} {text} {reply_to}"))?;
        let mut phone = self.phone.lock().unwrap();
        phone.sent += 1;
        Ok(format!("S{}", phone.sent))
    }
    async fn react(&self, jid: &str, id: &str, emoji: &str) -> Result<(), WhatsAppError> {
        self.call("react", format!("react {jid} {id} {emoji}"))
    }
    async fn create_group_with(&self, name: &str, _: &[String]) -> Result<String, WhatsAppError> {
        self.observer.on_status_change(Status::CreatingGroup);
        let made = self.call("createGroup", format!("create {name}"));
        self.held().await;
        self.observer.on_status_change(Status::Connected);
        made?;
        let mut phone = self.phone.lock().unwrap();
        phone.groups += 1;
        Ok(format!("9{}@g.us", phone.groups))
    }

    // The connection never asks for these.
    async fn send_media(
        &self,
        _: &str,
        _: WhatsAppOutboundMedia,
        _: SendOptions,
    ) -> Result<String, WhatsAppError> {
        unreachable!()
    }
    async fn edit(&self, _: &str, _: &str, _: &str) -> Result<(), WhatsAppError> {
        unreachable!()
    }
    async fn revoke(&self, _: &str, _: &str) -> Result<(), WhatsAppError> {
        unreachable!()
    }
    async fn mark_read(&self, _: &str, _: &str) -> Result<(), WhatsAppError> {
        unreachable!()
    }
    async fn typing(&self, _: &str) -> Result<(), WhatsAppError> {
        unreachable!()
    }
    async fn add_members(&self, _: &str, _: &[String]) -> Result<Vec<String>, WhatsAppError> {
        unreachable!()
    }
    async fn remove_members(&self, _: &str, _: &[String]) -> Result<Vec<String>, WhatsAppError> {
        unreachable!()
    }
}

fn connection(phone: &Arc<Mutex<Phone>>) -> WhatsAppConnection {
    let phone = Arc::clone(phone);
    WhatsAppConnection::new(Arc::new(
        move |options: ConnectorOptions, observer: Arc<dyn ConnectorObserver>| {
            let folder = options.session_dir.file_name().unwrap().to_str().unwrap();
            let bot =
                format!("bot {} {folder} images={}", options.device_name, options.receive_images);
            let mut state = phone.lock().unwrap();
            state.calls.push(bot);
            state.observer = Some(observer.clone());
            Arc::new(Bot { phone: Arc::clone(&phone), observer })
        },
    ))
}

fn failure(code: &str) -> WhatsAppError {
    match code {
        "Storage" => WhatsAppError::Storage,
        "Start" => WhatsAppError::Start,
        "Send" => WhatsAppError::Send,
        "Timeout" => WhatsAppError::Timeout,
        "Disconnected" => WhatsAppError::Disconnected,
        "Invalid" => WhatsAppError::Invalid,
        "Groups" => WhatsAppError::Groups,
        other => panic!("no failure {other}"),
    }
}

fn status(name: &str) -> Status {
    serde_json::from_value(json!(name)).unwrap()
}

fn inbound(message: &Value) -> InboundWAMessage {
    let text = |key: &str| message[key].as_str().map(str::to_owned);
    InboundWAMessage {
        chat_jid: text("chatJid").unwrap(),
        participant_jid: text("participantJid"),
        from_me: message["fromMe"].as_bool().unwrap(),
        sender_jid: text("senderJid").unwrap(),
        message_id: text("messageId").unwrap(),
        quoted_message_id: text("quotedMessageId"),
        text: text("text").unwrap(),
        sender_name: text("senderName"),
        images: Vec::new(),
    }
}

struct Setup {
    phone: Arc<Mutex<Phone>>,
    front: Front,
    dir: tempfile::TempDir,
}

impl Setup {
    async fn new() -> Setup {
        let phone = Arc::<Mutex<Phone>>::default();
        let front = Front::with_whatsapp(&connection(&phone)).await;
        let setup = Setup { phone, front, dir: tempfile::tempdir().unwrap() };
        setup.configure().await;
        setup
    }

    async fn configure(&self) -> Value {
        self.op("configure", json!({ "dataDir": self.dir.path().to_str().unwrap() })).await
    }

    async fn op(&self, op: &str, body: Value) -> Value {
        self.front.store(&format!("whatsapp/{op}"), body).await["result"].take()
    }

    /// The status and the counters, as Node is told them.
    async fn state(&self) -> Value {
        self.configure().await["state"].take()
    }

    fn folder(&self) -> std::path::PathBuf {
        self.dir.path().join("messaging/whatsapp/native")
    }

    fn observer(&self) -> Option<Arc<dyn ConnectorObserver>> {
        self.phone.lock().unwrap().observer.clone()
    }

    fn hold(&self) -> Arc<Notify> {
        let hold = Arc::new(Notify::new());
        self.phone.lock().unwrap().hold = Some(hold.clone());
        hold
    }

    /// Waits until the phone was asked for `call`.
    async fn asked(&self, call: &str) {
        for _ in 0..500 {
            if self.phone.lock().unwrap().calls.iter().any(|c| c == call) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never asked for {call}");
    }

    /// What Node was told in events of `kind` (`message` or `state`).
    fn told(&self, kind: &str) -> Vec<Value> {
        let got = self.front.node_got().into_iter();
        got.filter(|(path, _)| path.ends_with(&format!("/event/whatsapp-{kind}")))
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(&body).unwrap();
                serde_json::from_str(body[kind].as_str().unwrap()).unwrap()
            })
            .collect()
    }

    /// The next `count` messages Node is told, and any that come right after.
    async fn messages(&self, count: usize) -> Vec<Value> {
        let mut messages = Vec::new();
        for _ in 0..500 {
            messages.extend(self.told("message"));
            if messages.len() >= count {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
        messages.extend(self.told("message"));
        messages
    }
}

/// What Node throws for a failure of the channel.
fn thrown(failure: &Value) -> Value {
    let text = |key: &str| failure[key].as_str().unwrap().to_owned();
    json!({ "failure": match failure["kind"].as_str().unwrap() {
        "not-connected" => "WhatsApp channel is unavailable".to_owned(),
        "messaging" => format!("Messaging operation failed: {} ({}).", text("code"), text("delivery")),
        _ => text("message"),
    } })
}

/// `fixtures/whatsapp-connection.json` is a script and what came of it in Node
/// (coc's `test/server/messaging/whatsapp-connection-parity.test.ts` checks and
/// records it).
#[tokio::test(flavor = "multi_thread")]
async fn runs_one_script_of_a_connection_as_node_does() {
    let file =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/whatsapp-connection.json");
    let script: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let mut setup = Setup::new().await;
    let mut before = setup.state().await;
    let sign_in = setup.folder().join("auth");
    for entry in script["steps"].as_array().unwrap() {
        let step = &entry["step"];
        let answer = if let Some(method) = step["call"].as_str() {
            let method = format!("MessagingService/{method}");
            setup.front.rpc(&method, step["request"].clone()).await
        } else if let Some(op) = step["fail"].as_str() {
            let failing = (op.to_owned(), failure(step["code"].as_str().unwrap()));
            setup.phone.lock().unwrap().failures.push_back(failing);
            Value::Null
        } else if step.get("bot").is_some() {
            let (happens, observer) = (&step["bot"], setup.observer().unwrap());
            if let Some(name) = happens["status"].as_str() {
                observer.on_status_change(status(name));
            }
            if let Some(qr) = happens["qr"].as_str() {
                observer.on_qr(qr);
            }
            if happens.get("message").is_some() {
                observer.on_message(inbound(&happens["message"])).await;
            }
            Value::Null
        } else if step["signIn"] == "write" {
            std::fs::create_dir_all(&sign_in).unwrap();
            std::fs::write(sign_in.join("whatsapp.db"), "x").unwrap();
            Value::Null
        } else if step["signIn"] == "look" {
            sign_in.join("whatsapp.db").exists().into()
        } else if step["savedAgain"] == true {
            setup.op("disconnect", Value::Null).await;
            before["resets"] = json!(-1);
            before["connects"] = json!(0);
            setup.front = Front::with_whatsapp(&connection(&setup.phone)).await;
            Value::Null
        } else {
            let op = step["do"].as_str().unwrap();
            let body =
                json!({ "text": step["text"], "replyTo": step["reply"], "messageId": step["id"] });
            let mut answer = setup.op(op, body).await;
            match answer.get("failure") {
                Some(failure) => thrown(failure),
                None => answer["result"].take(),
            }
        };
        let state = setup.state().await;
        let shown = ["enabled", "deviceName", "groupJid", "groupName", "status", "error", "qr"];
        let status: Value =
            shown.iter().map(|key| ((*key).to_owned(), state[*key].clone())).collect();
        let since = |key: &str| state[key].as_i64().unwrap() - before[key].as_i64().unwrap();
        let mut got = Vec::new();
        if step["bot"].get("message").is_some() {
            got = setup.messages(entry["outcome"]["got"].as_array().unwrap().len()).await;
        }
        for message in &mut got {
            let fields = message.as_object_mut().unwrap();
            assert_eq!(fields.remove("resets"), Some(state["resets"].clone()));
            assert_eq!(fields.remove("images"), Some(json!([])));
        }
        let answer = if step["savedAgain"] == true { status.clone() } else { answer };
        let calls = std::mem::take(&mut setup.phone.lock().unwrap().calls);
        let outcome = json!({
            "answer": answer, "status": status, "calls": calls, "got": got,
            "saved": std::fs::read_to_string(setup.folder().join("config.json")).ok(),
            "resets": since("resets"), "connects": since("connects"),
        });
        assert_eq!(outcome, entry["outcome"], "{step}");
        before = state;
    }
}

fn connected(status: &Value) -> bool {
    status["status"] == "connected"
}

/// A connection that is up, with group `1@g.us` chosen.
async fn ready() -> Setup {
    let setup = Setup::new().await;
    let config = json!({ "enabled": true, "groupJid": "1@g.us" });
    let answer = setup.op("update", json!({ "config": config })).await;
    assert!(connected(&answer["state"]), "{answer}");
    setup.phone.lock().unwrap().calls.clear();
    setup
}

#[tokio::test(flavor = "multi_thread")]
async fn node_is_told_the_newest_state() {
    let setup = ready().await;
    setup.observer().unwrap().on_qr("code");
    let newest = setup.state().await;
    assert_eq!((&newest["qr"], &newest["accountKey"]), (&json!("code"), &json!("account")));
    for _ in 0..500 {
        if setup.told("state").last() == Some(&newest) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("Node was not told");
}

/// A group that WhatsApp makes after the setup changed never replaces it.
#[tokio::test(flavor = "multi_thread")]
async fn a_group_made_too_late_is_not_chosen() {
    let choose = json!({ "config": { "groupJid": "2@g.us" } });
    let away = json!({ "config": { "enabled": false } });
    for (op, body) in [
        ("update", choose),
        ("update", away),
        ("connect", json!({ "repair": false })),
        ("connect", json!({ "repair": true })),
        ("disconnect", Value::Null),
    ] {
        let setup = ready().await;
        let made = setup.hold();
        let creating = setup.op("create-group", json!({ "name": "Late" }));
        let changing = async {
            setup.asked("create Late").await;
            let changed = setup.op(op, body.clone()).await;
            made.notify_one();
            changed["state"]["groupJid"].clone()
        };
        let (created, group) = tokio::join!(creating, changing);
        assert_eq!(created["failure"]["kind"], "messaging", "{op} {body}: {created}");
        assert_eq!(created["failure"]["delivery"], "Unknown");
        assert_eq!(setup.state().await["groupJid"], group, "{op} {body}");
        let saved = std::fs::read_to_string(setup.folder().join("config.json")).unwrap();
        assert!(!saved.contains("Late"), "{saved}");
    }
}

/// A connect that a newer one replaces ends without an error, and the new one
/// forgets the sign-in only once the old one let go of it.
#[tokio::test(flavor = "multi_thread")]
async fn a_newer_connect_replaces_one_that_still_starts() {
    let setup = Setup::new().await;
    let sign_in = setup.folder().join("auth");
    std::fs::create_dir_all(&sign_in).unwrap();
    std::fs::write(sign_in.join("whatsapp.db"), "x").unwrap();
    let _never = setup.hold();
    let first = setup.op("update", json!({ "config": { "enabled": true } }));
    let second = async {
        setup.asked("start").await;
        assert!(sign_in.join("whatsapp.db").exists());
        setup.op("connect", json!({ "repair": true })).await
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!((first.get("failure"), second.get("failure")), (None, None));
    assert!(connected(&second["state"]), "{second}");
    assert!(!sign_in.exists());
    let calls = setup.phone.lock().unwrap().calls.clone();
    let bot = "bot CoC auth images=true";
    assert_eq!(calls, [bot, "start", "stop", bot, "start"]);

    // Turned off while it starts, it stays off.
    let _never = setup.hold();
    setup.phone.lock().unwrap().calls.clear();
    let connect = setup.op("connect", Value::Null);
    let off = async {
        setup.asked("start").await;
        setup.op("update", json!({ "config": { "enabled": false } })).await
    };
    let (connect, _) = tokio::join!(connect, off);
    assert_eq!(connect.get("failure"), None);
    assert_eq!(setup.state().await["status"], "disconnected");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_repair_never_follows_a_link() {
    let setup = ready().await;
    let elsewhere = setup.dir.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::write(elsewhere.join("keep"), "safe").unwrap();
    std::os::unix::fs::symlink(&elsewhere, setup.folder().join("auth")).unwrap();
    let answer = setup.op("connect", json!({ "repair": true })).await;
    assert_eq!(answer["failure"]["message"], "WhatsApp auth path is not a directory");
    assert_eq!(answer["state"]["error"], "WhatsApp auth path is not a directory");
    assert!(elsewhere.join("keep").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_that_cannot_be_read_are_not_replaced() {
    let setup = Setup::new().await;
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("messaging/whatsapp/native");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("config.json"), "{\"enabled\":\"yes\"}").unwrap();
    let front = Front::with_whatsapp(&connection(&setup.phone)).await;
    let body = json!({ "dataDir": dir.path().to_str().unwrap() });
    let answer = front.store("whatsapp/configure", body).await;
    let message = "Cannot read WhatsApp configuration: Invalid WhatsApp configuration";
    assert_eq!(answer["result"]["failure"]["message"], message);
}
