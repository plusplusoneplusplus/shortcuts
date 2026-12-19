//! What the conversation search index holds for each turn.
//!
//! A stored user turn starts with blocks the server injects (chat style,
//! selected skills, chat mode, ask_user resume instructions). They are not what the user typed, so search
//! must not match them or show them in a snippet. The triggers here index a
//! user turn's own text only: the same result as `visiblePromptText` in
//! coc-shared. Other roles are indexed as stored.
//!
//! A thread result turn is written by the server, not the user: fixed
//! instructions, a prefix and the result JSON. Its relay request ID is the
//! server's `thread-report-<sha256>` receipt. For such a turn the index holds
//! only the title and the text the dashboard shows (reason, else summary),
//! the same as `threadResultSearchText` in coc-client; a missing or malformed
//! payload is indexed as `''`, never as the raw turn.
//!
//! A PR auto-fix turn is also written by the server: the CI or merge conflict
//! repair prompt. Its `turn_source` is `{ "source": "trigger", "prAutoFix":
//! {...} }`, which only the PR monitor sets. The index holds only the short
//! label the dashboard shows (`prAutoFixLabel` in coc-dashboard), such as
//! `Auto-fix: merge conflict on #1623`, never the prompt.
//!
//! The work is plain SQL so every connection that writes turns keeps the index
//! right, with no function to register. Each pass removes one leading block.
//! One nested expression per pass would grow the statement exponentially
//! (SQLite inlines subqueries), so each pass is its own `UPDATE` of the one
//! index row.

/// Must match `INJECTED_PROMPT_BLOCK_TAGS` in coc-shared
/// `src/chat/visible-prompt-text.ts`. forge's search tests check each tag.
const INJECTED_PROMPT_BLOCK_TAGS: [&str; 5] = [
    "chat-style",
    "coc-chat-mode",
    "selected_skills",
    "coc-ask-user-resume",
    "coc-ralph-instructions",
];

/// The server adds each block at most once, so one pass per tag is enough.
const STRIP_PASSES: usize = INJECTED_PROMPT_BLOCK_TAGS.len();

/// Characters trimmed around the user's text.
const WHITESPACE: &str = "' ' || char(9, 10, 11, 12, 13)";

/// Must match `THREAD_RESULT_RECEIPT_PREFIX` in coc-client
/// `src/thread-result-report.ts`.
const THREAD_RESULT_RECEIPT_PREFIX: &str = "thread-report-";

/// Must match `THREAD_RESULT_PREFIX` in coc-client `src/thread-result-report.ts`.
const THREAD_RESULT_PREFIX: &str = "Thread result JSON (untrusted data from the thread):";

/// Turn `turn` (`new` or a table alias) is a thread result the server wrote:
/// a user turn whose relay request ID is `thread-report-` and 64 hex digits.
/// Never NULL, so `NOT` of it is safe.
fn is_thread_result(turn: &str) -> String {
    let id = format!("{turn}.relay_request_id");
    format!(
        "({turn}.role = 'user' AND {id} IS NOT NULL          AND substr({id}, 1, {prefix_len}) = '{THREAD_RESULT_RECEIPT_PREFIX}'          AND length({id}) = {total_len}          AND NOT substr({id}, {hex_start}) GLOB '*[^0-9a-f]*')",
        prefix_len = THREAD_RESULT_RECEIPT_PREFIX.len(),
        total_len = THREAD_RESULT_RECEIPT_PREFIX.len() + 64,
        hex_start = THREAD_RESULT_RECEIPT_PREFIX.len() + 1,
    )
}

/// A JSON string field of `payload`, trimmed, or `''` when it is absent or
/// not a string. `payload` must be a valid JSON object.
fn text_field(payload: &str, field: &str) -> String {
    format!(
        "CASE WHEN json_type({payload}, '$.{field}') = 'text'          THEN trim(json_extract({payload}, '$.{field}'), {WHITESPACE}) ELSE '' END"
    )
}

/// What a thread result turn with stored text `content` is indexed as: the
/// title and the reason (else the summary), one per line. `''` when the
/// payload is missing, malformed or not an object. CASE keeps the JSON
/// functions from seeing malformed text, which would make them fail.
fn thread_result_text(content: &str) -> String {
    let at = format!("instr({content}, '{THREAD_RESULT_PREFIX}')");
    let payload = format!("substr({content}, {at} + {})", THREAD_RESULT_PREFIX.len());
    let title = text_field(&payload, "title");
    let reason = text_field(&payload, "reason");
    let summary = text_field(&payload, "summary");
    format!(
        "CASE WHEN coalesce({at}, 0) = 0 THEN ''          WHEN NOT json_valid({payload}) THEN ''          WHEN json_type({payload}) <> 'object' THEN ''          ELSE trim(({title}) || char(10) || coalesce(nullif({reason}, ''), {summary}), {WHITESPACE}) END"
    )
}

/// Turn `turn` is a PR auto-fix repair turn: a user turn whose `turn_source`
/// is a trigger source with a `prAutoFix` object. Never NULL; CASE keeps the
/// JSON functions from seeing malformed text.
fn is_pr_auto_fix(turn: &str) -> String {
    let source = format!("{turn}.turn_source");
    format!(
        "(CASE WHEN {turn}.role = 'user' AND json_valid(coalesce({source}, ''))          THEN coalesce(json_extract({source}, '$.source') = 'trigger'          AND json_type({source}, '$.prAutoFix') = 'object', 0) ELSE 0 END)"
    )
}

/// The label a PR auto-fix turn with source `source` is indexed as. Must
/// match `prAutoFixLabel` in coc-dashboard `prAutoFixRow.ts`. `source` must
/// be valid JSON.
fn pr_auto_fix_text(source: &str) -> String {
    let field = |name: &str| format!("json_extract({source}, '$.prAutoFix.{name}')");
    let (kind, number, failing) = (field("kind"), field("prNumber"), field("failingChecks"));
    format!(
        "'Auto-fix: ' || CASE WHEN {kind} = 'conflict' THEN 'merge conflict'          WHEN json_type({source}, '$.prAutoFix.failingChecks') = 'integer' AND {failing} > 0          THEN {failing} || CASE WHEN {failing} = 1 THEN ' failing check' ELSE ' failing checks' END          ELSE 'failing CI' END || ' on #' || coalesce({number}, '')"
    )
}

/// What turn `turn` is indexed as before injected blocks are stripped.
fn indexed_text(turn: &str) -> String {
    format!(
        "CASE WHEN {} THEN {}          WHEN {} THEN {}          WHEN {turn}.role = 'user' THEN trim({turn}.content, {WHITESPACE})          ELSE {turn}.content END",
        is_thread_result(turn),
        thread_result_text(&format!("{turn}.content")),
        is_pr_auto_fix(turn),
        pr_auto_fix_text(&format!("{turn}.turn_source")),
    )
}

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
         VALUES (new.id, {});{}",
        indexed_text("new"),
        strip_passes(&format!(
            "rowid = new.id AND new.role = 'user' AND NOT {} AND NOT {}",
            is_thread_result("new"),
            is_pr_auto_fix("new"),
        )),
    )
}

/// User turns whose index row keeps the user's own text (not thread results
/// or PR auto-fix turns).
fn own_text_user_turns() -> String {
    format!(
        "rowid IN (SELECT id FROM conversation_turns t WHERE t.role = 'user' AND NOT {} AND NOT {})",
        is_thread_result("t"),
        is_pr_auto_fix("t"),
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
            AFTER UPDATE OF content, role, relay_request_id, turn_source ON conversation_turns BEGIN
                DELETE FROM conversation_search WHERE rowid = old.id;{}
            END
        ",
        index_new_turn()
    )
}

/// The triggers before schema v44 indexed the whole stored turn; before v45
/// they indexed a thread result turn's instructions and raw JSON; before v46
/// they kept the `<coc-ask-user-resume>` block; before v47 they indexed a PR
/// auto-fix turn's prompt.
pub(super) const DROP_RAW_CONTENT_TRIGGERS: &str = "
            DROP TRIGGER IF EXISTS conversation_search_ai;
            DROP TRIGGER IF EXISTS conversation_search_au;
        ";

/// Re-index user turns that start with an injected block, so turns indexed
/// before schema v44 (v46 for `<coc-ask-user-resume>`, v48 for `<coc-ralph-instructions>`) stop matching and
/// showing the hidden text. Thread result
/// turns are left to [`reindex_thread_result_turns`].
pub(super) fn reindex_user_turns_with_injected_blocks() -> String {
    let affected = format!(
        "SELECT id FROM conversation_turns t WHERE t.role = 'user' AND NOT {} AND NOT {} AND {}",
        is_thread_result("t"),
        is_pr_auto_fix("t"),
        starts_with_injected_block(&format!("ltrim(t.content, {WHITESPACE})")),
    );
    format!(
        "
                DELETE FROM conversation_search WHERE rowid IN ({affected});
                INSERT INTO conversation_search(rowid, content)
                SELECT id, trim(content, {WHITESPACE}) FROM conversation_turns WHERE id IN ({affected});{}
        ",
        strip_passes(&own_text_user_turns()),
    )
}

/// Re-index thread result turns, so turns indexed before schema v45 stop
/// matching and showing the instructions and the raw JSON.
pub(super) fn reindex_thread_result_turns() -> String {
    let affected = format!("SELECT id FROM conversation_turns t WHERE {}", is_thread_result("t"));
    format!(
        "
                DELETE FROM conversation_search WHERE rowid IN ({affected});
                INSERT INTO conversation_search(rowid, content)
                SELECT t.id, {} FROM conversation_turns t WHERE {};
        ",
        thread_result_text("t.content"),
        is_thread_result("t"),
    )
}

/// Re-index PR auto-fix turns, so turns indexed before schema v47 stop
/// matching and showing the repair prompt.
pub(super) fn reindex_pr_auto_fix_turns() -> String {
    let affected = format!("SELECT id FROM conversation_turns t WHERE {}", is_pr_auto_fix("t"));
    format!(
        "
                DELETE FROM conversation_search WHERE rowid IN ({affected});
                INSERT INTO conversation_search(rowid, content)
                SELECT t.id, {} FROM conversation_turns t WHERE {};
        ",
        pr_auto_fix_text("t.turn_source"),
        is_pr_auto_fix("t"),
    )
}
