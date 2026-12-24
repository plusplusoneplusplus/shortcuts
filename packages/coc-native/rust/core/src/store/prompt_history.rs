//! Prompt history reads: inline completion, autocomplete context and the
//! recent prompts behind up/down-arrow navigation.
//!
//! [`best_completion`] and [`autocomplete_context`] take the prefix as typed
//! (ported from forge's `SqliteProcessStore`); the row reads under them take a
//! ready `LIKE` pattern (escaped with `\`).

use std::collections::HashSet;

use super::sql::{positional, text, text_column};
use crate::sqlite::{Database, Parameters, Result, Row, Value};
use crate::transcripts::json::write_js_string;
use crate::transcripts::turns::is_js_space;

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
                  AND lower(p.full_prompt) LIKE ? ESCAPE '\\' \
                  AND length(p.full_prompt) > ? \
                UNION ALL \
                SELECT ct.content AS text, ct.timestamp AS ts, 'follow-up' AS src \
                FROM conversation_turns ct \
                WHERE ct.role = 'user' \
                  AND ct.deleted_at IS NULL \
                  AND COALESCE(ct.archived, 0) = 0 \
                  AND ct.content IS NOT NULL \
                  AND lower(ct.content) LIKE ? ESCAPE '\\' \
                  AND length(ct.content) > ? \
            ), spellings AS ( \
                SELECT text, \
                       COUNT(*) OVER same AS cnt, \
                       MAX(ts) OVER same AS max_ts, \
                       MIN(src) OVER same AS src, \
                       ROW_NUMBER() OVER (PARTITION BY lower(text) ORDER BY ts DESC) AS place \
                FROM candidates \
                WINDOW same AS (PARTITION BY lower(text)) \
            ) \
            SELECT text, src FROM spellings \
            WHERE place = 1 \
            ORDER BY cnt DESC, max_ts DESC, length(text) ASC \
            LIMIT 1",
        )
        .get(&positional(vec![
            text(&like_pattern.to_ascii_lowercase()),
            Value::Integer(min_length),
            text(&like_pattern.to_ascii_lowercase()),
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
        ("likePattern".to_owned(), text(&query.like_pattern.to_ascii_lowercase())),
        ("limit".to_owned(), Value::Integer(query.limit)),
    ]);
    let scope = if query.include_global_history { "" } else { "AND p.workspace_id = @workspaceId" };
    let exact_prefix_matches = database
        .prepare(format!(
            "SELECT p.full_prompt AS text, 'initial' AS source, p.workspace_id AS \"workspaceId\", \
                    p.id AS \"processId\", p.start_time AS timestamp \
             FROM processes p \
             WHERE p.archived = 0 \
               AND p.full_prompt IS NOT NULL \
               AND length(trim(p.full_prompt)) > 0 \
               AND lower(p.full_prompt) LIKE @likePattern ESCAPE '\\' \
               {scope} \
             UNION ALL \
             SELECT ct.content AS text, 'follow-up' AS source, p.workspace_id AS \"workspaceId\", \
                    ct.process_id AS \"processId\", ct.timestamp AS timestamp \
             FROM conversation_turns ct \
             JOIN processes p ON p.id = ct.process_id \
             WHERE p.archived = 0 \
               AND ct.role = 'user' \
               AND ct.deleted_at IS NULL \
               AND COALESCE(ct.archived, 0) = 0 \
               AND ct.content IS NOT NULL \
               AND length(trim(ct.content)) > 0 \
               AND lower(ct.content) LIKE @likePattern ESCAPE '\\' \
               {scope} \
             ORDER BY timestamp DESC \
             LIMIT @limit"
        ))
        .all(&parameters)?;
    let recent_workspace_prompts = database
        .prepare(format!(
            "SELECT p.full_prompt AS text, 'initial' AS source, p.workspace_id AS \"workspaceId\", \
                    p.id AS \"processId\", p.start_time AS timestamp \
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
                "SELECT ct.content AS text, 'follow-up' AS source, p.workspace_id AS \"workspaceId\", \
                        ct.process_id AS \"processId\", ct.timestamp AS timestamp \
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

/// `prefix.replace(/^\s+/, '')`: the typed prefix as history is matched against it.
pub fn trim_prefix(prefix: &str) -> &str {
    prefix.trim_start_matches(is_js_space)
}

/// The prefix as a `LIKE` pattern: `\`, `%` and `_` escaped with `\`, then `%`.
pub fn like_prefix_pattern(prefix: &str) -> String {
    let mut pattern = String::with_capacity(prefix.len() + 1);
    for c in prefix.chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The single best inline completion for a typed prefix: the suffix to
/// append, from the most frequent matching prompt or user turn (then the
/// most recent, then the shortest). `None` for a prefix shorter than
/// `min_prefix_len` or longer than 500 UTF-16 units once leading whitespace
/// is trimmed, or when nothing extends it.
pub fn best_completion(
    database: &Database,
    raw_prefix: &str,
    min_prefix_len: f64,
) -> Result<Option<PromptCompletion>> {
    let trimmed = trim_prefix(raw_prefix);
    let length = utf16_len(trimmed);
    if (length as f64) < min_prefix_len || length > 500 {
        return Ok(None);
    }
    let Some(row) = best_prompt_completion(database, &like_prefix_pattern(trimmed), length as i64)?
    else {
        return Ok(None);
    };
    // LIKE folds ASCII case only, so the history's first `length` units are
    // the typed prefix in some case; the suffix is the history's own text.
    let units: Vec<u16> = row.text.encode_utf16().collect();
    let completion = String::from_utf16_lossy(units.get(length..).unwrap_or_default());
    if completion.is_empty() {
        return Ok(None);
    }
    Ok(Some(PromptCompletion { text: completion, source: row.source }))
}

/// One prompt history entry for autocomplete.
#[derive(Clone, Debug, PartialEq)]
pub struct AutocompleteItem {
    pub text: String,
    /// `initial` or `follow-up`.
    pub source: String,
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    pub timestamp: String,
    /// The text starts with the trimmed prefix, ignoring case.
    pub prefix_match: bool,
}

/// Prompt history around a typed prefix.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AutocompleteContext {
    pub exact_prefix_matches: Vec<AutocompleteItem>,
    pub recent_workspace_prompts: Vec<AutocompleteItem>,
    pub recent_process_turns: Vec<AutocompleteItem>,
    /// `<items>:<latest timestamp>:<prefix matches>`; changes whenever the lists do.
    pub history_fingerprint: String,
}

impl AutocompleteContext {
    /// forge's `PromptAutocompleteContext` JSON, keys in its order.
    pub fn to_json(&self) -> String {
        let mut out = String::from("{");
        for (index, (key, items)) in [
            ("exactPrefixMatches", &self.exact_prefix_matches),
            ("recentWorkspacePrompts", &self.recent_workspace_prompts),
            ("recentProcessTurns", &self.recent_process_turns),
        ]
        .into_iter()
        .enumerate()
        {
            if index > 0 {
                out.push(',');
            }
            out.push_str(&format!("\"{key}\":["));
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str("{\"text\":");
                write_js_string(&mut out, &item.text);
                out.push_str(",\"source\":");
                write_js_string(&mut out, &item.source);
                for (key, value) in
                    [("workspaceId", &item.workspace_id), ("processId", &item.process_id)]
                {
                    if let Some(value) = value {
                        out.push_str(&format!(",\"{key}\":"));
                        write_js_string(&mut out, value);
                    }
                }
                out.push_str(",\"timestamp\":");
                write_js_string(&mut out, &item.timestamp);
                out.push_str(&format!(",\"prefixMatch\":{}}}", item.prefix_match));
            }
            out.push(']');
        }
        out.push_str(",\"historyFingerprint\":");
        write_js_string(&mut out, &self.history_fingerprint);
        out.push('}');
        out
    }
}

/// Options of [`autocomplete_context`].
#[derive(Clone, Debug, Default)]
pub struct AutocompleteOptions {
    pub workspace_id: Option<String>,
    pub process_id: Option<String>,
    /// Clamped to 1..=50; 12 when absent.
    pub limit: Option<f64>,
    pub include_global_history: bool,
}

fn row_text(row: &Row, column: &str) -> String {
    text_column(row, column).unwrap_or_default().to_owned()
}

fn autocomplete_items(rows: &[Row], lower_prefix: &str) -> Vec<AutocompleteItem> {
    rows.iter()
        .map(|row| {
            let text = row_text(row, "text");
            let prefix_match =
                !lower_prefix.is_empty() && text.to_lowercase().starts_with(lower_prefix);
            AutocompleteItem {
                source: row_text(row, "source"),
                workspace_id: Some(row_text(row, "workspaceId")).filter(|id| !id.is_empty()),
                process_id: Some(row_text(row, "processId")).filter(|id| !id.is_empty()),
                timestamp: row_text(row, "timestamp"),
                prefix_match,
                text,
            }
        })
        .collect()
}

/// Prefix matches, the workspace's recent prompts and the process's recent
/// user turns for a typed prefix. Without a workspace or global history
/// there is no scope, and every list is empty.
pub fn autocomplete_context(
    database: &Database,
    raw_prefix: &str,
    options: &AutocompleteOptions,
) -> Result<AutocompleteContext> {
    let trimmed = trim_prefix(raw_prefix);
    // `Math.max(1, Math.min(limit, 50))`; NaN stays NaN and binds as 0.
    let limit = options.limit.unwrap_or(12.0);
    let limit = if limit.is_nan() { 0 } else { limit.clamp(1.0, 50.0) as i64 };
    let scoped = options.include_global_history
        || options.workspace_id.as_deref().is_some_and(|id| !id.is_empty());
    if !scoped {
        return Ok(AutocompleteContext {
            history_fingerprint: "0::0".into(),
            ..Default::default()
        });
    }
    let rows = prompt_autocomplete_rows(
        database,
        &AutocompleteQuery {
            like_pattern: like_prefix_pattern(trimmed),
            workspace_id: options.workspace_id.clone(),
            process_id: options.process_id.clone(),
            limit,
            include_global_history: options.include_global_history,
        },
    )?;
    let lower_prefix = trimmed.to_lowercase();
    let exact_prefix_matches = autocomplete_items(&rows.exact_prefix_matches, &lower_prefix);
    let recent_workspace_prompts =
        autocomplete_items(&rows.recent_workspace_prompts, &lower_prefix);
    let recent_process_turns = autocomplete_items(&rows.recent_process_turns, &lower_prefix);
    let all = || {
        exact_prefix_matches.iter().chain(&recent_workspace_prompts).chain(&recent_process_turns)
    };
    // `>` on strings compares UTF-16 code units.
    let latest = all().map(|item| item.timestamp.as_str()).fold("", |max, timestamp| {
        if timestamp.encode_utf16().gt(max.encode_utf16()) {
            timestamp
        } else {
            max
        }
    });
    let history_fingerprint =
        format!("{}:{}:{}", all().count(), latest, all().filter(|item| item.prefix_match).count());
    Ok(AutocompleteContext {
        exact_prefix_matches,
        recent_workspace_prompts,
        recent_process_turns,
        history_fingerprint,
    })
}
