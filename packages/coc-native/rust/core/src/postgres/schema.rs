//! What the chat database needs in Postgres beside its tables: functions
//! named like the SQLite ones the store's SQL calls, the search index, and
//! the triggers.
//!
//! Every statement can run again on a database that has it.

/// The JSON functions of SQLite, on JSON kept as text. `json` and not
/// `jsonb` below: it keeps the order of an object's keys.
///
/// Postgres can't read `\u0000` and half an emoji (`\ud83d` alone), which
/// JavaScript writes when it cuts a text; they read as `\ufffd`.
const JSON_FUNCTIONS: &str = r#"
CREATE OR REPLACE FUNCTION coc_json(value text) RETURNS json
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT CASE WHEN value !~* '\\u(0000|d[89a-f])' THEN value ELSE
        regexp_replace(regexp_replace(regexp_replace(value,
            '(?<!\\)((?:\\\\)*)\\u0000', '\1\\ufffd', 'g'),
            '(?<!\\)((?:\\\\)*)\\u[dD][89abAB][0-9a-fA-F]{2}(?!\\u[dD][c-fC-F])', '\1\\ufffd', 'g'),
            '(?<!\\)(?<!\\u[dD][89abAB][0-9a-fA-F]{2})((?:\\\\)*)\\u[dD][c-fC-F][0-9a-fA-F]{2}', '\1\\ufffd', 'g')
    END::json
$f$;

CREATE OR REPLACE FUNCTION coc_json_path(path text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT CASE WHEN path = '$' THEN '{}'::text[] ELSE string_to_array(substr(path, 3), '.') END
$f$;

CREATE OR REPLACE FUNCTION json_valid(value text) RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$ SELECT value IS JSON $f$;

CREATE OR REPLACE FUNCTION json(value text) RETURNS json
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$ SELECT coc_json(value) $f$;

CREATE OR REPLACE FUNCTION json_extract(value text, path text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT coc_json(value) #>> coc_json_path(path)
$f$;

CREATE OR REPLACE FUNCTION json_type(value text, path text DEFAULT '$') RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT CASE json_typeof(found)
        WHEN 'string' THEN 'text'
        WHEN 'boolean' THEN found::text
        WHEN 'number' THEN CASE WHEN found::text ~ '[.eE]' THEN 'real' ELSE 'integer' END
        ELSE json_typeof(found) END
    FROM (SELECT coc_json(value) #> coc_json_path(path) AS found) AS at_path
$f$;

CREATE OR REPLACE FUNCTION json_array_length(value text, path text DEFAULT '$') RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT CASE json_typeof(found) WHEN 'array' THEN json_array_length(found)::bigint
        ELSE CASE WHEN found IS NOT NULL THEN 0 END END
    FROM (SELECT coc_json(value) #> coc_json_path(path) AS found) AS at_path
$f$;

CREATE OR REPLACE FUNCTION coc_json_items(value json) RETURNS TABLE (key text, item json)
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $f$
BEGIN
    IF json_typeof(value) = 'array' THEN
        RETURN QUERY SELECT (at - 1)::text, entry
            FROM json_array_elements(value) WITH ORDINALITY AS items(entry, at);
    ELSIF json_typeof(value) = 'object' THEN
        RETURN QUERY SELECT * FROM pg_catalog.json_each(value);
    ELSE
        RETURN QUERY SELECT NULL::text, value;
    END IF;
END
$f$;

CREATE OR REPLACE FUNCTION json_each(value text, path text DEFAULT '$') RETURNS TABLE (key text, value text)
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT items.key, items.item #>> '{}' FROM coc_json_items(coc_json($1) #> coc_json_path($2)) AS items
$f$;

CREATE OR REPLACE FUNCTION coc_json_put(target json, path text[], item json) RETURNS json
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$
DECLARE
    known text;
BEGIN
    IF cardinality(path) = 0 THEN
        RETURN item;
    ELSIF json_typeof(target) <> 'object' THEN
        RETURN target;
    END IF;
    SELECT string_agg(to_json(entry.key)::text || ':' || CASE WHEN entry.key = path[1]
            THEN coc_json_put(entry.value, path[2:], item) ELSE entry.value END::text, ',' ORDER BY at)
        || CASE WHEN bool_or(entry.key = path[1]) THEN '' ELSE ',' END
        INTO known FROM pg_catalog.json_each(target) WITH ORDINALITY AS entry(key, value, at);
    IF known IS NULL OR right(known, 1) = ',' THEN
        known := coalesce(known, '') || to_json(path[1])::text || ':'
            || coc_json_put('{}', path[2:], item)::text;
    END IF;
    RETURN '{' || known || '}';
END
$f$;

CREATE OR REPLACE FUNCTION json_set(value text, path text, item json) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT coc_json_put(coc_json(value), coc_json_path(path), item)::text
$f$;

CREATE OR REPLACE FUNCTION json_set(value text, path text, item text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
    SELECT json_set(value, path, coalesce(to_json(item), 'null'))
$f$;

CREATE OR REPLACE FUNCTION json_set(value text, path text, item text, path2 text, item2 text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
    SELECT json_set(json_set(value, path, item), path2, item2)
$f$;

CREATE OR REPLACE FUNCTION json_set(
    value text, path text, item text, path2 text, item2 text, path3 text, item3 text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
    SELECT json_set(json_set(value, path, item, path2, item2), path3, item3)
$f$;

CREATE OR REPLACE FUNCTION json_remove(value text, path text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT '{' || coalesce(string_agg(to_json(entry.key)::text || ':' || entry.value::text, ',' ORDER BY at)
        FILTER (WHERE entry.key <> substr(path, 3)), '') || '}'
    FROM pg_catalog.json_each(coc_json(value)) WITH ORDINALITY AS entry(key, value, at)
$f$;

CREATE OR REPLACE FUNCTION coc_json_arrow(value text, path text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT (coc_json(value) #> coc_json_path(path))::text
$f$;

DO $do$ BEGIN
    CREATE OPERATOR -> (LEFTARG = text, RIGHTARG = text, FUNCTION = coc_json_arrow);
EXCEPTION WHEN duplicate_function THEN NULL;
END $do$;

CREATE OR REPLACE FUNCTION instr(value text, part text) RETURNS bigint
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$ SELECT strpos(value, part)::bigint $f$;
"#;

/// The search index. Words are what SQLite's `unicode61` tokenizer makes of
/// a text: runs of letters and digits, in lower case and without accents.
const SEARCH: &str = r#"
CREATE TABLE IF NOT EXISTS conversation_search (
    rowid BIGINT PRIMARY KEY,
    content TEXT COLLATE "C",
    words TSVECTOR
);
CREATE INDEX IF NOT EXISTS idx_conversation_search_words ON conversation_search USING gin (words);

CREATE OR REPLACE FUNCTION coc_plain_words(content text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT regexp_replace(
        lower(regexp_replace(normalize(content, NFKD), '[\u0300-\u036f]+', '', 'g') COLLATE "und-x-icu"),
        '[^[:alnum:]]+' COLLATE "und-x-icu", ' ', 'g')
$f$;

-- An index entry holds 1 MB of words at most, so of a longer text only the
-- beginning is found.
CREATE OR REPLACE FUNCTION coc_words(content text) RETURNS tsvector
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $f$
DECLARE
    plain text := coc_plain_words(content);
BEGIN
    LOOP
        BEGIN
            RETURN to_tsvector('pg_catalog.simple', plain);
        EXCEPTION WHEN program_limit_exceeded THEN
            plain := left(plain, length(plain) / 2);
        END;
    END LOOP;
END
$f$;

-- A query as sanitize_fts_query writes it: quoted phrases that must all match.
CREATE OR REPLACE FUNCTION coc_search_query(query text) RETURNS tsquery
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $f$
DECLARE
    matched text[];
    phrase tsquery;
    asked tsquery;
BEGIN
    FOR matched IN SELECT regexp_matches(query, '"([^"]*)"(\*)?', 'g') LOOP
        phrase := phraseto_tsquery('pg_catalog.simple', coc_plain_words(matched[1]));
        IF matched[2] IS NOT NULL AND numnode(phrase) > 0 THEN
            phrase := (phrase::text || ':*')::tsquery;
        END IF;
        asked := coalesce(asked && phrase, phrase);
    END LOOP;
    RETURN asked;
END
$f$;
"#;

/// What a message is indexed as; `store::search_index` says it for SQLite.
const INDEXED_TEXT: &str = r#"
CREATE OR REPLACE FUNCTION coc_indexed_text(role text, content text, request text, source text)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $f$
DECLARE
    space constant text := E' \t\n\u000b\f\r';
    payload text;
    failing text;
    plain text;
    tag text;
    closes_at bigint;
BEGIN
    IF role <> 'user' OR content IS NULL THEN
        RETURN content;
    END IF;
    IF request ~ '^{receipt}[0-9a-f]{64}$' THEN
        IF strpos(content, '{result}') = 0 THEN
            RETURN '';
        END IF;
        payload := substr(content, strpos(content, '{result}') + length('{result}'));
        IF NOT json_valid(payload) OR json_type(payload) <> 'object' THEN
            RETURN '';
        END IF;
        RETURN btrim(coc_json_words(payload, 'title') || E'\n'
            || coalesce(nullif(coc_json_words(payload, 'reason'), ''), coc_json_words(payload, 'summary')), space);
    END IF;
    IF json_valid(source) AND json_extract(source, '$.source') = 'trigger'
        AND json_type(source, '$.prAutoFix') = 'object' THEN
        failing := json_extract(source, '$.prAutoFix.failingChecks');
        RETURN 'Auto-fix: ' || CASE
            WHEN json_extract(source, '$.prAutoFix.kind') = 'conflict' THEN 'merge conflict'
            WHEN json_type(source, '$.prAutoFix.failingChecks') = 'integer' AND failing::bigint > 0
                THEN failing || CASE WHEN failing = '1' THEN ' failing check' ELSE ' failing checks' END
            ELSE 'failing CI' END
            || ' on #' || coalesce(json_extract(source, '$.prAutoFix.prNumber'), '');
    END IF;
    plain := btrim(content, space);
    LOOP
        tag := substring(plain FROM '^<({tags})>');
        EXIT WHEN tag IS NULL;
        closes_at := strpos(plain, '</' || tag || '>');
        plain := CASE WHEN closes_at = 0 THEN ''
            ELSE ltrim(substr(plain, (closes_at + length(tag) + 3)::int), space) END;
    END LOOP;
    RETURN plain;
END
$f$;

CREATE OR REPLACE FUNCTION coc_json_words(value text, field text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $f$
    SELECT CASE WHEN json_type(value, '$.' || field) = 'text'
        THEN btrim(json_extract(value, '$.' || field), E' \t\n\u000b\f\r') ELSE '' END
$f$;
"#;

const TRIGGERS: &str = r#"
CREATE OR REPLACE FUNCTION coc_index_turn() RETURNS trigger LANGUAGE plpgsql AS $f$
DECLARE
    plain text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        DELETE FROM conversation_search WHERE rowid = OLD.id;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        plain := coc_indexed_text(NEW.role, NEW.content, NEW.relay_request_id, NEW.turn_source);
        INSERT INTO conversation_search (rowid, content, words) VALUES (NEW.id, plain, coc_words(plain));
    END IF;
    RETURN NULL;
END
$f$;
CREATE OR REPLACE TRIGGER conversation_search_changes AFTER INSERT OR DELETE ON conversation_turns
    FOR EACH ROW EXECUTE FUNCTION coc_index_turn();
CREATE OR REPLACE TRIGGER conversation_search_au
    AFTER UPDATE OF id, content, role, relay_request_id, turn_source ON conversation_turns
    FOR EACH ROW WHEN ((OLD.id, OLD.content, OLD.role, OLD.relay_request_id, OLD.turn_source)
        IS DISTINCT FROM (NEW.id, NEW.content, NEW.role, NEW.relay_request_id, NEW.turn_source))
    EXECUTE FUNCTION coc_index_turn();

CREATE OR REPLACE FUNCTION coc_history_changed() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    UPDATE processes SET history_revision = history_revision + 1
        WHERE id = CASE WHEN TG_OP = 'DELETE' THEN OLD.process_id ELSE NEW.process_id END;
    RETURN NULL;
END
$f$;
CREATE OR REPLACE TRIGGER history_turn_update AFTER UPDATE ON conversation_turns
    FOR EACH ROW WHEN ({changed}) EXECUTE FUNCTION coc_history_changed();
CREATE OR REPLACE TRIGGER history_turn_delete AFTER DELETE ON conversation_turns
    FOR EACH ROW EXECUTE FUNCTION coc_history_changed();

CREATE OR REPLACE FUNCTION coc_history_inserted() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id
        AND NEW.turn_index < (SELECT MAX(turn_index) FROM conversation_turns WHERE process_id = NEW.process_id);
    RETURN NULL;
END
$f$;
CREATE OR REPLACE TRIGGER history_turn_insert AFTER INSERT ON conversation_turns
    FOR EACH ROW EXECUTE FUNCTION coc_history_inserted();

CREATE OR REPLACE FUNCTION coc_history_replaced() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.process_id
        AND EXISTS (SELECT 1 FROM conversation_turns
            WHERE process_id = NEW.process_id AND turn_index = NEW.turn_index);
    RETURN NEW;
END
$f$;
CREATE OR REPLACE TRIGGER history_turn_replace BEFORE INSERT ON conversation_turns
    FOR EACH ROW EXECUTE FUNCTION coc_history_replaced();

CREATE OR REPLACE FUNCTION coc_history_compacted() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    -- In brackets: an IF ends its condition at the first THEN outside of them.
    IF (CASE WHEN json_valid(NEW.metadata) THEN json_extract(NEW.metadata, '$.compaction.state') END = 'completed'
        AND CASE WHEN json_valid(OLD.metadata) THEN json_extract(OLD.metadata, '$.compaction') END
            IS DISTINCT FROM json_extract(NEW.metadata, '$.compaction')) THEN
        UPDATE processes SET history_revision = history_revision + 1 WHERE id = NEW.id;
    END IF;
    RETURN NULL;
END
$f$;
CREATE OR REPLACE TRIGGER history_compaction_complete AFTER UPDATE OF metadata ON processes
    FOR EACH ROW EXECUTE FUNCTION coc_history_compacted();

CREATE OR REPLACE FUNCTION coc_process_deleted() RETURNS trigger LANGUAGE plpgsql AS $f$
BEGIN
    DELETE FROM process_results WHERE process_id = OLD.id;
    RETURN NULL;
END
$f$;
CREATE OR REPLACE TRIGGER process_results_delete AFTER DELETE ON processes
    FOR EACH ROW EXECUTE FUNCTION coc_process_deleted();
"#;

/// The functions, the search index and the triggers, for tables that exist.
/// `history_fields` are the message columns whose change is an edit of a
/// chat's history; `visibility` those that also count while it streams.
pub fn definitions(history_fields: &[&str], visibility: &[&str], names: &SearchNames) -> String {
    let differs = |field: &&str| format!("OLD.{field} IS DISTINCT FROM NEW.{field}");
    let any = |fields: &[&str]| fields.iter().map(differs).collect::<Vec<_>>().join(" OR ");
    let changed = format!(
        "(COALESCE(OLD.streaming, 0) = 0 AND ({})) OR {}",
        any(history_fields),
        any(visibility)
    );
    let indexed = INDEXED_TEXT
        .replace("{receipt}", names.receipt)
        .replace("{result}", names.result)
        .replace("{tags}", &names.blocks.join("|"));
    [JSON_FUNCTIONS, SEARCH, &indexed, &TRIGGERS.replace("{changed}", &changed)].concat()
}

/// The marks by which a message is indexed as something else than its text.
pub struct SearchNames<'a> {
    pub receipt: &'a str,
    pub result: &'a str,
    pub blocks: &'a [&'a str],
}
