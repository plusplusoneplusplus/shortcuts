//! What the conversation search index holds for each turn.
//!
//! A stored user turn starts with blocks the server injects (chat style,
//! selected skills, chat mode). They are not what the user typed, so search
//! must not match them or show them in a snippet. The triggers here index a
//! user turn's own text only: the same result as `visiblePromptText` in
//! coc-shared. Other roles are indexed as stored.
//!
//! The work is plain SQL so every connection that writes turns keeps the index
//! right, with no function to register. Each pass removes one leading block.
//! One nested expression per pass would grow the statement exponentially
//! (SQLite inlines subqueries), so each pass is its own `UPDATE` of the one
//! index row.

/// Must match `INJECTED_PROMPT_BLOCK_TAGS` in coc-shared
/// `src/chat/visible-prompt-text.ts`. forge's search tests check each tag.
const INJECTED_PROMPT_BLOCK_TAGS: [&str; 3] = ["chat-style", "coc-chat-mode", "selected_skills"];

/// The server adds each block at most once, so one pass per tag is enough.
const STRIP_PASSES: usize = INJECTED_PROMPT_BLOCK_TAGS.len();

/// Characters trimmed around the user's text.
const WHITESPACE: &str = "' ' || char(9, 10, 11, 12, 13)";

/// `value` starts with an injected block's opening tag.
fn starts_with_injected_block(value: &str) -> String {
    let checks = INJECTED_PROMPT_BLOCK_TAGS
        .iter()
        .map(|tag| format!("substr({value}, 1, {}) = '<{tag}>'", tag.len() + 2))
        .collect::<Vec<_>>()
        .join(" OR ");
    format!("({checks})")
}

/// `value` without its leading injected block, or `''` when the block has no
/// closing tag (the text is cut inside it). `value` must already be trimmed.
fn without_leading_block(value: &str) -> String {
    let cases = INJECTED_PROMPT_BLOCK_TAGS
        .iter()
        .map(|tag| {
            let close = format!("</{tag}>");
            format!(
                "\n                    WHEN substr({value}, 1, {open_len}) = '<{tag}>' THEN \
                 CASE WHEN instr({value}, '{close}') > 0 \
                 THEN ltrim(substr({value}, instr({value}, '{close}') + {close_len}), {WHITESPACE}) \
                 ELSE '' END",
                open_len = tag.len() + 2,
                close_len = close.len(),
            )
        })
        .collect::<String>();
    format!("CASE{cases}\n                    ELSE {value} END")
}

/// Statements that strip the leading injected blocks from the index rows
/// `rows` selects, one block per statement.
fn strip_passes(rows: &str) -> String {
    let update = format!(
        "\n                UPDATE conversation_search SET content = {}\n                \
         WHERE {rows} AND {};",
        without_leading_block("content"),
        starts_with_injected_block("content"),
    );
    update.repeat(STRIP_PASSES)
}

/// Add turn `new` to the index.
fn index_new_turn() -> String {
    format!(
        "\n                INSERT INTO conversation_search(rowid, content)\n                \
         VALUES (new.id, CASE WHEN new.role = 'user' THEN trim(new.content, {WHITESPACE}) ELSE new.content END);{}",
        strip_passes("rowid = new.id AND new.role = 'user'"),
    )
}

pub(super) fn conversation_search_insert_trigger() -> String {
    format!(
        "
            CREATE TRIGGER IF NOT EXISTS conversation_search_ai
            AFTER INSERT ON conversation_turns BEGIN{}
            END
        ",
        index_new_turn()
    )
}

pub(super) fn conversation_search_update_trigger() -> String {
    format!(
        "
            CREATE TRIGGER IF NOT EXISTS conversation_search_au
            AFTER UPDATE OF content ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;{}
            END
        ",
        index_new_turn()
    )
}

/// The triggers before schema v44 indexed the whole stored turn.
pub(super) const DROP_RAW_CONTENT_TRIGGERS: &str = "
            DROP TRIGGER IF EXISTS conversation_search_ai;
            DROP TRIGGER IF EXISTS conversation_search_au;
        ";

/// Re-index user turns that start with an injected block, so turns indexed
/// before schema v44 stop matching and showing the hidden text.
pub(super) fn reindex_user_turns_with_injected_blocks() -> String {
    let affected = format!(
        "SELECT id FROM conversation_turns WHERE role = 'user' AND {}",
        starts_with_injected_block(&format!("ltrim(content, {WHITESPACE})")),
    );
    format!(
        "
                DELETE FROM conversation_search WHERE rowid IN ({affected});
                INSERT INTO conversation_search(rowid, content)
                SELECT id, trim(content, {WHITESPACE}) FROM conversation_turns WHERE id IN ({affected});{}
        ",
        strip_passes("rowid IN (SELECT id FROM conversation_turns WHERE role = 'user')"),
    )
}
