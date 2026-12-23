use std::io::{BufReader, Read};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::Duration;

use tokio::sync::Notify;

use super::super::{HostRequest, McpBridge, ToolHost};
use super::*;

/// The provider's end of the bridge's stdin: closed when the sender is dropped.
struct Input {
    lines: Receiver<String>,
    rest: Vec<u8>,
}

impl Read for Input {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.rest.is_empty() {
            let Ok(text) = self.lines.recv() else { return Ok(0) };
            self.rest = text.into_bytes();
        }
        let length = buffer.len().min(self.rest.len());
        buffer[..length].copy_from_slice(&self.rest[..length]);
        self.rest.drain(..length);
        Ok(length)
    }
}

struct Output(Sender<String>);

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let _ = self.0.send(String::from_utf8(bytes.to_vec()).unwrap());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn answer(output: &Receiver<String>) -> Value {
    serde_json::from_str(&output.recv_timeout(Duration::from_secs(10)).unwrap()).unwrap()
}

/// `ask_user` waits for `gate`; any other tool echoes its arguments.
fn host(gate: Arc<Notify>) -> ToolHost {
    Arc::new(move |request| {
        let gate = gate.clone();
        Box::pin(async move {
            Ok(match request {
                HostRequest::List => json!({ "tools": [{ "name": "echo" }] }),
                HostRequest::Call { name, arguments } => {
                    if name == "ask_user" {
                        gate.notified().await;
                    }
                    json!({ "content": [{ "type": "text", "text": arguments.to_string() }] })
                }
            })
        })
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_are_answered_while_a_blocking_tool_waits() {
    let bridge = McpBridge::new(Duration::from_secs(15));
    let gate = Arc::new(Notify::new());
    let registration = bridge.register(host(gate.clone())).unwrap();
    let ((input, lines), (written, output)) = (channel::<String>(), channel());
    let running = tokio::spawn(async move {
        let logged = Mutex::new(Vec::new());
        let input = BufReader::new(Input { lines, rest: Vec::new() });
        let (endpoint, token) = (registration.endpoint, registration.token);
        run(&endpoint, &token, input, Output(written), |l| logged.lock().unwrap().push(l)).await;
        logged.into_inner().unwrap().len()
    });

    // One message in two writes, and two in one write with a blank line.
    input.send(r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","#.into()).unwrap();
    input.send("\"params\":{\"name\":\"ask_user\",\"arguments\":{\"q\":\"é\"}}}\n".into()).unwrap();
    input
        .send(
            concat!(
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
                "\n\r\nnot json\n",
                r#"{"jsonrpc":"2.0","id":"two","method":"tools/list"}"#,
                "\r\n",
            )
            .into(),
        )
        .unwrap();
    let listed = answer(&output);
    assert_eq!(listed["id"], "two");
    assert_eq!(listed["result"]["tools"], json!([{ "name": "echo" }]));

    // The last line needs no newline, and calls still running are waited for.
    input.send(r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#.into()).unwrap();
    drop(input);
    assert_eq!(answer(&output), json!({ "jsonrpc": "2.0", "id": 3, "result": {} }));
    assert!(!running.is_finished());
    gate.notify_one();
    let called = answer(&output);
    assert_eq!(called["id"], 1);
    assert_eq!(called["result"]["content"][0]["text"], r#"{"q":"é"}"#);
    assert_eq!(running.await.unwrap(), 1, "one line was not JSON");
    bridge.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_that_fails_is_reported_to_the_model() {
    let bridge = McpBridge::new(Duration::from_secs(15));
    let registration = bridge.register(host(Arc::default())).unwrap();
    let request = || HostRequest::Call { name: "echo".into(), arguments: json!({}) };
    let refused = http_host(&registration.endpoint, "wrong")(request()).await.unwrap_err();
    assert!(refused.starts_with("Bridge endpoint /call returned 401: "), "{refused}");

    bridge.close_all();
    let call = json!({ "id": 1, "method": "tools/call", "params": { "name": "echo" } });
    // Nothing listens on port 1.
    let gone = http_host("http://127.0.0.1:1", "t");
    let answer = handle_message(&gone, &call).await.unwrap();
    assert_eq!(answer["result"]["isError"], true);
    let text = answer["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.starts_with("coc-llm-tools bridge error: "), "{text}");
}
