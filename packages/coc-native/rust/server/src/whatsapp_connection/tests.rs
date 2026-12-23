//! Images of inbound messages. The SDK makes those itself, so the tests in
//! `tests/whatsapp.rs` can't.

use super::*;
use messaging_connector::MessagingError;

struct Picture(Result<&'static [u8], Kind>);

#[async_trait]
impl ImageSource for Picture {
    async fn download(&self, options: ImageDownloadOptions) -> Result<Vec<u8>, MessagingError> {
        assert_eq!((options.max_bytes, options.timeout), (9, MAX_IMAGE_WAIT));
        if options.cancellation.is_cancelled() {
            return Err(MessagingError::new(Kind::Cancelled));
        }
        self.0.map(<[u8]>::to_vec).map_err(MessagingError::new)
    }
}

#[tokio::test]
async fn an_image_can_be_downloaded_until_the_next_reset() {
    let whatsapp = WhatsAppConnection::new(Arc::new(|_, _| unreachable!()));
    whatsapp.change(|state| {
        (state.config.enabled, state.status) = (true, ConnectorStatus::Connected);
    });
    let observer =
        Observer { connection: whatsapp.clone(), generation: 0, stopped: Default::default() };
    let message = InboundWAMessage {
        chat_jid: "1@g.us".into(),
        participant_jid: None,
        from_me: true,
        sender_jid: "1@g.us".into(),
        message_id: "M1".into(),
        quoted_message_id: None,
        text: String::new(),
        sender_name: None,
        images: Vec::new(),
    };
    let pictures = [Ok(&b"png"[..]), Err(Kind::SizeLimit), Err(Kind::Read)];
    let images = pictures.map(|picture| {
        ("image/png".to_owned(), Arc::new(Picture(picture)) as Arc<dyn ImageSource>)
    });
    whatsapp.inbound(&observer, message, images.into());

    let mut untold = whatsapp.0.untold.lock().unwrap().take().unwrap();
    assert!(matches!(untold.try_recv(), Ok(Told::State)));
    let Ok(Told::Message(0, told)) = untold.try_recv() else { panic!("no message") };
    let ids = told["images"].as_array().unwrap().iter();
    let ids: Vec<&str> = ids
        .map(|image| {
            assert_eq!(image["mimeType"], "image/png");
            image["id"].as_str().unwrap()
        })
        .collect();
    let download = |id| whatsapp.download(id, 9, Duration::from_secs(60));
    assert_eq!(download(ids[0]).await, Ok(b"png".to_vec()));
    assert_eq!(download(ids[1]).await, Err("size-limit"));
    assert_eq!(download(ids[2]).await, Err("download"));
    whatsapp.disconnect().await;
    assert_eq!(download(ids[0]).await, Err("cancelled"));
}
