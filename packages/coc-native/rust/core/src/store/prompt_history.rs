//! Prompt history reads: inline completion, autocomplete context and the
//! recent prompts behind up/down-arrow navigation.
//!
//! Callers pass a ready `LIKE` pattern (escaped with `\`) and lengths measured
//! the way they slice the result, so text handling stays with the caller.

use std::collections::HashSet;

use super::sql::{positional, text, text_column};
use crate::sqlite::{Database, Parameters, Result, Row, Value};

/// The best historical prompt that extends a typed prefix.
#[derive(Clone, Debug, PartialEq)]
pub struct PromptCompletion {
    pub text: String,
    /// `initial` (a process's first prompt) or `follow-up` (a user turn).
    pub source: String,
}

/// Among initial prompts and visible user turns matching `like_pattern` and
/// longer than `min_length` characters, the most frequent text (case
/// folded), then the most recent, then the shortest.
pub fn best_prompt_completion(
    database: &Database,
    like_pattern: &str,
    min_length: i64,
) -> Result<Option<PromptCompletion>> {
    let row = database
        .prepare(
            "WITH candidates AS ( \
                SELECT p.full_prompt AS text, p.start_time AS ts, 'initial' AS src \
                FROM processes p \
                WHERE p.archived = 0 \
                  AND p.full_prompt IS NOT NULL \
                  AND p.full_prompt LIKE ? ESCAPE '\\' \
                  AND length(p.full_prompt) > ? \
                UNION ALL \
                SELECT ct.content AS text, ct.timestamp AS ts, 'follow-up' AS src \
                FROM conversation_turns ct \
                WHERE ct.role = 'user' \
                  AND ct.deleted_at IS NULL \
                  AND COALESCE(ct.archived, 0) = 0 \
                  AND ct.content IS NOT NULL \
                  AND ct.content LIKE ? ESCAPE '\\' \
                  AND length(ct.content) > ? \
            ) \
            SELECT text, COUNT(*) AS cnt, MAX(ts) AS max_ts, MIN(src) AS src \
            FROM candidates \
            GROUP BY text COLLATE NOCASE \
            ORDER BY cnt DESC, max_ts DESC, length(text) ASC \
            LIMIT 1",
        )
        .get(&positional(vec![
            text(like_pattern),
            Value::Integer(min_length),
            text(like_pattern),
            Value::Integer(min_length),
        ]))?;
    Ok(row.and_then(|row| {
        Some(PromptCompletion {
            text: text_column(&row, "text")?.to_owned(),
            source: text_column(&row, "src")?.to_owned(),
        })
    }))
}

/// What the autocomplete context reads.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AutocompleteQuery {
    pub like_pattern: String,
    /// The workspace to scope to; ignored with `include_global_history`.
    pub workspace_id: Option<String>,
    /// The process whose recent user turns to include.
    pub process_id: Option<String>,
    pub limit: i64,
    pub include_global_history: bool,
}

/// Rows of `text`, `source`, `workspaceId`, `processId` and `timestamp`,
/// newest first.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AutocompleteRows {
    pub exact_prefix_matches: Vec<Row>,
    pub recent_workspace_prompts: Vec<Row>,
    /// Empty without a `process_id`.
    pub recent_process_turns: Vec<Row>,
}

/// Prefix matches, recent initial prompts and the process's recent user
/// turns, each from unarchived processes and visible turns.
pub fn prompt_autocomplete_rows(
    database: &Database,
    query: &AutocompleteQuery,
) -> Result<AutocompleteRows> {
    let parameters = Parameters::Named(vec![
        ("workspaceId".to_owned(), text(query.workspace_id.as_deref().unwrap_or(""))),
        ("processId".to_owned(), text(query.process_id.as_deref().unwrap_or(""))),
        ("likePattern".to_owned(), text(&query.like_pattern)),
        ("limit".to_owned(), Value::Integer(query.limit)),
    ]);
    let scope = if query.include_global_history { "" } else { "AND p.workspace_id = @workspaceId" };
    let exact_prefix_matches = database
        .prepare(format!(
            "SELECT p.full_prompt AS text, 'initial' AS source, p.workspace_id AS workspaceId, \
                    p.id AS processId, p.start_time AS timestamp \
             FROM processes p \
             WHERE p.archived = 0 \
               AND p.full_prompt IS NOT NULL \
               AND length(trim(p.full_prompt)) > 0 \
               AND p.full_prompt LIKE @likePattern ESCAPE '\\' \
               {scope} \
             UNION ALL \
             SELECT ct.content AS text, 'follow-up' AS source, p.workspace_id AS workspaceId, \
                    ct.process_id AS processId, ct.timestamp AS timestamp \
             FROM conversation_turns ct \
             JOIN processes p ON p.id = ct.process_id \
             WHERE p.archived = 0 \
               AND ct.role = 'user' \
               AND ct.deleted_at IS NULL \
               AND COALESCE(ct.archived, 0) = 0 \
               AND ct.content IS NOT NULL \
               AND length(trim(ct.content)) > 0 \
               AND ct.content LIKE @likePattern ESCAPE '\\' \
               {scope} \
             ORDER BY timestamp DESC \
             LIMIT @limit"
        ))
        .all(&parameters)?;
    let recent_workspace_prompts = database
        .prepare(format!(
            "SELECT p.full_prompt AS text, 'initial' AS source, p.workspace_id AS workspaceId, \
                    p.id AS processId, p.start_time AS timestamp \
             FROM processes p \
             WHERE p.archived = 0 \
               AND p.full_prompt IS NOT NULL \
               AND length(trim(p.full_prompt)) > 0 \
               {scope} \
             ORDER BY p.start_time DESC \
             LIMIT @limit"
        ))
        .all(&parameters)?;
    let recent_process_turns = if query.process_id.as_deref().is_some_and(|id| !id.is_empty()) {
        database
            .prepare(format!(
                "SELECT ct.content AS text, 'follow-up' AS source, p.workspace_id AS workspaceId, \
                        ct.process_id AS processId, ct.timestamp AS timestamp \
                 FROM conversation_turns ct \
                 JOIN processes p ON p.id = ct.process_id \
                 WHERE p.archived = 0 \
                   AND ct.process_id = @processId \
                   AND ct.role = 'user' \
                   AND ct.deleted_at IS NULL \
                   AND COALESCE(ct.archived, 0) = 0 \
                   AND ct.content IS NOT NULL \
                   AND length(trim(ct.content)) > 0 \
                   {scope} \
                 ORDER BY ct.timestamp DESC \
                 LIMIT @limit"
            ))
            .all(&parameters)?
    } else {
        Vec::new()
    };
    Ok(AutocompleteRows { exact_prefix_matches, recent_workspace_prompts, recent_process_turns })
}

/// Up to `limit` distinct (exact text) non-blank prompts of a workspace,
/// most recent first: initial prompts and visible user turns of unarchived
/// processes. An empty workspace id has no history.
pub fn recent_user_prompts(
    database: &Database,
    workspace_id: &str,
    limit: i64,
) -> Result<Vec<String>> {
    if workspace_id.is_empty() {
        return Ok(Vec::new());
    }
    let limit = limit.clamp(1, 200);
    // Over-fetch so heavy duplication still leaves `limit` distinct prompts.
    let fetch_limit = (limit * 5).clamp(200, 1000);
    let rows = database
        .prepare(
            "SELECT text, ts FROM ( \
                SELECT full_prompt AS text, start_time AS ts \
                FROM processes \
                WHERE workspace_id = @workspaceId \
                  AND archived = 0 \
                  AND full_prompt IS NOT NULL \
                  AND length(trim(full_prompt)) > 0 \
                UNION ALL \
                SELECT ct.content AS text, ct.timestamp AS ts \
                FROM conversation_turns ct \
                JOIN processes p ON p.id = ct.process_id \
                WHERE p.workspace_id = @workspaceId \
                  AND p.archived = 0 \
                  AND ct.role = 'user' \
                  AND ct.deleted_at IS NULL \
                  AND COALESCE(ct.archived, 0) = 0 \
                  AND ct.content IS NOT NULL \
                  AND length(trim(ct.content)) > 0 \
            ) \
            ORDER BY ts DESC \
            LIMIT @fetchLimit",
        )
        .all(&Parameters::Named(vec![
            ("workspaceId".to_owned(), text(workspace_id)),
            ("fetchLimit".to_owned(), Value::Integer(fetch_limit)),
        ]))?;
    let mut seen = HashSet::new();
    let mut prompts = Vec::new();
    for row in &rows {
        let Some(prompt) = text_column(row, "text") else { continue };
        if seen.insert(prompt) {
            prompts.push(prompt.to_owned());
            if prompts.len() as i64 >= limit {
                break;
            }
        }
    }
    Ok(prompts)
}
