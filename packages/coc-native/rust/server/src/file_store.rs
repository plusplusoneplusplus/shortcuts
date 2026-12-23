//! The stores this front can own (`stores`) that are files under the data directory:
//! `comments` (web page comments), `schedules` and `accounts` (only its
//! changes; any process reads `accounts.json`). Their operations are on
//! the internal channel for the Node server, and the RPC handlers here learn
//! from them where the files are.
//!
//! The operations are core's, the same ones the addon runs when Node owns the
//! store. A call is `{ dataDir, args }` and answers JSON text, both `args` and
//! the answer as text: key order is stored and shown, and `serde_json::Value`
//! would sort it. Node also calls `open` once at start (`PageCommentStore.open()`
//! for comments), with the data directory it resolved; only then do the RPC
//! handlers use the store.
//!
//! `schedules` holds user schedule YAML, `.github/schedules/` files and
//! `repo-schedule-overrides.json`; core's `schedules/store_service.rs` does one
//! read-modify-write step per change and Node's `ScheduleManager` applies the
//! answer to its timers, or names it to `schedule_runs.rs`, which reads the files. Run history, chat crons and wake-ups are in
//! `processes.db`. The one exception to the single writer: the admin storage
//! import and wipe still change schedule files in Node, whole files at a time;
//! nothing here is kept in memory, so the next call reads what they left.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use coc_base::store_owner::StoreId;
use coc_native_core::accounts;
use coc_native_core::comments::page_service;
use coc_native_core::comments::JsJson;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::store_service;
use serde_json::Value;

use crate::internal::{ChannelError, ErrorCode, Registry};

/// One operation: data directory, name and arguments in, answer out.
type Call = fn(&str, &str, &str) -> Result<String, ChannelError>;

/// A store of files, and its data directory once Node has opened it.
#[derive(Clone, Debug)]
pub struct FileStore {
    id: StoreId,
    ops: &'static [&'static str],
    call: Call,
    data_dir: Arc<OnceLock<String>>,
}

impl FileStore {
    /// Web page comments.
    pub fn comments() -> Self {
        Self::new(StoreId::Comments, &page_service::OPS, |data_dir, op, args| {
            let args = JsJson::parse(args).map_err(|_| invalid("args must be JSON text"))?;
            page_service::call(data_dir, op, &args)
                .map(|answer| answer.stringify())
                .map_err(|message| ChannelError::new(ErrorCode::Internal, message))
        })
    }

    /// Schedule files.
    pub fn schedules() -> Self {
        Self::new(StoreId::Schedules, &store_service::OPS, |data_dir, op, args| {
            Ok(store_service::call_json(data_dir, op, args))
        })
    }

    /// Changes of the connected accounts; no token passes here.
    pub fn accounts() -> Self {
        Self::new(StoreId::Accounts, &["change"], |data_dir, _, args| {
            let change = Js::parse(args).ok_or_else(|| invalid("args must be JSON text"))?;
            accounts::change(Path::new(data_dir), &change)
                .map(|result| result.stringify().unwrap_or_else(|| "null".into()))
                .map_err(|message| ChannelError::new(ErrorCode::Internal, message))
        })
    }

    fn new(id: StoreId, ops: &'static [&'static str], call: Call) -> Self {
        Self { id, ops, call, data_dir: Arc::default() }
    }

    pub fn id(&self) -> StoreId {
        self.id
    }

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
        let id = self.id.as_str();
        let store = self.clone();
        registry.register(id, "open", move |body| {
            let opened = text(&body, "dataDir").and_then(|dir| {
                if store.open(dir) {
                    Ok(Value::Null)
                } else {
                    Err(invalid(&format!("the {id} store is open on another data directory")))
                }
            });
            std::future::ready(opened)
        });
        let call = self.call;
        for &op in self.ops {
            registry.register(id, op, move |body| async move {
                let data_dir = text(&body, "dataDir")?.to_owned();
                let args = text(&body, "args")?.to_owned();
                match tokio::task::spawn_blocking(move || call(&data_dir, op, &args)).await {
                    Ok(answer) => answer.map(Value::String),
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
