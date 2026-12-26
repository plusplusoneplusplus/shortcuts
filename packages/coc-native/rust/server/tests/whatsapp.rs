//! The WhatsApp connection with a made-up WhatsApp behind it: nothing here
//! reaches the real one, and the sign-in is a file in a temporary folder.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::phone::{connection, inbound, Phone};
use crate::common::Front;
use coc_native_core::ralph::json::Js;
use coc_server::whatsapp_answers::requests::Message;
use coc_server::whatsapp_connection::{Failure, Inbound, Patch, WhatsAppConnection};
use serde_json::{json, Value};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::Notify;
use whatsapp::{ConnectorObserver, ConnectorStatus as Status, WhatsAppError};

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

struct Setup {
    phone: Arc<Mutex<Phone>>,
    whatsapp: WhatsAppConnection,
    heard: UnboundedReceiver<Inbound>,
    front: Front,
    dir: tempfile::TempDir,
}

/// What was heard of a connection.
#[derive(Default)]
struct Heard {
    resets: usize,
    connects: usize,
    messages: Vec<Message>,
}

impl Setup {
    async fn new() -> Setup {
        Self::over(Arc::default(), tempfile::tempdir().unwrap()).await
    }

    async fn over(phone: Arc<Mutex<Phone>>, dir: tempfile::TempDir) -> Setup {
        let whatsapp = connection(&phone);
        let heard = whatsapp.hear();
        whatsapp.configure(dir.path()).unwrap();
        let front = Front::with_whatsapp(&whatsapp).await;
        Setup { phone, whatsapp, heard, front, dir }
    }

    fn status(&self) -> Value {
        plain(&self.whatsapp.status())
    }

    async fn update(&self, patch: Value) -> Result<(), Failure> {
        self.whatsapp.update(Patch::parse(&Js::from_value(&patch)).unwrap()).await
    }

    /// What was heard since the last look.
    fn heard(&mut self) -> Heard {
        let mut all = Heard::default();
        while let Ok(heard) = self.heard.try_recv() {
            match heard {
                Inbound::Reset => all.resets += 1,
                Inbound::Connected => all.connects += 1,
                Inbound::Message(message, _) => all.messages.push(message),
            }
        }
        all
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
}

fn plain(value: &Js) -> Value {
    serde_json::from_str(&value.to_json()).unwrap()
}

/// `fixtures/whatsapp-connection.json` is a script and what has to come of it.
#[tokio::test(flavor = "multi_thread")]
async fn runs_a_script_of_a_connection() {
    let file =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/whatsapp-connection.json");
    let script: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let mut setup = Setup::new().await;
    let sign_in = setup.folder().join("auth");
    for entry in script["steps"].as_array().unwrap() {
        let step = &entry["step"];
        let mut heard = Heard::default();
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
        } else if step["savedAgain"] == true {
            setup.whatsapp.disconnect().await;
            heard = setup.heard();
            setup = Setup::over(setup.phone, setup.dir).await;
            Value::Null
        } else {
            let whatsapp = &setup.whatsapp;
            let id = step["id"].as_str().unwrap_or_default();
            let done = match step["do"].as_str().unwrap() {
                "connect" => whatsapp.connect(false).await.map(|()| Value::Null),
                "disconnect" => {
                    whatsapp.disconnect().await;
                    Ok(Value::Null)
                }
                "react" => whatsapp.react(id).await.map(|()| Value::Null),
                "send" => {
                    let text = step["text"].as_str().unwrap();
                    whatsapp.send(text, step["reply"].as_str()).await.map(Value::from)
                }
                other => panic!("nothing to do for {other}"),
            };
            done.unwrap_or_else(|failure| json!({ "failure": failure.to_string() }))
        };
        let state = setup.status();
        let shown = ["enabled", "deviceName", "groupJid", "groupName", "status", "error", "qr"];
        let status: Value =
            shown.iter().map(|key| ((*key).to_owned(), state[*key].clone())).collect();
        let since = setup.heard();
        heard.resets += since.resets;
        heard.connects += since.connects;
        heard.messages.extend(since.messages);
        let got = heard.messages.iter().map(|message| {
            assert!(message.images.is_empty());
            json!({
                "chatJid": message.chat, "messageId": message.id, "text": message.text,
                "fromMe": message.from_me, "quotedMessageId": message.quoted,
            })
        });
        let answer = if step["savedAgain"] == true { status.clone() } else { answer };
        let calls = std::mem::take(&mut setup.phone.lock().unwrap().calls);
        let outcome = json!({
            "answer": answer, "status": status, "calls": calls, "got": got.collect::<Value>(),
            "keys": std::fs::read_to_string(sign_in.join("whatsapp.db")).ok(),
            "saved": std::fs::read_to_string(setup.folder().join("config.json")).ok(),
            "resets": heard.resets, "connects": heard.connects,
        });
        assert_eq!(outcome, entry["outcome"], "{step}");
    }
}

fn connected(status: &Value) -> bool {
    status["status"] == "connected"
}

/// A connection that is up, with group `1@g.us` chosen.
async fn ready() -> Setup {
    let setup = Setup::new().await;
    setup.update(json!({ "enabled": true, "groupJid": "1@g.us" })).await.unwrap();
    assert!(connected(&setup.status()));
    setup.phone.lock().unwrap().calls.clear();
    setup
}

/// A group that WhatsApp makes after the setup changed never replaces it.
#[tokio::test(flavor = "multi_thread")]
async fn a_group_made_too_late_is_not_chosen() {
    for change in ["choose another", "turn off", "connect", "repair", "disconnect"] {
        let setup = ready().await;
        let made = setup.hold();
        let creating = setup.whatsapp.create_group("Late");
        let changing = async {
            setup.asked("create Late").await;
            match change {
                "choose another" => setup.update(json!({ "groupJid": "2@g.us" })).await.unwrap(),
                "turn off" => setup.update(json!({ "enabled": false })).await.unwrap(),
                "disconnect" => setup.whatsapp.disconnect().await,
                _ => setup.whatsapp.connect(change == "repair").await.unwrap(),
            }
            made.notify_one();
            setup.whatsapp.group()
        };
        let (created, group) = tokio::join!(creating, changing);
        let created = created.err();
        let unknown = matches!(created, Some(Failure::Messaging { unknown: true, .. }));
        assert!(unknown, "{change}: {created:?}");
        assert_eq!(setup.whatsapp.group(), group, "{change}");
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
    let first = setup.update(json!({ "enabled": true }));
    let second = async {
        setup.asked("start").await;
        assert!(sign_in.join("whatsapp.db").exists());
        setup.whatsapp.connect(true).await
    };
    let (first, second) = tokio::join!(first, second);
    assert_eq!((first, second), (Ok(()), Ok(())));
    assert!(connected(&setup.status()));
    // The new one's only.
    assert_eq!(std::fs::read_to_string(sign_in.join("whatsapp.db")).unwrap(), "linked+");
    let calls = setup.phone.lock().unwrap().calls.clone();
    let bot = "bot CoC auth images=true";
    assert_eq!(calls, [bot, "start", "stop", bot, "start"]);

    // Turned off while it starts, it stays off.
    let _never = setup.hold();
    setup.phone.lock().unwrap().calls.clear();
    let connect = setup.whatsapp.connect(false);
    let off = async {
        setup.asked("start").await;
        setup.update(json!({ "enabled": false })).await
    };
    assert_eq!(tokio::join!(connect, off), (Ok(()), Ok(())));
    assert_eq!(setup.status()["status"], "disconnected");
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_repair_never_follows_a_link() {
    let setup = ready().await;
    let elsewhere = setup.dir.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::write(elsewhere.join("keep"), "safe").unwrap();
    std::fs::remove_dir_all(setup.folder().join("auth")).unwrap();
    std::os::unix::fs::symlink(&elsewhere, setup.folder().join("auth")).unwrap();
    let refused = setup.whatsapp.connect(true).await.unwrap_err();
    assert_eq!(refused.to_string(), "WhatsApp auth path is not a directory");
    assert_eq!(setup.status()["error"], "WhatsApp auth path is not a directory");
    assert!(elsewhere.join("keep").exists());
}

#[test]
fn settings_that_cannot_be_read_are_not_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("messaging/whatsapp/native");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("config.json"), "{\"enabled\":\"yes\"}").unwrap();
    let refused = connection(&Arc::default()).configure(dir.path()).unwrap_err();
    let message = "Cannot read WhatsApp configuration: Invalid WhatsApp configuration";
    assert_eq!(refused.to_string(), message);
}

/// Node opens the keys through the SDK addon, with its own lock file. One of
/// them may not write what the other can't read.
#[test]
fn node_opens_the_keys_with_the_same_library() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let locked = |file: &str| {
        let lock = std::fs::read_to_string(root.join(file)).unwrap().replace('\r', "");
        let packages = lock.split("[[package]]\n").map(str::to_owned);
        let found = packages.filter(|package| package.starts_with("name = \"whatsapp-rust"));
        found
            .map(|package| package.lines().take(2).collect::<Vec<_>>().join(" "))
            .collect::<Vec<_>>()
    };
    let here = locked("rust/Cargo.lock");
    assert!(here.iter().any(|package| package.contains("sqlite-storage")), "{here:?}");
    assert_eq!(here, locked("sdks/addon/Cargo.lock"));
}
