use super::*;
use whatsapp_rust::async_trait;

#[derive(Default)]
struct Observer {
    statuses: StdMutex<Vec<ConnectorStatus>>,
}

#[async_trait]
impl ConnectorObserver for Observer {
    async fn on_message(&self, _: InboundWAMessage) {}
    fn on_status_change(&self, status: ConnectorStatus) {
        self.statuses.lock().unwrap().push(status);
    }
}

fn fixture(receive_images: bool) -> (Run, Arc<Observer>) {
    let observer = Arc::new(Observer::default());
    let mut options = ConnectorOptions::new("unused");
    options.receive_images = receive_images;
    options.print_qr = false;
    (Run::new(&options, observer.clone()), observer)
}

fn info(chat: &str, id: &str, from_me: bool) -> MessageInfo {
    let mut info = MessageInfo { id: id.into(), push_name: "User".into(), ..Default::default() };
    info.source.chat = chat.parse().unwrap();
    info.source.sender = "123@s.whatsapp.net".parse().unwrap();
    info.source.is_from_me = from_me;
    info.source.is_group = chat.ends_with("@g.us");
    info
}

#[test]
fn inbound_keeps_group_sender_and_quoted_message() {
    let (run, _) = fixture(false);
    let message = wa::Message::text_with_context(
        "follow up",
        wa::ContextInfo { stanza_id: Some("original".into()), ..Default::default() },
    );
    let message = run.ingest(&message, &info("456@g.us", "reply", true)).unwrap();
    assert_eq!(message.chat_jid, "456@g.us");
    assert_eq!(message.sender_jid, message.chat_jid);
    assert_eq!(message.participant_jid.as_deref(), Some("123@s.whatsapp.net"));
    assert_eq!(message.quoted_message_id.as_deref(), Some("original"));
    assert_eq!(message.text, "follow up");
    assert!(message.from_me);
    assert_eq!(message.sender_name.as_deref(), Some("User"));
}

#[test]
fn suppresses_connector_echoes_but_admits_phone_messages_and_other_chats() {
    let (run, _) = fixture(false);
    run.remember(CachedMessage {
        chat: "456@g.us".into(),
        id: "connector-id".into(),
        sender: "123@s.whatsapp.net".into(),
        from_me: true,
        programmatic: true,
        body: wa::Message::text("connector"),
    });
    let message = wa::Message::text("hello");
    assert!(run.ingest(&message, &info("456@g.us", "connector-id", true)).is_none());
    assert!(run.ingest(&message, &info("456@g.us", "phone-id", true)).is_some());
    assert!(run.ingest(&message, &info("789@g.us", "connector-id", true)).is_some());
    assert!(run.ingest(&message, &info("status@broadcast", "status", false)).is_none());
    assert!(run.ingest(&wa::Message::default(), &info("456@g.us", "empty", false)).is_none());
}

#[test]
fn images_are_opt_in_and_download_is_lazy() {
    let image = wa::Message {
        image_message: wa::message::ImageMessage {
            mimetype: Some("image/png; charset=binary".into()),
            caption: Some("capture".into()),
            ..Default::default()
        }
        .into(),
        ..Default::default()
    };
    let (disabled, _) = fixture(false);
    assert!(disabled.ingest(&image, &info("456@g.us", "image", false)).is_none());
    let (enabled, _) = fixture(true);
    let received = enabled.ingest(&image, &info("456@g.us", "image", false)).unwrap();
    assert_eq!(received.text, "capture");
    assert_eq!(received.images.len(), 1);
    assert_eq!(received.images[0].mime_type, "image/png");
}

#[test]
fn quotes_are_scoped_to_chat_and_cache_is_bounded() {
    let (run, _) = fixture(false);
    for n in 0..=RECENT_MESSAGE_LIMIT {
        run.ingest(
            &wa::Message::text(format!("text {n}")),
            &info("456@g.us", &n.to_string(), false),
        );
    }
    assert_eq!(run.state.lock().unwrap().recent.len(), RECENT_MESSAGE_LIMIT);
    assert!(run.state.lock().unwrap().recent.iter().all(|m| m.id != "0"));
    let options = SendOptions { reply_to_id: Some("500".into()), ..Default::default() };
    let quote = run.quote("456@g.us", &options, "self@s.whatsapp.net").unwrap();
    assert_eq!(quote.participant.as_deref(), Some("123@s.whatsapp.net"));
    assert_eq!(quote.quoted_message.as_option().unwrap().text_content(), Some("text 500"));
    let wrong_chat = run.quote("789@g.us", &options, "self@s.whatsapp.net").unwrap();
    assert_eq!(wrong_chat.participant.as_deref(), Some("self@s.whatsapp.net"));
    assert_eq!(wrong_chat.quoted_message.as_option().unwrap().text_content(), None);
}

#[test]
fn group_status_restores_on_failure_and_dropped_future_without_overwriting_disconnect() {
    let (run, observer) = fixture(false);
    let run = Arc::new(run);
    run.status(ConnectorStatus::Connected);
    run.status(ConnectorStatus::CreatingGroup);
    drop(GroupStatusGuard(run.clone()));
    assert_eq!(run.state.lock().unwrap().status, ConnectorStatus::Connected);
    run.status(ConnectorStatus::CreatingGroup);
    let guard = GroupStatusGuard(run.clone());
    run.status(ConnectorStatus::Connecting);
    drop(guard);
    assert_eq!(run.state.lock().unwrap().status, ConnectorStatus::Connecting);
    assert_eq!(
        &observer.statuses.lock().unwrap()[..3],
        &[ConnectorStatus::Connected, ConnectorStatus::CreatingGroup, ConnectorStatus::Connected]
    );
}

#[test]
fn stopped_run_rejects_late_callbacks() {
    let (run, observer) = fixture(true);
    run.cancel.cancel();
    run.status(ConnectorStatus::Connected);
    assert!(observer.statuses.lock().unwrap().is_empty());
    assert!(run.ingest(&wa::Message::text("late"), &info("456@g.us", "late", false)).is_none());
}

#[test]
fn mirror_key_ignores_device_suffix_and_keeps_account_identity() {
    assert_eq!(
        account_key(&"123:1@s.whatsapp.net".parse().unwrap()),
        account_key(&"123:20@s.whatsapp.net".parse().unwrap())
    );
    assert_ne!(
        account_key(&"123@s.whatsapp.net".parse().unwrap()),
        account_key(&"456@s.whatsapp.net".parse().unwrap())
    );
}

#[tokio::test]
async fn shared_contract_preserves_paired_identity_and_stop_revokes_old_run() {
    use messaging_connector::MessagingConnector;
    let dir = tempfile::tempdir().unwrap();
    let connector =
        WhatsAppConnector::new(ConnectorOptions::new(dir.path()), Arc::new(Observer::default()));
    let shared: &dyn MessagingConnector = &connector;
    assert_eq!(shared.mirror_account_key(), None);
    let old_run = connector.run();
    let key = account_key(&"123:4@s.whatsapp.net".parse().unwrap());
    assert_eq!(key.len(), 64);
    assert!(key.bytes().all(|c| c.is_ascii_hexdigit()));
    old_run.state.lock().unwrap().account_key = Some(key.clone());
    assert_eq!(shared.mirror_account_key(), Some(key));
    shared.stop().await.unwrap();
    assert_eq!(shared.mirror_account_key(), None);
    // A later run belongs to its newly paired account; old callbacks cannot restore it.
    let new_run = Arc::new(Run::new(&connector.options, connector.observer.clone()));
    let next_key = account_key(&"456@s.whatsapp.net".parse().unwrap());
    new_run.state.lock().unwrap().account_key = Some(next_key.clone());
    *connector.current.write().unwrap() = new_run;
    old_run.disconnect();
    assert_eq!(shared.mirror_account_key(), Some(next_key));
    shared.stop().await.unwrap();
    assert_eq!(shared.mirror_account_key(), None);
}

#[tokio::test(start_paused = true)]
async fn write_deadline_does_not_replay_and_cancellation_revokes_results() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let calls = AtomicUsize::new(0);
    let cancel = CancellationToken::new();
    let result = bounded(&cancel, WRITE_TIMEOUT, WhatsAppError::Send, async {
        calls.fetch_add(1, Ordering::Relaxed);
        std::future::pending::<Result<(), ()>>().await
    })
    .await;
    assert_eq!(result, Err(WhatsAppError::Timeout));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    cancel.cancel();
    assert_eq!(
        bounded(&cancel, WRITE_TIMEOUT, WhatsAppError::Send, async { Ok::<_, ()>("late success") })
            .await,
        Err(WhatsAppError::Cancelled)
    );
}

#[tokio::test]
async fn fresh_connector_rejects_operations_and_stop_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let connector =
        WhatsAppConnector::new(ConnectorOptions::new(dir.path()), Arc::new(Observer::default()));
    assert_eq!(connector.get_status(), "disconnected");
    assert!(connector.get_mirror_account_key().is_none());
    assert_eq!(
        connector.send("456@g.us", "hello", SendOptions::default()).await,
        Err(WhatsAppError::Disconnected)
    );
    assert_eq!(connector.list_groups().await, Err(WhatsAppError::Disconnected));
    assert_eq!(connector.create_group("CoC").await, Err(WhatsAppError::Disconnected));
    connector.stop().await;
    connector.stop().await;
    assert!(!connector.is_connected());
    assert!(!dir.path().join("whatsapp.db").exists());
}

#[tokio::test]
async fn sqlite_auth_initializes_and_reopens_without_connecting() {
    let dir = tempfile::tempdir().unwrap();
    let mut options = ConnectorOptions::new(dir.path().join("auth"));
    options.print_qr = false;
    let connector = WhatsAppConnector::new(options, Arc::new(Observer::default()));
    // build() does not start the SDK network loop; no account login occurs.
    let sdk = connector.build(connector.run()).await.unwrap();
    assert!(connector.options.session_dir.join("whatsapp.db").exists());
    drop(sdk);
    drop(connector.build(connector.run()).await.unwrap());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&connector.options.session_dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }
}
