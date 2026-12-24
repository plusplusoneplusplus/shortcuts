//! Atomic streaming-turn writes on the shared serialized writer.

use super::{check_process_schema, Database, Parameters, Result, Value};
use crate::store::tool_output;

pub struct StreamingTurnInput {
    pub process_id: String,
    pub content: String,
    pub timeline: String,
    pub streaming: bool,
    pub timestamp: String,
}

/// Tool args the timeline repeats are stored once ([`tool_output`]).
pub fn upsert_streaming_turn(database: &Database, input: &StreamingTurnInput) -> Result<()> {
    let (timeline, _) = tool_output::pack_turn_tool_data(&input.timeline, None);
    let text = |value: &str| Value::Text(value.to_owned());
    let id = || text(&input.process_id);
    database.transaction(|| {
        check_process_schema(database.schema_version()?)?;
        let streaming = Value::Integer(input.streaming.into());
        let changes = database
            .prepare(
                "UPDATE conversation_turns
                 SET content = ?, timeline = ?, streaming = ?
                 WHERE process_id = ? AND streaming = 1",
            )
            .run(&Parameters::Positional(vec![
                text(&input.content),
                text(&timeline),
                streaming.clone(),
                id(),
            ]))?
            .changes;
        if changes == 0 {
            database
                .prepare(
                    "INSERT INTO conversation_turns (
                        process_id, turn_index, role, content, timestamp, streaming,
                        interrupted, interruption_reason, tool_calls, timeline, images,
                        historical, suggestions, token_usage, paste_externalized, model, mode,
                        sdk_event_id, display_only, compaction_summary, repo_group_context,
                        chat_mode_context, provider, segment_id, relay_request_id
                    ) VALUES (
                        ?, (SELECT COALESCE(MAX(turn_index), -1) + 1
                            FROM conversation_turns WHERE process_id = ?),
                        'assistant', ?, ?, ?,
                        0, NULL, NULL, ?, NULL,
                        0, NULL, NULL, 0, NULL, NULL,
                        NULL, 0, NULL, NULL,
                        NULL, NULL, NULL, NULL
                    )",
                )
                .run(&Parameters::Positional(vec![
                    id(),
                    id(),
                    text(&input.content),
                    text(&input.timestamp),
                    streaming,
                    text(&timeline),
                ]))?;
        }
        Ok(())
    })
}
