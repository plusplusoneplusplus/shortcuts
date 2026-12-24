use tokio::io::BufReader;
use tokio::sync::mpsc::unbounded_channel;

use super::*;

#[tokio::test]
async fn hears_each_request_to_stop_and_the_end_of_the_channel() {
    let (asked, mut heard) = unbounded_channel();
    let text = "{\"type\":\"other\"}\nnot json\n{\"type\":\"shutdown\",\"drain\":true}\n\
        {\"type\":\"shutdown\"}\nrest";
    listen(text.as_bytes(), asked).await;
    let mut all = Vec::new();
    while let Some(may_finish) = heard.recv().await {
        all.push(may_finish);
    }
    assert_eq!(all, [true, false, false]);

    let (asked, mut heard) = unbounded_channel();
    let (_open, channel) = tokio::io::duplex(8);
    let listening = tokio::spawn(listen(BufReader::new(channel), asked));
    let waits = tokio::time::timeout(Duration::from_millis(50), heard.recv());
    assert!(waits.await.is_err());
    listening.abort();
}
