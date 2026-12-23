//! What Freehand tells outside ACP, read here for the Node server with the
//! same switch as its turns (`COC_TURN_OWNER_ACP=server`, `acp_turns.rs`):
//! the model list, and the usage and compactions in its session journal, on
//! the same core code Node's addon runs ([`coc_native_core::acp::freehand`]).
//! Node's side is coc-native's `src/freehand-remote.ts`.
//!
//! Operations, on the internal channel as `store/freehand/<op>`:
//!
//! - `models` `{command, args, cwd?, env?}` (`freehand models`) →
//!   `{"models": [{id, name}]}`, or `{"error": reason}` when Freehand could
//!   not be asked.
//! - `journal_open` `{home, sessionId}` → the size in bytes the session's
//!   journal has now (0 when there is none yet), where a turn's records start;
//!   `null` for an id that cannot be a session folder.
//! - `usage` `{home, sessionId, start, tokenLimit?}` → the usage in the
//!   records after byte `start`, `null` without a model call.
//! - `compactions` `{home, sessionId, start}` → the compactions there.
//!
//! Nothing is kept between calls. Absent fields are left out of an answer.

use std::path::{Path, PathBuf};

use coc_native_core::acp::freehand;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::acp_turns::{read, Launch};
use crate::internal::{ChannelError, ErrorCode, Registry};

/// The channel area of these operations.
pub const AREA: &str = "freehand";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    home: String,
    session_id: String,
}

impl Session {
    fn journal(&self) -> Option<PathBuf> {
        freehand::journal_path(Path::new(&self.home), &self.session_id)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Slice {
    #[serde(flatten)]
    session: Session,
    start: u64,
    token_limit: Option<f64>,
}

impl Slice {
    fn text(&self) -> Option<String> {
        freehand::read_since(&self.session.journal()?, self.start)
    }
}

/// Serve the operations on `registry`.
pub fn register(registry: &mut Registry) {
    registry.register(AREA, "models", |body| async move {
        let launch = read::<Launch>(body)?.into();
        blocking(move || match freehand::list_models(&launch) {
            Ok(models) => {
                let models: Vec<Value> =
                    models.into_iter().map(|m| json!({ "id": m.id, "name": m.name })).collect();
                json!({ "models": models })
            }
            Err(reason) => json!({ "error": reason }),
        })
        .await
    });
    registry.register(AREA, "journal_open", |body| async move {
        let session: Session = read(body)?;
        blocking(move || session.journal().map(|path| freehand::journal_size(&path)).into()).await
    });
    registry.register(AREA, "usage", |body| async move {
        let slice: Slice = read(body)?;
        blocking(move || {
            slice
                .text()
                .and_then(|text| freehand::parse_usage(&text, slice.token_limit))
                .map(usage)
                .into()
        })
        .await
    });
    registry.register(AREA, "compactions", |body| async move {
        let slice: Slice = read(body)?;
        blocking(move || {
            let text = slice.text().unwrap_or_default();
            freehand::parse_compactions(&text).into_iter().map(compaction).collect()
        })
        .await
    });
}

/// `work` reads files or waits for a process, so it runs off the runtime.
async fn blocking(work: impl FnOnce() -> Value + Send + 'static) -> Result<Value, ChannelError> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))
}

fn usage(usage: freehand::JournalUsage) -> Value {
    present(json!({
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "cacheReadTokens": usage.cache_read_tokens,
        "cacheWriteTokens": usage.cache_write_tokens,
        "totalTokens": usage.total_tokens,
        "turnCount": usage.turn_count,
        "tokenLimit": usage.token_limit,
        "currentTokens": usage.current_tokens,
        "costUsd": usage.cost_usd,
    }))
}

fn compaction(event: freehand::JournalCompaction) -> Value {
    present(json!({
        "offset": event.offset,
        "completed": event.completed,
        "trigger": event.trigger,
        "tokensBefore": event.tokens_before,
        "tokensAfter": event.tokens_after,
        "error": event.error,
    }))
}

/// Without the absent fields.
fn present(mut value: Value) -> Value {
    if let Value::Object(fields) = &mut value {
        fields.retain(|_, value| !value.is_null());
    }
    value
}
