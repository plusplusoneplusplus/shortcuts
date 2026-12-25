//! Connect calls that reached the Node server and that only this front can
//! answer (`rpc/call` on the internal channel).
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

use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::services::{self, Answer, Codec};

#[derive(Deserialize)]
struct Call {
    /// `coc.v1.Service/Method`.
    method: String,
    /// The request message.
    message: String,
}

/// Serve `rpc/call`: `{ message }`, or `{ error, headers }` with Connect's
/// error JSON as text.
pub fn register(registry: &mut Registry, local: Arc<OnceLock<services::Registry>>) {
    registry.register("rpc", "call", move |body| {
        let local = Arc::clone(&local);
        async move { answer(&local, argument(body)?).await }
    });
}

async fn answer(local: &OnceLock<services::Registry>, call: Call) -> Result<Value, ChannelError> {
    let services = local.get().ok_or_else(|| {
        ChannelError::new(ErrorCode::Unavailable, "the CoC server is still starting")
    })?;
    let unknown = || {
        let message = format!("coc-server does not answer {}", call.method);
        ChannelError::new(ErrorCode::NotFound, message)
    };
    let handler = services.handler(&call.method).ok_or_else(unknown)?;
    match handler(Codec::Json, Bytes::from(call.message)).await {
        Answer::Message(message) => match std::str::from_utf8(&message) {
            Ok(message) => Ok(json!({ "message": message })),
            Err(error) => Err(ChannelError::new(ErrorCode::Internal, error.to_string())),
        },
        Answer::Error(error) => {
            let headers = error.headers().map(|(name, value)| (name.to_owned(), value.into()));
            Ok(json!({ "error": error.json(), "headers": headers.collect::<Map<_, _>>() }))
        }
        Answer::Decline => Err(unknown()),
    }
}

#[cfg(test)]
mod tests {
    use coc_api::v1::{DeleteCommentRequest, DeleteCommentResponse};

    use super::*;
    use crate::services::{Code, ConnectError};

    const DELETE: &str = "coc.v1.CommentService/DeleteComment";

    async fn call(local: &OnceLock<services::Registry>, method: &str) -> Result<Value, ErrorCode> {
        let call = Call { method: method.into(), message: r#"{"id":"a"}"#.into() };
        answer(local, call).await.map_err(|error| error.code)
    }

    fn answering(result: Result<(), Answer>) -> OnceLock<services::Registry> {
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
        assert_eq!(call(&answering(Ok(())), DELETE).await, Ok(json!({ "message": "{}" })));
        let refused = ConnectError::new(Code::NotFound, "gone").with_code(Some("GONE".into()));
        assert_eq!(
            call(&answering(Err(refused.into())), DELETE).await,
            Ok(json!({
                "error": r#"{"code":"not_found","message":"gone"}"#,
                "headers": { "coc-error-code": "GONE" },
            }))
        );
    }

    #[tokio::test]
    async fn never_sends_a_call_back_to_node() {
        assert_eq!(call(&OnceLock::new(), DELETE).await, Err(ErrorCode::Unavailable));
        let services = answering(Err(Answer::Decline));
        assert_eq!(call(&services, "coc.v1.CommentService/None").await, Err(ErrorCode::NotFound));
        assert_eq!(call(&services, DELETE).await, Err(ErrorCode::NotFound));
    }
}
