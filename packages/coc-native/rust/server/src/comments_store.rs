//! The `comments` store (web page comments) when this front owns it
//! (`COC_STORE_OWNER_COMMENTS=server`): its operations on the internal channel
//! for the Node server, and where it is for the RPC handlers here.
//!
//! The operations are `core::comments::page_service`'s, the same ones the
//! addon runs when Node owns the store. A call is `{ dataDir, args }` and
//! answers JSON text, both `args` and the answer as text: a comment's key
//! order is stored and shown, and `serde_json::Value` would sort it. Node also
//! calls `open` once at start, with the data directory it resolved.

use std::sync::{Arc, OnceLock};

use coc_base::store_owner::StoreId;
use coc_native_core::comments::page_service;
use coc_native_core::comments::JsJson;
use serde_json::Value;

use crate::internal::{ChannelError, ErrorCode, Registry};

/// The store's data directory, once Node has opened it.
#[derive(Clone, Debug, Default)]
pub struct CommentsStore {
    data_dir: Arc<OnceLock<String>>,
}

impl CommentsStore {
    /// `None` until the Node server called `open`.
    pub fn data_dir(&self) -> Option<&str> {
        self.data_dir.get().map(String::as_str)
    }

    /// Set the data directory; false when it already is another one.
    pub fn open(&self, data_dir: &str) -> bool {
        self.data_dir.get_or_init(|| data_dir.to_owned()) == data_dir
    }

    /// Serve the store's operations on the internal channel.
    pub fn register(&self, registry: &mut Registry) {
        let id = StoreId::Comments.as_str();
        let store = self.clone();
        registry.register(id, "open", move |body| {
            let opened = text(&body, "dataDir").and_then(|dir| {
                if store.open(dir) {
                    Ok(Value::Null)
                } else {
                    Err(invalid("the comments store is open on another data directory"))
                }
            });
            std::future::ready(opened)
        });
        for op in page_service::OPS {
            registry.register(id, op, move |body| async move {
                let data_dir = text(&body, "dataDir")?.to_owned();
                let args = JsJson::parse(text(&body, "args")?)
                    .map_err(|_| invalid("args must be JSON text"))?;
                let call =
                    move || page_service::call(&data_dir, op, &args).map(|out| out.stringify());
                match tokio::task::spawn_blocking(call).await {
                    Ok(Ok(answer)) => Ok(Value::String(answer)),
                    Ok(Err(message)) => Err(ChannelError::new(ErrorCode::Internal, message)),
                    Err(_) => Err(ChannelError::new(ErrorCode::Internal, format!("{op} failed"))),
                }
            });
        }
    }
}

fn invalid(message: &str) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn text<'a>(body: &'a Value, key: &str) -> Result<&'a str, ChannelError> {
    body.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| invalid(&format!("{key} is required")))
}
