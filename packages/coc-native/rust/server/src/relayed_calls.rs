//! Connect calls that reached the Node server and that only this front can
//! answer (`rpc/call` on the internal channel), and live updates (`rpc/watch`).
//!
//! Node has the gate for phones and other computers, speaks gRPC, and gets
//! the calls of the server-to-server channel. For a service without code in
//! Node it checks who calls and passes the call on (coc's
//! `server/rpc/in-coc-server.ts`). Messages travel as JSON text, because
//! `serde_json::Value` would sort the keys of what is stored.

use std::sync::{Arc, OnceLock};

use bytes::Bytes;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::mpsc;

use crate::internal::{argument, ChannelError, ErrorCode, Lines, Registry};
use crate::services::{self, Answer, Codec};
use crate::streams::Item;

/// Lines of a stream that wait for Node.
const WAITING: usize = 32;

#[derive(Deserialize)]
struct Call {
    /// `coc.v1.Service/Method`.
    method: String,
    /// The request message.
    message: String,
}

/// Serve `rpc/call`: `{ message }`, or `{ error, headers }` with Connect's
/// error JSON as text. Serve `rpc/watch` for a server stream: a line of
/// `{ message }` for each message, then `{ end }` with Connect's end-of-stream
/// JSON as text.
pub fn register(registry: &mut Registry, local: Arc<OnceLock<services::Registry>>) {
    let calls = Arc::clone(&local);
    registry.register("rpc", "call", move |body| {
        let local = Arc::clone(&calls);
        async move { answer(&local, argument(body)?).await }
    });
    registry.register_stream("rpc", "watch", move |body| {
        let watching = argument(body).and_then(|call| watch(&local, call));
        async move { watching }
    });
}

/// Ends when Node stops reading: the lines are dropped, and with them `items`.
fn watch(local: &OnceLock<services::Registry>, call: Call) -> Result<Lines, ChannelError> {
    let handler = answering(local)?.stream(&call.method).ok_or_else(|| unknown(&call.method))?;
    let mut items = handler(Codec::Json, Bytes::from(call.message));
    let (send, lines) = mpsc::channel(WAITING);
    tokio::spawn(async move {
        loop {
            let item = tokio::select! {
                item = items.recv() => item,
                () = send.closed() => return,
            };
            // Without an end, Node takes the stream as broken.
            let Some(item) = item else { return };
            let (name, bytes) = match item {
                Item::Message(message) => ("message", message),
                Item::End(end) => ("end", end),
            };
            if send.send(json!({ name: String::from_utf8_lossy(&bytes) })).await.is_err() {
                return;
            }
        }
    });
    Ok(lines)
}

fn answering(local: &OnceLock<services::Registry>) -> Result<&services::Registry, ChannelError> {
    let starting = || ChannelError::new(ErrorCode::Unavailable, "the CoC server is still starting");
    local.get().ok_or_else(starting)
}

fn unknown(method: &str) -> ChannelError {
    ChannelError::new(ErrorCode::NotFound, format!("coc-server does not answer {method}"))
}

async fn answer(local: &OnceLock<services::Registry>, call: Call) -> Result<Value, ChannelError> {
    let handler = answering(local)?.handler(&call.method).ok_or_else(|| unknown(&call.method))?;
    match handler(Codec::Json, Bytes::from(call.message)).await {
        Answer::Message(message) => match std::str::from_utf8(&message) {
            Ok(message) => Ok(json!({ "message": message })),
            Err(error) => Err(ChannelError::new(ErrorCode::Internal, error.to_string())),
        },
        Answer::Error(error) => {
            let headers = error.headers().map(|(name, value)| (name.to_owned(), value.into()));
            Ok(json!({ "error": error.json(), "headers": headers.collect::<Map<_, _>>() }))
        }
        Answer::Decline => Err(unknown(&call.method)),
    }
}

#[cfg(test)]
mod tests {
    use coc_api::v1::{DeleteCommentRequest, DeleteCommentResponse, WatchRequest};

    use super::*;
    use crate::services::{Code, ConnectError};

    const WATCH: &str = "coc.v1.EventService/Watch";
    const DELETE: &str = "coc.v1.CommentService/DeleteComment";

    async fn call(local: &OnceLock<services::Registry>, method: &str) -> Result<Value, ErrorCode> {
        let call = Call { method: method.into(), message: r#"{"id":"a"}"#.into() };
        answer(local, call).await.map_err(|error| error.code)
    }

    fn registry(result: Result<(), Answer>) -> OnceLock<services::Registry> {
        let mut services = services::Registry::default();
        let result = Arc::new(std::sync::Mutex::new(Some(result)));
        services.register_unary(DELETE, move |request: DeleteCommentRequest| {
            assert_eq!(request.id, "a");
            let result = result.lock().unwrap().take().expect("asked once");
            async move { result.map(|()| DeleteCommentResponse {}) }
        });
        OnceLock::from(services)
    }

    #[tokio::test]
    async fn passes_answers_and_errors_on() {
        assert_eq!(call(&registry(Ok(())), DELETE).await, Ok(json!({ "message": "{}" })));
        let refused = ConnectError::new(Code::NotFound, "gone").with_code(Some("GONE".into()));
        assert_eq!(
            call(&registry(Err(refused.into())), DELETE).await,
            Ok(json!({
                "error": r#"{"code":"not_found","message":"gone"}"#,
                "headers": { "coc-error-code": "GONE" },
            }))
        );
    }

    #[tokio::test]
    async fn never_sends_a_call_back_to_node() {
        assert_eq!(call(&OnceLock::new(), DELETE).await, Err(ErrorCode::Unavailable));
        let services = registry(Err(Answer::Decline));
        assert_eq!(call(&services, "coc.v1.CommentService/None").await, Err(ErrorCode::NotFound));
        assert_eq!(call(&services, DELETE).await, Err(ErrorCode::NotFound));
    }

    #[tokio::test]
    async fn passes_a_stream_on_until_nobody_reads_it() {
        let mut services = services::Registry::default();
        let (gone, mut stopped) = mpsc::channel::<()>(1);
        services.register_stream(WATCH, move |codec, request: WatchRequest, out| {
            let gone = gone.clone();
            async move {
                let _gone = gone;
                let event = services::encode(codec, &request);
                let _ = out.send(Item::Message(event)).await;
                match request.subscriptions.len() {
                    0 => Ok(()),
                    _ => std::future::pending().await,
                }
            }
        });
        let local = OnceLock::from(services);
        let watch = |message: &str| {
            let call = Call { method: WATCH.into(), message: message.into() };
            watch(&local, call).unwrap()
        };
        let mut lines = watch("{}");
        assert_eq!(lines.recv().await, Some(json!({ "message": "{}" })));
        assert_eq!(lines.recv().await, Some(json!({ "end": "{}" })));
        assert_eq!(lines.recv().await, None);

        let mut open = watch(r#"{"subscriptions":[{"id":"a"}]}"#);
        let first = json!({ "message": r#"{"subscriptions":[{"id":"a"}]}"# });
        assert_eq!(open.recv().await, Some(first));
        drop(open);
        drop(local);
        assert_eq!(stopped.recv().await, None);
    }
}
