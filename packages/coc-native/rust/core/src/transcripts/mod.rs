//! Read-only reconstruction of native agent CLI transcripts: GitHub Copilot
//! `events.jsonl`, Claude Code projects and Codex rollouts.
//!
//! Every read streams the file line by line, so a large transcript is never
//! held as one string, and malformed lines are skipped as a partially-written
//! log allows. Output matches the TypeScript parsers it replaced, checked by
//! `test/transcripts-parity.test.ts` against goldens those parsers produced.
//! Nothing here writes to the CLI stores.

mod claude;
mod codex;
mod copilot;
pub mod json;
mod store;
pub(crate) mod turns;

pub use copilot::is_safe_session_id;

use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::Path;

pub use store::{
    iso_time, snippet_for_query, TranscriptEntry, TranscriptFormat, TranscriptMetadata,
    TranscriptStore,
};

use json::Json;
pub use turns::js_trim;

/// Call `visit` with every line of `path` that parses as JSON.
///
/// Lines are split on `\n`, decoded lossily (as Node's `utf8` read does) and
/// trimmed with JavaScript's whitespace set before parsing.
pub fn for_each_json_line(path: &Path, mut visit: impl FnMut(&Json)) -> io::Result<()> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut line = Vec::new();
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = js_trim(&text);
        if trimmed.is_empty() {
            continue;
        }
        if let Some(value) = Json::parse(trimmed) {
            visit(&value);
        }
    }
}

/// Reconstruct `<session_state_dir>/<session_id>/events.jsonl` as the JSON
/// text of `ReconstructedConversationTurn[]`.
///
/// `None` for an unsafe id, a missing or unreadable log, or a log without
/// usable turns, so the caller falls back to `session-store.db`.
pub fn read_copilot_session_state(session_state_dir: &Path, session_id: &str) -> Option<String> {
    if !copilot::is_safe_session_id(session_id) {
        return None;
    }
    let path = session_state_dir.join(session_id).join("events.jsonl");
    let mut parser = copilot::CopilotParser::default();
    for_each_json_line(&path, |event| parser.push(event)).ok()?;
    parser.finish().map(|conversation| conversation.to_json())
}
