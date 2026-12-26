//! A made-up WhatsApp behind the real connection: nothing reaches the real one.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use coc_server::whatsapp_connection::WhatsAppConnection;
use serde_json::Value;
use tokio::sync::Notify;
use whatsapp::{
    ConnectorObserver, ConnectorOptions, ConnectorStatus as Status, InboundWAMessage, SendOptions,
    WhatsAppBackend, WhatsAppError, WhatsAppGroup, WhatsAppOutboundMedia,
};

/// The made-up WhatsApp: what it was asked, and what it fails next.
#[derive(Default)]
pub struct Phone {
    pub calls: Vec<String>,
    pub failures: VecDeque<(String, WhatsAppError)>,
    sent: usize,
    groups: usize,
    pub observer: Option<Arc<dyn ConnectorObserver>>,
    /// Holds back the next start, or the next group, until notified.
    pub hold: Option<Arc<Notify>>,
}

struct Bot {
    phone: Arc<Mutex<Phone>>,
    sign_in: PathBuf,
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

    /// Adds a letter to the keys: like WhatsApp's, they change with every use,
    /// and without the old ones the phone has to link again.
    fn use_keys(&self) {
        let file = self.sign_in.join("whatsapp.db");
        let keys = std::fs::read_to_string(&file).unwrap_or_else(|_| "linked".into());
        std::fs::create_dir_all(&self.sign_in).unwrap();
        std::fs::write(file, keys + "+").unwrap();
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
        self.use_keys();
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

pub fn connection(phone: &Arc<Mutex<Phone>>) -> WhatsAppConnection {
    let phone = Arc::clone(phone);
    WhatsAppConnection::new(Arc::new(
        move |options: ConnectorOptions, observer: Arc<dyn ConnectorObserver>| {
            let folder = options.session_dir.file_name().unwrap().to_str().unwrap();
            let bot =
                format!("bot {} {folder} images={}", options.device_name, options.receive_images);
            let mut state = phone.lock().unwrap();
            state.calls.push(bot);
            state.observer = Some(observer.clone());
            Arc::new(Bot {
                phone: Arc::clone(&phone),
                sign_in: options.session_dir.clone(),
                observer,
            })
        },
    ))
}

pub fn inbound(message: &Value) -> InboundWAMessage {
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
