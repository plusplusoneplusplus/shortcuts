//! The stdio side of the bridge, for providers without HTTP MCP support:
//! newline-delimited JSON-RPC in and out, tools listed and called on the CoC
//! server's `/list` and `/call`.
//!
//! Messages are answered as they finish, so a blocking `ask_user` never holds
//! up the others. Nothing times out. Ported from coc's agent
//! `llm-tools/bridge.ts`.

use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex, PoisonError};

use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use tokio::task::JoinSet;

use super::protocol::handle_message;
use super::{HostRequest, ToolHost};

/// Answers messages from `input` until it ends and every answer is written.
/// `log` gets the lines that are not JSON-RPC.
pub async fn run(
    endpoint: &str,
    token: &str,
    input: impl BufRead + Send + 'static,
    output: impl Write + Send + 'static,
    log: impl Fn(String),
) {
    let host = http_host(endpoint, token);
    let output = Arc::new(Mutex::new(output));
    let (lines, mut received) = tokio::sync::mpsc::unbounded_channel();
    // Reading stdin blocks, and cannot be cancelled: it gets its own thread.
    std::thread::spawn(move || {
        for line in input.split(b'\n') {
            let Ok(line) = line else { break };
            if lines.send(String::from_utf8_lossy(&line).into_owned()).is_err() {
                break;
            }
        }
    });
    let mut answers = JoinSet::new();
    while let Some(line) = received.recv().await {
        if line.trim().is_empty() {
            continue;
        }
        let message: Value = match serde_json::from_str(line.trim()) {
            Ok(message) => message,
            Err(error) => {
                log(error.to_string());
                continue;
            }
        };
        let (host, output) = (host.clone(), output.clone());
        answers.spawn(async move {
            if let Some(answer) = handle_message(&host, &message).await {
                // The provider is gone when this fails; its stdin ends too.
                let _ = write_line(&output, &answer);
            }
        });
        while answers.try_join_next().is_some() {}
    }
    while answers.join_next().await.is_some() {}
}

fn write_line(output: &Mutex<impl Write>, answer: &Value) -> io::Result<()> {
    let mut output = output.lock().unwrap_or_else(PoisonError::into_inner);
    output.write_all(format!("{answer}\n").as_bytes())?;
    output.flush()
}

/// The CoC server's tool runtime behind `endpoint`.
fn http_host(endpoint: &str, token: &str) -> ToolHost {
    // The endpoint is on this computer's loopback address, never behind a proxy.
    let client = Client::builder().no_proxy().build().unwrap_or_default();
    let (endpoint, token) = (endpoint.trim_end_matches('/').to_owned(), token.to_owned());
    Arc::new(move |request| {
        let (path, body) = match request {
            HostRequest::List => ("/list", json!({})),
            HostRequest::Call { name, arguments } => {
                ("/call", json!({ "name": name, "arguments": arguments }))
            }
        };
        let request = client
            .post(format!("{endpoint}{path}"))
            .header("content-type", "application/json")
            .bearer_auth(&token)
            .body(body.to_string());
        Box::pin(async move {
            let response = request.send().await.map_err(describe)?;
            let status = response.status();
            let text = response.text().await.map_err(describe)?;
            if status >= StatusCode::BAD_REQUEST {
                return Err(format!("Bridge endpoint {path} returned {}: {text}", status.as_u16()));
            }
            if text.is_empty() {
                return Ok(json!({}));
            }
            serde_json::from_str(&text).map_err(|error| error.to_string())
        })
    })
}

/// An HTTP error with its causes, which name what went wrong.
fn describe(error: reqwest::Error) -> String {
    let mut text = error.to_string();
    let mut cause = std::error::Error::source(&error);
    while let Some(error) = cause {
        text = format!("{text}: {error}");
        cause = error.source();
    }
    text
}

#[cfg(test)]
mod tests;
