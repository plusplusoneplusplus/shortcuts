use std::fs;

use coc_native_core::sqlite::process_reads::{
    get_all_processes, get_all_processes_json, get_conversation_turns, get_conversation_turns_json,
    get_process_summaries, get_token_usage_turns, list_recent_processes, ProcessFilter,
    RecentFilter,
};
use coc_native_core::sqlite::process_search::{
    sanitize_fts_query, search_conversations, SearchFilter,
};
use coc_native_core::sqlite::process_writes::{upsert_streaming_turn, StreamingTurnInput};
use coc_native_core::sqlite::{Database, Error, Parameters, Value};
use tempfile::tempdir;

fn positional(values: impl IntoIterator<Item = Value>) -> Parameters {
    Parameters::Positional(values.into_iter().collect())
}

#[test]
fn database_handles_can_cross_worker_threads() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Database>();
}

#[test]
fn token_usage_turn_read_selects_only_usage_fields_including_deleted_turns() {
    let database = Database::open(":memory:", false).unwrap();
    coc_native_core::store::schema::initialize(&database).unwrap();
    database
        .exec(
            "INSERT INTO processes (id, workspace_id, status, start_time) VALUES \
             ('one', 'ws', 'completed', '2026-12-10T00:00:00Z'), \
             ('two', 'ws', 'completed', '2026-12-10T00:00:00Z'); \
             INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, token_usage, model, provider) \
             VALUES ('one', 0, 'assistant', 'must not be read', '2026-12-11T00:00:00Z', '{\"inputTokens\":3}', 'm1', 'copilot'); \
             INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, token_usage, deleted_at) \
             VALUES ('one', 1, 'assistant', 'deleted', '2026-12-12T00:00:00Z', '{\"inputTokens\":4}', '2026-12-13T00:00:00Z'); \
             INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp, token_usage) \
             VALUES ('two', 0, 'assistant', 'other chat', '2026-12-12T00:00:00Z', '{\"inputTokens\":5}');",
        )
        .unwrap();

    let rows = get_token_usage_turns(&database, Some(&["one".to_owned()])).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows[0].keys().map(String::as_str).collect::<Vec<_>>(),
        ["model", "process_id", "provider", "timestamp", "token_usage"]
    );
    assert_eq!(rows[0]["process_id"], Value::Text("one".into()));
    assert_eq!(rows[0]["token_usage"], Value::Text("{\"inputTokens\":3}".into()));
    assert_eq!(rows[1]["timestamp"], Value::Text("2026-12-12T00:00:00Z".into()));
    assert_eq!(rows[1]["token_usage"], Value::Text("{\"inputTokens\":4}".into()));
}

#[test]
fn diagnostic_reads_count_and_reset_real_statement_work() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec("CREATE TABLE work (id INTEGER PRIMARY KEY); INSERT INTO work VALUES (1), (2), (3)")
        .unwrap();
    let seek = database.prepare("SELECT id FROM work WHERE id = ?");
    let parameters = positional([Value::Integer(2)]);
    let (rows, steps, scans) = seek.all_with_stats(&parameters).unwrap();
    assert_eq!(rows[0]["id"], Value::Integer(2));
    assert!(steps > 0);
    assert_eq!(scans, 0);
    assert_eq!(seek.all_with_stats(&parameters).unwrap(), (rows, steps, scans));
    let (_, _, scans) =
        database.prepare("SELECT id FROM work").all_with_stats(&Parameters::None).unwrap();
    assert_eq!(scans, 2);
}

#[test]
fn executes_queries_and_preserves_sqlite_value_types() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec("CREATE TABLE values_table (id INTEGER PRIMARY KEY, real REAL, text TEXT, blob BLOB, nullable TEXT)")
        .unwrap();
    let result = database
        .prepare("INSERT INTO values_table (real, text, blob, nullable) VALUES (?, ?, ?, ?)")
        .run(&positional([
            Value::Real(1.25),
            Value::Text("hello".into()),
            Value::Blob(vec![0, 1, 255]),
            Value::Null,
        ]))
        .unwrap();
    assert_eq!(result.changes, 1);
    assert_eq!(result.last_insert_rowid, 1);

    let row = database
        .prepare("SELECT id, real, text, blob, nullable FROM values_table")
        .get(&Parameters::None)
        .unwrap()
        .unwrap();
    assert_eq!(row["id"], Value::Integer(1));
    assert_eq!(row["real"], Value::Real(1.25));
    assert_eq!(row["text"], Value::Text("hello".into()));
    assert_eq!(row["blob"], Value::Blob(vec![0, 1, 255]));
    assert_eq!(row["nullable"], Value::Null);
}

#[test]
fn supports_all_sqlite_named_parameter_prefixes() {
    let database = Database::open(":memory:", false).unwrap();
    let row = database
        .prepare("SELECT @at AS at_value, :colon AS colon_value, $dollar AS dollar_value")
        .get(&Parameters::Named(vec![
            ("at".into(), Value::Integer(1)),
            ("colon".into(), Value::Integer(2)),
            ("dollar".into(), Value::Integer(3)),
        ]))
        .unwrap()
        .unwrap();
    assert_eq!(row["at_value"], Value::Integer(1));
    assert_eq!(row["colon_value"], Value::Integer(2));
    assert_eq!(row["dollar_value"], Value::Integer(3));
}

#[test]
fn cached_writer_statements_clear_bindings_and_follow_schema_changes() {
    let database = Database::open(":memory:", false).unwrap();
    database.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT)").unwrap();
    let insert = database.prepare("INSERT INTO items (id, value) VALUES (@id, @value)");
    insert
        .run(&Parameters::Named(vec![
            ("id".into(), Value::Integer(1)),
            ("value".into(), Value::Text("first".into())),
        ]))
        .unwrap();
    insert.run(&Parameters::Named(vec![("id".into(), Value::Integer(2))])).unwrap();

    let lookup = database.prepare("SELECT value FROM items WHERE id = ?");
    assert_eq!(
        lookup.get(&positional([Value::Integer(1)])).unwrap().unwrap()["value"],
        Value::Text("first".into())
    );
    assert_eq!(
        lookup.get(&positional([Value::Integer(2)])).unwrap().unwrap()["value"],
        Value::Null
    );
    let list = database.prepare("SELECT value FROM items WHERE id >= @start ORDER BY id");
    assert_eq!(
        list.all(&Parameters::Named(vec![("start".into(), Value::Integer(1))]))
            .unwrap()
            .into_iter()
            .map(|row| row["value"].clone())
            .collect::<Vec<_>>(),
        vec![Value::Text("first".into()), Value::Null]
    );
    assert_eq!(
        list.all(&Parameters::Named(vec![("start".into(), Value::Integer(2))])).unwrap().len(),
        1
    );
    database.exec("ALTER TABLE items ADD COLUMN extra TEXT").unwrap();
    assert_eq!(
        lookup.get(&positional([Value::Integer(1)])).unwrap().unwrap()["value"],
        Value::Text("first".into())
    );
    assert_eq!(
        list.all(&Parameters::Named(vec![("start".into(), Value::Integer(1))])).unwrap().len(),
        2
    );
}

#[test]
fn all_and_iterate_return_every_row() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec("CREATE TABLE items (value INTEGER); INSERT INTO items VALUES (1), (2), (3)")
        .unwrap();
    let statement = database.prepare("SELECT value FROM items ORDER BY value");
    let all = statement.all(&Parameters::None).unwrap();
    let iterated = statement.iterate(&Parameters::None).unwrap();
    assert_eq!(all, iterated);
    assert_eq!(all.len(), 3);
    assert_eq!(all[2]["value"], Value::Integer(3));
}

#[test]
fn get_returns_the_first_row() {
    let database = Database::open(":memory:", false).unwrap();
    let row = database
        .prepare("SELECT 1 AS value UNION ALL SELECT CAST(x'FF' AS TEXT)")
        .get(&Parameters::None)
        .unwrap()
        .unwrap();
    assert_eq!(row["value"], Value::Integer(1));
    assert!(database
        .prepare("SELECT 1 AS value UNION ALL SELECT CAST(x'FF' AS TEXT)")
        .all(&Parameters::None)
        .is_err());
    assert_eq!(database.prepare("SELECT 1 WHERE 0").get(&Parameters::None).unwrap(), None);
}

#[test]
fn pragma_returns_rows_and_applies_assignments() {
    let database = Database::open(":memory:", false).unwrap();
    database.pragma("user_version = 17").unwrap();
    let rows = database.pragma("user_version").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["user_version"], Value::Integer(17));
}

#[test]
fn transaction_commits_and_rolls_back_callback_failures() {
    let database = Database::open(":memory:", false).unwrap();
    database.exec("CREATE TABLE items (value INTEGER UNIQUE)").unwrap();
    let insert = database.prepare("INSERT INTO items VALUES (?)");
    database
        .transaction(|| {
            insert.run(&positional([Value::Integer(1)]))?;
            Ok(())
        })
        .unwrap();

    let error = database
        .transaction(|| {
            insert.run(&positional([Value::Integer(2)]))?;
            insert.run(&positional([Value::Integer(1)]))?;
            Ok(())
        })
        .unwrap_err();
    assert!(error.extended_code().is_some());
    let rows =
        database.prepare("SELECT value FROM items ORDER BY value").all(&Parameters::None).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["value"], Value::Integer(1));
}

#[test]
fn failed_commit_rolls_back_instead_of_leaving_the_writer_in_a_transaction() {
    // A COMMIT that fails (here a deferred foreign key; in the field an I/O
    // error) must not leave the writer inside the transaction. Otherwise every
    // later transaction nests as a savepoint that never commits: other
    // connections stop seeing writes and the WAL is never checkpointed.
    let directory = tempdir().unwrap();
    let path = directory.path().join("failed-commit.db");
    let database = Database::open(&path, false).unwrap();
    database
        .exec(
            "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
             CREATE TABLE parents (id INTEGER PRIMARY KEY);
             CREATE TABLE children (parent INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED);
             CREATE TABLE items (value INTEGER);",
        )
        .unwrap();
    let error = database
        .transaction(|| {
            database.exec("INSERT INTO children VALUES (42)")?;
            Ok(())
        })
        .unwrap_err();
    assert!(error.to_string().contains("FOREIGN KEY"), "{error}");

    database
        .transaction(|| {
            database.exec("INSERT INTO items VALUES (1)")?;
            Ok(())
        })
        .unwrap();
    let other = Database::open(&path, true).unwrap();
    let rows = other
        .prepare("SELECT (SELECT COUNT(*) FROM items) AS items, (SELECT COUNT(*) FROM children) AS children")
        .all(&Parameters::None)
        .unwrap();
    assert_eq!(rows[0]["items"], Value::Integer(1), "the next transaction committed");
    assert_eq!(rows[0]["children"], Value::Integer(0), "the failed one rolled back");
    let checkpoint = database.pragma("wal_checkpoint(PASSIVE)").unwrap();
    assert_eq!(checkpoint[0]["busy"], Value::Integer(0));
    assert_eq!(checkpoint[0]["log"], checkpoint[0]["checkpointed"]);
}

#[test]
fn panicking_transaction_callback_rolls_back() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("panic.db");
    let database = Database::open(&path, false).unwrap();
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (value INTEGER)").unwrap();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _ = database.transaction(|| -> coc_native_core::sqlite::Result<()> {
            database.exec("INSERT INTO items VALUES (1)")?;
            panic!("callback failed");
        });
    }));
    assert!(outcome.is_err());
    database
        .transaction(|| {
            database.exec("INSERT INTO items VALUES (2)")?;
            Ok(())
        })
        .unwrap();
    let other = Database::open(&path, true).unwrap();
    let rows = other.prepare("SELECT value FROM items").all(&Parameters::None).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["value"], Value::Integer(2));
}

#[test]
fn file_database_supports_wal_pooled_reads_and_readonly_handles() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("database.sqlite");
    let database = Database::open(&path, false).unwrap();
    database.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (value TEXT); INSERT INTO items VALUES ('visible')").unwrap();
    let rows = database
        .read(|reader| {
            let mmap_size = reader.integer("PRAGMA mmap_size", &Parameters::None)?;
            assert_eq!(mmap_size, 64 * 1024 * 1024);
            reader.all("SELECT value FROM items", &Parameters::None)
        })
        .unwrap();
    assert_eq!(rows[0]["value"], Value::Text("visible".into()));
    database.close().unwrap();

    let readonly = Database::open(&path, true).unwrap();
    assert!(readonly
        .prepare("INSERT INTO items VALUES ('denied')")
        .run(&Parameters::None)
        .is_err());
    assert_eq!(
        readonly.prepare("SELECT value FROM items").all(&Parameters::None).unwrap().len(),
        1
    );
    readonly.close().unwrap();
    assert!(matches!(readonly.read(|_| Ok(())), Err(Error::Closed)));
    fs::remove_file(path).unwrap();
}

#[test]
fn a_reader_visits_rows_and_keeps_a_snapshot_to_one_moment() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("reader.sqlite"), false).unwrap();
    database
        .exec(
            "PRAGMA journal_mode = WAL; CREATE TABLE items (id TEXT, size); \
             INSERT INTO items VALUES ('a', 1), ('b', 2.5), ('c', NULL), ('d', x'01')",
        )
        .unwrap();
    let count = "SELECT COUNT(*) FROM items";
    database
        .read(|reader| {
            let mut seen = Vec::new();
            reader.each("SELECT id, size FROM items ORDER BY id", &Parameters::None, |row| {
                assert_eq!(row.columns(), ["id", "size"]);
                let id = row.text("id")?.to_owned();
                assert!(matches!(row.text("size"), Err(Error::InvalidColumn(_))));
                assert!(matches!(row.text("none"), Err(Error::InvalidColumn(_))));
                seen.push((id, format!("{:?}", row.value(1)?)));
                Ok(())
            })?;
            let expected = ["Integer(1)", "Real(2.5)", "Null", "Blob([1])"];
            assert_eq!(seen.iter().map(|(_, size)| size.as_str()).collect::<Vec<_>>(), expected);

            reader.snapshot(|| {
                assert_eq!(reader.integer(count, &Parameters::None)?, 4);
                database.exec("DELETE FROM items")?;
                assert_eq!(reader.integer(count, &Parameters::None)?, 4);
                Ok(())
            })?;
            assert_eq!(reader.integer(count, &Parameters::None)?, 0);
            // A read that fails ends its snapshot too.
            assert!(reader.snapshot(|| reader.all("SELECT nothing", &Parameters::None)).is_err());
            reader.snapshot(|| reader.integer(count, &Parameters::None)).map(drop)
        })
        .unwrap();
}

#[test]
fn a_database_tells_its_tables_columns_and_version() {
    let database = Database::open(":memory:", false).unwrap();
    assert_eq!(database.schema_version().unwrap(), 0);
    database.exec("CREATE TABLE items (id TEXT, size INTEGER)").unwrap();
    database.set_schema_version(7).unwrap();
    assert_eq!(database.schema_version().unwrap(), 7);
    assert!(database.has_table("items").unwrap());
    assert!(!database.has_table("others").unwrap());
    assert_eq!(database.columns("items").unwrap(), ["id", "size"]);
    assert!(database.columns("others").unwrap().is_empty());
}

#[test]
fn close_invalidates_database_and_retained_statements() {
    let database = Database::open(":memory:", false).unwrap();
    let statement = database.prepare("SELECT 1 AS value");
    database.close().unwrap();
    assert!(matches!(database.exec("SELECT 1"), Err(Error::Closed)));
    assert!(matches!(statement.get(&Parameters::None), Err(Error::Closed)));
    assert!(matches!(database.read(|_| Ok(())), Err(Error::Closed)));
    assert!(matches!(database.close(), Err(Error::Closed)));
}

#[test]
fn bundled_sqlite_has_fts5() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec("CREATE VIRTUAL TABLE documents USING fts5(content); INSERT INTO documents VALUES ('native sqlite search')")
        .unwrap();
    let row = database
        .prepare("SELECT content FROM documents WHERE documents MATCH ?")
        .get(&positional([Value::Text("sqlite".into())]))
        .unwrap()
        .unwrap();
    assert_eq!(row["content"], Value::Text("native sqlite search".into()));
}

#[test]
fn process_search_quotes_user_text_and_preserves_phrases() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec(
            "CREATE VIRTUAL TABLE documents USING fts5(content, tokenize='unicode61 remove_diacritics 2');
             INSERT INTO documents VALUES
               ('alpha beta node.js 100% C++ don''t /tmp/file AND OR NOT NEAR'),
               ('beta alpha'),
               ('我喜欢中文搜索');",
        )
        .unwrap();
    let count = |raw: &str| {
        let query = sanitize_fts_query(raw);
        if query.is_empty() {
            return 0;
        }
        let row = database
            .prepare("SELECT count(*) AS n FROM documents WHERE documents MATCH ?")
            .get(&positional([Value::Text(query)]))
            .unwrap_or_else(|error| panic!("query {raw:?}: {error}"))
            .unwrap();
        match row.get("n") {
            Some(Value::Integer(n)) => *n,
            other => panic!("unexpected count: {other:?}"),
        }
    };
    for ch in (b'!'..=b'~').map(char::from).filter(char::is_ascii_punctuation) {
        assert_eq!(
            count(&format!("alpha{ch}beta")),
            if ch == '"' { 2 } else { 1 },
            "{ch:?} between words"
        );
        assert_eq!(count(&ch.to_string()), 0, "{ch:?} alone");
    }
    for query in [
        "node.js",
        "100%",
        "C++",
        "don't",
        "/tmp/file",
        "AND",
        "OR",
        "NOT",
        "NEAR",
        "alpha + beta",
        "alpha\0beta",
    ] {
        assert_eq!(
            count(query),
            if query == "alpha + beta" || query == "alpha\0beta" { 2 } else { 1 },
            "{query:?}"
        );
    }
    assert_eq!(count("\"alpha beta\""), 1);
    assert_eq!(count("\"beta alpha\""), 1);
    assert_eq!(count("\"alpha missing\""), 0);
    assert_eq!(count("\"alpha beta"), 2);
    assert_eq!(count("😀"), 0);
    assert_eq!(count("中文"), 0);
    assert_eq!(count("我喜欢中文搜索"), 1);
}

#[test]
fn process_search_uses_pooled_reads_and_rejects_unsupported_versions() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("search.db"), false).unwrap();
    database.exec("
        PRAGMA journal_mode=WAL;
        PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
        CREATE TABLE processes (id TEXT PRIMARY KEY, archived INTEGER, workspace_id TEXT, status TEXT,
          type TEXT, last_event_at TEXT, title TEXT, prompt_preview TEXT, start_time TEXT);
        CREATE TABLE conversation_turns (id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER,
          role TEXT, content TEXT, interrupted INTEGER, timestamp TEXT, deleted_at TEXT);
        CREATE VIRTUAL TABLE conversation_search USING fts5(content);
        INSERT INTO processes VALUES ('first', 0, 'ws-a', 'completed', 'chat', '2026-01-02',
          NULL, 'preview', '2026-01-01');
        INSERT INTO conversation_turns VALUES (1, 'first', 0, 'user', 'search search search', 0, '2026-01-01', NULL);
        INSERT INTO conversation_turns VALUES (2, 'first', 1, 'assistant', 'search interrupted', 1, '2026-01-01', NULL);
        INSERT INTO conversation_turns VALUES (3, 'first', 2, 'user', 'search deleted', 0, '2026-01-01', '2026-01-02');
        INSERT INTO conversation_search(rowid, content) VALUES (1, 'search search search'), (2, 'search interrupted'),
          (3, 'search deleted');
    ").unwrap();
    assert_eq!(sanitize_fts_query(" \"search*\" (rust)-^:"), "\"search*\" \"(rust)-^:\"");
    assert_eq!(
        sanitize_fts_query("\u{FEFF} search\u{00A0}\u{2028}rust\u{FEFF} "),
        "\"search\" \"rust\""
    );
    assert_eq!(sanitize_fts_query("search\u{0085}rust"), "\"search\u{0085}rust\"*");
    let filter =
        SearchFilter { workspace_id: Some("ws-a".into()), limit: 50, ..SearchFilter::default() };
    let page = search_conversations(&database, "search*", &filter).unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.results.len(), 1);
    assert!(page.results[0].snippet.contains("<mark>search</mark>"));
    assert!(page.results[0].rank.is_finite());
    database.pragma("user_version = 42").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 44").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 45").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 46").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 47").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 48").unwrap();
    assert_eq!(search_conversations(&database, "search", &filter).unwrap().total, 1);
    database.pragma("user_version = 49").unwrap();
    assert!(matches!(
        search_conversations(&database, "search", &filter),
        Err(Error::UnsupportedVersion(49))
    ));
}

#[test]
fn process_search_prefixes_only_the_final_unquoted_word() {
    for (input, expected) in [
        ("diagnost", "\"diagnost\"*"),
        ("alpha diagnost", "\"alpha\" \"diagnost\"*"),
        ("\"alpha diagnost\"", "\"alpha diagnost\""),
        ("\"alpha diagnost", "\"alpha\" \"diagnost\""),
        ("diagnost ", "\"diagnost\""),
        ("di", "\"di\""),
        ("dia", "\"dia\""),
        ("COC_STORE_OWNER_SQL", "\"COC_STORE_OWNER_SQL\""),
        ("COC_STORE_OWNER_SQLI", "\"COC_STORE_OWNER_SQLI\"*"),
        ("node.jav", "\"node.jav\""),
        ("node.java", "\"node.java\"*"),
        ("some-wo", "\"some-wo\""),
        ("some-wor", "\"some-wor\""),
        ("some-word", "\"some-word\"*"),
    ] {
        assert_eq!(sanitize_fts_query(input), expected, "{input:?}");
    }

    let database = Database::open(":memory:", false).unwrap();
    database.exec("
        PRAGMA user_version=48;
        CREATE TABLE processes (id TEXT PRIMARY KEY, archived INTEGER, workspace_id TEXT, status TEXT,
          type TEXT, last_event_at TEXT, title TEXT, prompt_preview TEXT, start_time TEXT);
        CREATE TABLE conversation_turns (id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER,
          role TEXT, content TEXT, interrupted INTEGER, timestamp TEXT, deleted_at TEXT);
        CREATE VIRTUAL TABLE conversation_search USING fts5(content);
        INSERT INTO processes VALUES ('chat', 0, 'ws', 'completed', 'chat', '2026', NULL, NULL, '2026');
        INSERT INTO conversation_turns VALUES
          (1, 'chat', 0, 'user', 'alpha diagnostics diagnostic', 0, '2026', NULL),
          (2, 'chat', 1, 'user', 'alpha diagnost', 0, '2026', NULL),
          (3, 'chat', 2, 'user', 'COC_STORE_OWNER_SQLITE node.javascript some-word', 0, '2026', NULL);
        INSERT INTO conversation_search(rowid, content)
          SELECT id, content FROM conversation_turns;
    ").unwrap();
    let filter = SearchFilter { limit: 10, ..SearchFilter::default() };
    let find = |query| search_conversations(&database, query, &filter).unwrap();
    let page = find("alpha diagnost");
    assert_eq!(page.total, 2);
    assert_eq!(page.results.iter().map(|hit| hit.turn_index).collect::<Vec<_>>(), [1, 0]);
    assert!(page.results[1].snippet.contains("<mark>diagnostics</mark>"));
    for (offset, expected) in [(0, Some(1)), (1, Some(0)), (2, None)] {
        let filter = SearchFilter { limit: 1, offset, ..SearchFilter::default() };
        let page = search_conversations(&database, "alpha diagnost", &filter).unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(page.results.first().map(|hit| hit.turn_index), expected);
    }
    assert_eq!(find("alpha diagnost ").total, 1);
    assert_eq!(find("\"alpha diagnost\"").total, 1);
    assert_eq!(find("di").total, 0);
    assert_eq!(find("dia").total, 0);
    assert_eq!(find("COC_STORE_OWNER_SQL").total, 0);
    assert_eq!(find("COC_STORE_OWNER_SQLI").total, 1);
    assert_eq!(find("node.jav").total, 0);
    assert_eq!(find("node.java").total, 1);
    assert_eq!(find("some-wor").total, 0);
    assert_eq!(find("some-word").total, 1);
}

#[test]
fn json_process_rows_escape_column_names_once_for_every_row() {
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec(
            "PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
             CREATE TABLE processes (id TEXT, workspace_id TEXT, last_event_at TEXT);
             INSERT INTO processes VALUES
               ('one', 'ws-a', '2026-01-01'), ('empty', 'ws-a', '2026-01-02');
             CREATE TABLE conversation_turns (
               process_id TEXT, turn_index INTEGER, \"quoted\"\"name\" TEXT,
               bytes BLOB, nonfinite REAL
             );
             INSERT INTO conversation_turns VALUES
               ('one', 0, 'first', X'00FF', 1e999),
               ('one', 1, 'second', NULL, NULL),
               ('bad', 0, CAST(X'80' AS TEXT), NULL, NULL);",
        )
        .unwrap();
    let rows = get_conversation_turns_json(&database, "one").unwrap();
    assert_eq!(
        rows,
        r#"[{"bytes":{"$sqliteBlob":[0,255]},"nonfinite":{"$sqliteNumber":"Infinity"},"process_id":"one","quoted\"name":"first","turn_index":0},{"bytes":null,"nonfinite":null,"process_id":"one","quoted\"name":"second","turn_index":1}]"#
    );
    assert_eq!(
        get_all_processes_json(&database, &ProcessFilter::default()).unwrap(),
        format!(
            r#"[{{"process":{{"id":"empty","last_event_at":"2026-01-02","result":null,"structured_result":null,"workspace_id":"ws-a"}},"turns":[]}},{{"process":{{"id":"one","last_event_at":"2026-01-01","result":null,"structured_result":null,"workspace_id":"ws-a"}},"turns":{rows}}}]"#
        )
    );
    let parsed: serde_json::Value = serde_json::from_str(&rows).unwrap();
    let original = get_conversation_turns(&database, "one").unwrap();
    assert_eq!(parsed[0]["quoted\"name"], "first");
    assert_eq!(parsed[0]["bytes"], serde_json::json!({"$sqliteBlob": [0, 255]}));
    assert_eq!(parsed[0]["nonfinite"], serde_json::json!({"$sqliteNumber": "Infinity"}));
    assert_eq!(original[1]["quoted\"name"], Value::Text("second".into()));
    assert_eq!(parsed[1]["quoted\"name"], "second");
    assert!(matches!(
        get_conversation_turns(&database, "bad"),
        Err(Error::Sqlite(rusqlite::Error::Utf8Error(2, _)))
    ));
    assert!(matches!(
        get_conversation_turns_json(&database, "bad"),
        Err(Error::Sqlite(rusqlite::Error::Utf8Error(2, _)))
    ));
}

#[test]
fn process_reads_filter_and_group_turns_on_the_read_pool() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("reads.db"), false).unwrap();
    database
        .exec(
            "
        PRAGMA journal_mode=WAL; PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
        CREATE TABLE processes (
          id TEXT PRIMARY KEY, workspace_id TEXT, parent_process_id TEXT, status TEXT,
          type TEXT, start_time TEXT, last_event_at TEXT, end_time TEXT, prompt_preview TEXT,
          error TEXT, title TEXT, custom_title TEXT, last_message_preview TEXT,
          pinned_at TEXT, archived INTEGER, metadata TEXT
        );
        CREATE TABLE conversation_turns (
          id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER, role TEXT, content TEXT,
          deleted_at TEXT
        );
        CREATE TABLE task_groups (workspace_id TEXT, group_id TEXT, type TEXT);
        CREATE TABLE task_group_members (
          id INTEGER PRIMARY KEY, workspace_id TEXT, group_id TEXT, process_id TEXT, linked_at TEXT
        );
        INSERT INTO processes VALUES
          ('one', 'ws-a', NULL, 'completed', 'chat', '2026-01-01', '2026-01-02',
            NULL, 'first', NULL, NULL, NULL, NULL, NULL, 0,
            '{\"__pendingAskUser\":[{\"id\":1,\"detached\":true},{\"id\":2}],\"compaction\":{\"count\":2}}'),
          ('two', 'ws-b', 'one', 'running', 'chat', '2026-02-01', '2026-02-02',
            NULL, 'second', NULL, NULL, NULL, NULL, NULL, 0, NULL);
        INSERT INTO conversation_turns VALUES
          (1, 'one', 2, 'assistant', 'second', NULL), (2, 'one', 0, 'user', 'first', NULL),
          (3, 'one', 3, 'assistant', 'deleted', '2026-01-02');
        INSERT INTO task_groups VALUES
          ('ws-a', 'older', 'chat-folder'), ('ws-a', 'newer', 'chat-folder'),
          ('ws-a', 'other', 'ralph');
        INSERT INTO task_group_members VALUES
          (1, 'ws-a', 'older', 'one', '2026-01-01'),
          (2, 'ws-a', 'newer', 'one', '2026-01-01'),
          (3, 'ws-a', 'other', 'two', '2026-02-01'),
          (4, 'ws-a', 'missing', 'two', '2026-03-01');
    ",
        )
        .unwrap();
    assert!(get_conversation_turns(&database, "missing").unwrap().is_empty());
    let turns = get_conversation_turns(&database, "one").unwrap();
    assert_eq!(turns.len(), 3);
    assert_eq!(turns[0]["content"], Value::Text("first".into()));
    let turns_json: serde_json::Value =
        serde_json::from_str(&get_conversation_turns_json(&database, "one").unwrap()).unwrap();
    assert_eq!(turns_json[0]["content"], "first");
    assert_eq!(turns_json[1]["content"], "second");
    assert_eq!(get_conversation_turns_json(&database, "missing").unwrap(), "[]");

    let all = get_all_processes(&database, &ProcessFilter::default()).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].process["id"], Value::Text("two".into()));
    assert_eq!(all[1].turns.as_ref().unwrap(), &turns);
    let filter = ProcessFilter {
        workspace_id: Some("ws-a".into()),
        statuses: Some(vec!["completed".into()]),
        since: Some("2026-01-01".into()),
        until: Some("2026-01-02".into()),
        limit: Some(1),
        offset: Some(0),
        ..ProcessFilter::default()
    };
    assert_eq!(get_all_processes(&database, &filter).unwrap().len(), 1);
    assert!(get_all_processes(
        &database,
        &ProcessFilter { statuses: Some(vec![]), ..ProcessFilter::default() }
    )
    .unwrap()
    .is_empty());
    let summaries = get_process_summaries(
        &database,
        &ProcessFilter {
            workspace_id: Some("ws-a".into()),
            limit: Some(1),
            ..ProcessFilter::default()
        },
    )
    .unwrap();
    assert_eq!(summaries.total, 1);
    assert_eq!(summaries.rows[0]["pending_ask_user_count"], Value::Integer(1));
    assert_eq!(summaries.rows[0]["open_decision_count"], Value::Integer(0));
    assert_eq!(summaries.rows[0]["compaction_json"], Value::Text("{\"count\":2}".into()));
    assert_eq!(summaries.rows[0]["folder_id"], Value::Text("newer".into()));
    assert_eq!(summaries.rows[0]["last_reply_preview"], Value::Text("second".into()));
    assert_eq!(summaries.rows[0]["bot_control_json"], Value::Null);
    assert_eq!(summaries.rows[0]["live_status"], Value::Null);
    database
        .exec(
            r#"UPDATE processes SET metadata = json_set(metadata, '$.liveStatus', json('{"text":"Running tests","at":"2026-12-13T00:00:00Z"}'))
                WHERE id = 'one'"#,
        )
        .unwrap();
    database
        .exec(
            r#"UPDATE processes SET metadata = json_set(metadata, '$.botControl',
                json('{"state":"active","source":"teams","controllerKey":"teams-bridge","controllerLabel":"Teams bridge"}'))
                WHERE id = 'one'"#,
        )
        .unwrap();
    let read = |filter: ProcessFilter| get_process_summaries(&database, &filter).unwrap();
    let updated = read(ProcessFilter { workspace_id: Some("ws-a".into()), ..Default::default() });
    assert_eq!(updated.rows[0]["live_status"], Value::Text("Running tests".into()));
    assert_eq!(
        updated.rows[0]["bot_control_json"],
        Value::Text(r#"{"state":"active","source":"teams","controllerKey":"teams-bridge","controllerLabel":"Teams bridge"}"#.into())
    );
    let everything = read(ProcessFilter::default());
    assert_eq!(everything.total, 2);
    assert_eq!(everything.rows[0]["id"], Value::Text("two".into()));
    assert_eq!(everything.rows[1]["id"], Value::Text("one".into()));
    assert_eq!(everything.rows[0]["folder_id"], Value::Null);
    let offset = read(ProcessFilter { limit: Some(1), offset: Some(1), ..Default::default() });
    assert_eq!((offset.total, offset.rows.len()), (2, 1));
    assert_eq!(offset.rows[0]["id"], Value::Text("one".into()));
    let none = read(ProcessFilter { statuses: Some(vec![]), ..Default::default() });
    assert_eq!((none.total, none.rows.len()), (0, 0));
    let recent = list_recent_processes(
        &database,
        &RecentFilter {
            limit: 100,
            exclude_process_id: Some("two".into()),
            ..RecentFilter::default()
        },
    )
    .unwrap();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0]["id"], Value::Text("one".into()));
    let recent =
        list_recent_processes(&database, &RecentFilter { limit: 2, ..Default::default() }).unwrap();
    assert_eq!(recent[0]["id"], Value::Text("two".into()));
    assert_eq!(recent[1]["id"], Value::Text("one".into()));
    assert_eq!(recent[1]["compaction_json"], Value::Text(r#"{"count":2}"#.into()));
    assert!(list_recent_processes(
        &database,
        &RecentFilter {
            limit: 10,
            workspace_id: Some("ws-missing".into()),
            ..RecentFilter::default()
        }
    )
    .unwrap()
    .is_empty());
    database.pragma("user_version = 42").unwrap();
    assert!(get_conversation_turns(&database, "one").is_ok());
    assert!(get_conversation_turns_json(&database, "one").is_ok());
    assert!(get_all_processes(&database, &filter).is_ok());
    assert!(get_process_summaries(&database, &filter).is_ok());
    assert!(list_recent_processes(
        &database,
        &RecentFilter { limit: 10, ..RecentFilter::default() }
    )
    .is_ok());
    database.pragma("user_version = 49").unwrap();
    assert!(matches!(get_conversation_turns(&database, "one"), Err(Error::UnsupportedVersion(49))));
    assert!(matches!(
        get_conversation_turns_json(&database, "one"),
        Err(Error::UnsupportedVersion(49))
    ));
    assert!(matches!(get_all_processes(&database, &filter), Err(Error::UnsupportedVersion(49))));
    assert!(matches!(
        get_process_summaries(&database, &filter),
        Err(Error::UnsupportedVersion(49))
    ));
    assert!(matches!(
        list_recent_processes(&database, &RecentFilter { limit: 10, ..RecentFilter::default() }),
        Err(Error::UnsupportedVersion(49))
    ));
}

#[test]
fn get_all_processes_batches_turns_without_changing_process_or_turn_order() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("batched-reads.db"), false).unwrap();
    database
        .exec(
            "
        PRAGMA journal_mode=WAL; PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
        CREATE TABLE processes (
            id TEXT PRIMARY KEY, workspace_id TEXT, last_event_at TEXT
        );
        CREATE TABLE conversation_turns (
            id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER, content TEXT,
            UNIQUE(process_id, turn_index)
        );
        CREATE INDEX idx_turns_process_id ON conversation_turns(process_id);
    ",
        )
        .unwrap();
    let insert_process = database
        .prepare("INSERT INTO processes (id, workspace_id, last_event_at) VALUES (?, ?, ?)");
    let insert_turn = database.prepare(
        "INSERT INTO conversation_turns (process_id, turn_index, content) VALUES (?, ?, ?)",
    );
    database
        .transaction(|| {
            for index in 0..502 {
                let id = format!("p-{index:03}");
                insert_process.run(&positional([
                    Value::Text(id.clone()),
                    Value::Text("ws-a".into()),
                    Value::Text(format!("{index:03}")),
                ]))?;
                if index != 501 {
                    for turn_index in [2, 0] {
                        insert_turn.run(&positional([
                            Value::Text(id.clone()),
                            Value::Integer(turn_index),
                            Value::Text(format!("{id}-{turn_index}")),
                        ]))?;
                    }
                }
            }
            insert_process.run(&positional([
                Value::Text("other-workspace".into()),
                Value::Text("ws-b".into()),
                Value::Text("999".into()),
            ]))?;
            insert_turn.run(&positional([
                Value::Text("other-workspace".into()),
                Value::Integer(0),
                Value::Text("not in ws-a".into()),
            ]))?;
            Ok(())
        })
        .unwrap();

    let filter = ProcessFilter { workspace_id: Some("ws-a".into()), ..ProcessFilter::default() };
    let processes = get_all_processes(&database, &filter).unwrap();
    assert_eq!(processes.len(), 502);
    assert_eq!(processes[0].process["id"], Value::Text("p-501".into()));
    assert_eq!(processes[0].turns.as_ref().unwrap(), &[]);
    for index in [1, 499, 500, 501] {
        let id = format!("p-{:03}", 501 - index);
        assert_eq!(processes[index].process["id"], Value::Text(id.clone()));
        assert_eq!(
            processes[index].turns.as_ref().unwrap(),
            &get_conversation_turns(&database, &id).unwrap()
        );
        assert_eq!(processes[index].turns.as_ref().unwrap()[0]["turn_index"], Value::Integer(0));
    }
    let json: serde_json::Value =
        serde_json::from_str(&get_all_processes_json(&database, &filter).unwrap()).unwrap();
    assert_eq!(json.as_array().unwrap().len(), 502);
    assert_eq!(json[0]["process"]["id"], "p-501");
    assert_eq!(json[0]["turns"], serde_json::json!([]));
    for index in [1, 499, 500, 501] {
        assert_eq!(json[index]["process"]["id"], format!("p-{:03}", 501 - index));
        assert_eq!(json[index]["turns"][0]["turn_index"], 0);
        assert_eq!(json[index]["turns"][1]["turn_index"], 2);
    }
    let page = get_all_processes(
        &database,
        &ProcessFilter { limit: Some(2), offset: Some(500), ..filter.clone() },
    )
    .unwrap();
    assert_eq!(page.len(), 2);
    assert_eq!(page[0].process["id"], Value::Text("p-001".into()));
    assert_eq!(page[1].process["id"], Value::Text("p-000".into()));
    assert_eq!(page[0].turns.as_ref().unwrap().len(), 2);
    insert_process
        .run(&positional([
            Value::Blob(vec![0xff]),
            Value::Text("ws-a".into()),
            Value::Text("999".into()),
        ]))
        .unwrap();
    assert!(matches!(
        get_all_processes_json(&database, &filter),
        Err(Error::InvalidColumn(column)) if column == "id"
    ));
    assert!(get_all_processes(
        &database,
        &ProcessFilter { workspace_id: Some("missing".into()), ..filter }
    )
    .unwrap()
    .is_empty());
}

#[test]
fn streaming_turn_write_is_atomic_and_uses_the_writer_transaction() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("writes.db"), false).unwrap();
    database
        .exec(
            "
        PRAGMA journal_mode=WAL; PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
        CREATE TABLE processes (id TEXT PRIMARY KEY);
        INSERT INTO processes VALUES ('one');
        CREATE TABLE conversation_turns (
            id INTEGER PRIMARY KEY, process_id TEXT REFERENCES processes(id), turn_index INTEGER,
            role TEXT, content TEXT, timestamp TEXT, streaming INTEGER,
            interrupted INTEGER, interruption_reason TEXT, tool_calls TEXT, timeline TEXT,
            images TEXT, historical INTEGER, suggestions TEXT, token_usage TEXT,
            paste_externalized INTEGER, model TEXT, mode TEXT, sdk_event_id TEXT,
            display_only INTEGER, compaction_summary TEXT, repo_group_context TEXT,
            chat_mode_context TEXT, provider TEXT, segment_id TEXT, relay_request_id TEXT,
            UNIQUE(process_id, turn_index)
        );
        PRAGMA foreign_keys=ON;
    ",
        )
        .unwrap();
    let mut input = StreamingTurnInput {
        process_id: "one".into(),
        content: "partial".into(),
        timeline: "[]".into(),
        streaming: true,
        timestamp: "2026-01-01T00:00:00.000Z".into(),
    };
    upsert_streaming_turn(&database, &input).unwrap();
    input.content = "complete".into();
    input.streaming = false;
    upsert_streaming_turn(&database, &input).unwrap();
    let turns = get_conversation_turns(&database, "one").unwrap();
    assert_eq!(turns.len(), 1);
    assert_eq!(turns[0]["content"], Value::Text("complete".into()));
    assert_eq!(turns[0]["streaming"], Value::Integer(0));
    assert_eq!(turns[0]["timestamp"], Value::Text(input.timestamp.clone()));
    input.content = "next".into();
    upsert_streaming_turn(&database, &input).unwrap();
    assert_eq!(get_conversation_turns(&database, "one").unwrap().len(), 2);

    let err = database.transaction(|| {
        input.streaming = true;
        upsert_streaming_turn(&database, &input)?;
        Err::<(), _>(Error::Closed)
    });
    assert!(matches!(err, Err(Error::Closed)));
    assert_eq!(get_conversation_turns(&database, "one").unwrap().len(), 2);

    database.pragma("user_version = 42").unwrap();
    assert!(upsert_streaming_turn(&database, &input).is_ok());
    database.pragma("user_version = 49").unwrap();
    assert!(matches!(upsert_streaming_turn(&database, &input), Err(Error::UnsupportedVersion(49))));
    database.pragma("user_version = 38").unwrap();
    input.process_id = "missing".into();
    assert!(upsert_streaming_turn(&database, &input).is_err());
    assert!(get_conversation_turns(&database, "missing").unwrap().is_empty());
}

#[test]
fn summary_page_computes_per_row_columns_only_for_the_page() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("summary-page.db"), false).unwrap();
    database
        .exec(
            "
        PRAGMA journal_mode=WAL; PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
        CREATE TABLE processes (
          id TEXT PRIMARY KEY, workspace_id TEXT, parent_process_id TEXT, status TEXT,
          type TEXT, start_time TEXT, last_event_at TEXT, end_time TEXT, prompt_preview TEXT,
          error TEXT, title TEXT, custom_title TEXT, last_message_preview TEXT,
          pinned_at TEXT, archived INTEGER, metadata TEXT
        );
        CREATE TABLE conversation_turns (
          id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER, role TEXT, content TEXT,
          deleted_at TEXT
        );
        CREATE TABLE task_groups (workspace_id TEXT, group_id TEXT, type TEXT);
        CREATE TABLE task_group_members (
          id INTEGER PRIMARY KEY, workspace_id TEXT, group_id TEXT, process_id TEXT, linked_at TEXT
        );
    ",
        )
        .unwrap();
    let insert_process = database.prepare(
        "INSERT INTO processes (id, workspace_id, status, type, last_event_at, archived, metadata) \
         VALUES (?, ?, 'completed', 'chat', ?, 0, ?)",
    );
    let insert_turn = database.prepare(
        "INSERT INTO conversation_turns (process_id, turn_index, role, content) VALUES (?, ?, ?, ?)",
    );
    database
        .transaction(|| {
            for index in 0..30 {
                let id = format!("p-{index:02}");
                // The oldest process carries metadata that json_extract rejects.
                // Only a query that evaluates per-row columns outside the page
                // reads it, so the page must still load.
                let metadata = if index == 0 { "{not json" } else { "{}" };
                insert_process.run(&positional([
                    Value::Text(id.clone()),
                    Value::Text("ws-a".into()),
                    Value::Text(format!("2026-01-{:02}", index + 1)),
                    Value::Text(metadata.into()),
                ]))?;
                for (turn_index, role) in [(0, "user"), (1, "assistant"), (2, "assistant")] {
                    let content = if turn_index == 2 && index % 2 == 0 {
                        "   ".to_owned()
                    } else {
                        format!("{id}-{turn_index}")
                    };
                    insert_turn.run(&positional([
                        Value::Text(id.clone()),
                        Value::Integer(turn_index),
                        Value::Text(role.into()),
                        Value::Text(content),
                    ]))?;
                }
            }
            Ok(())
        })
        .unwrap();
    let page = |limit: Option<i64>, offset: Option<i64>| {
        get_process_summaries(
            &database,
            &ProcessFilter {
                workspace_id: Some("ws-a".into()),
                limit,
                offset,
                ..ProcessFilter::default()
            },
        )
    };
    let first = page(Some(3), None).unwrap();
    assert_eq!(first.total, 30);
    let ids = first.rows.iter().map(|row| row["id"].clone()).collect::<Vec<_>>();
    assert_eq!(ids, ["p-29", "p-28", "p-27"].map(|id| Value::Text(id.into())).to_vec());
    // Blank latest replies fall back to the newest non-blank assistant turn.
    assert_eq!(first.rows[0]["last_reply_preview"], Value::Text("p-29-2".into()));
    assert_eq!(first.rows[1]["last_reply_preview"], Value::Text("p-28-1".into()));

    let second = page(Some(2), Some(3)).unwrap();
    assert_eq!(second.total, 30);
    assert_eq!(second.rows[0]["id"], Value::Text("p-26".into()));
    assert_eq!(second.rows[1]["id"], Value::Text("p-25".into()));

    database.exec("UPDATE processes SET metadata = '{}' WHERE id = 'p-00'").unwrap();
    let tail = page(None, Some(28)).unwrap();
    assert_eq!(tail.rows.len(), 2, "an offset without a limit returns the rest");
}

#[test]
fn process_pages_read_in_activity_order_with_limit_and_offset() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("process-page.db"), false).unwrap();
    database
        .exec(
            "PRAGMA journal_mode=WAL; PRAGMA user_version=38;
             CREATE TABLE process_results (process_id TEXT PRIMARY KEY, result TEXT, structured_result TEXT);
             CREATE TABLE processes (id TEXT PRIMARY KEY, workspace_id TEXT, last_event_at TEXT, result TEXT);
             CREATE TABLE conversation_turns (id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER, content TEXT);",
        )
        .unwrap();
    let insert = database.prepare("INSERT INTO processes VALUES (?, ?, ?, ?)");
    for index in 0..10 {
        insert
            .run(&positional([
                Value::Text(format!("p-{index}")),
                Value::Text(if index % 2 == 0 { "ws-a" } else { "ws-b" }.into()),
                Value::Text(format!("2026-01-{:02}", 10 - index)),
                Value::Text("x".repeat(64 * 1024)),
            ]))
            .unwrap();
    }
    let ids = |filter: ProcessFilter| {
        get_all_processes(&database, &filter)
            .unwrap()
            .into_iter()
            .map(|process| process.process["id"].clone())
            .collect::<Vec<_>>()
    };
    let text =
        |values: &[&str]| values.iter().map(|id| Value::Text((*id).into())).collect::<Vec<_>>();
    assert_eq!(
        ids(ProcessFilter { limit: Some(3), ..ProcessFilter::default() }),
        text(&["p-0", "p-1", "p-2"])
    );
    assert_eq!(
        ids(ProcessFilter { limit: Some(2), offset: Some(3), ..ProcessFilter::default() }),
        text(&["p-3", "p-4"])
    );
    assert_eq!(
        ids(ProcessFilter { offset: Some(8), ..ProcessFilter::default() }),
        text(&["p-8", "p-9"])
    );
    assert_eq!(
        ids(ProcessFilter {
            workspace_id: Some("ws-b".into()),
            limit: Some(2),
            ..ProcessFilter::default()
        }),
        text(&["p-1", "p-3"])
    );
    assert_eq!(ids(ProcessFilter::default()).len(), 10);
    let json: serde_json::Value = serde_json::from_str(
        &get_all_processes_json(
            &database,
            &ProcessFilter { limit: Some(1), ..ProcessFilter::default() },
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(json[0]["process"]["id"], "p-0");
    assert_eq!(json[0]["turns"], serde_json::json!([]));
}

#[test]
fn synchronous_reads_use_the_read_pool_while_another_thread_holds_the_writer() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let directory = tempdir().unwrap();
    let path = directory.path().join("busy-writer.db");
    let database = Database::open(&path, false).unwrap();
    database
        .exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO items (name) VALUES ('committed')",
        )
        .unwrap();

    // Another thread opens a write transaction and keeps the writer.
    let (started, wait_started) = mpsc::channel();
    let (release, wait_release) = mpsc::channel::<()>();
    let writer = database.clone();
    let holder = std::thread::spawn(move || {
        writer
            .transaction(|| {
                writer
                    .prepare("INSERT INTO items (name) VALUES ('uncommitted')")
                    .run(&Parameters::None)?;
                started.send(()).unwrap();
                wait_release.recv().unwrap();
                Ok(())
            })
            .unwrap();
    });
    wait_started.recv().unwrap();

    // Reads return at once and see only committed rows.
    let begin = Instant::now();
    let rows =
        database.prepare("SELECT name FROM items ORDER BY id").all(&Parameters::None).unwrap();
    let first =
        database.prepare("  select count(*) AS n FROM items").get(&Parameters::None).unwrap();
    assert!(begin.elapsed() < Duration::from_secs(2), "read waited for the writer");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["name"], Value::Text("committed".into()));
    assert_eq!(first.unwrap()["n"], Value::Integer(1));

    release.send(()).unwrap();
    holder.join().unwrap();
    let rows = database.prepare("SELECT name FROM items").all(&Parameters::None).unwrap();
    assert_eq!(rows.len(), 2);
}

#[test]
fn reads_inside_this_threads_transaction_see_its_own_writes() {
    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("own-tx.db"), false).unwrap();
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY)").unwrap();
    database
        .transaction(|| {
            database.prepare("INSERT INTO items DEFAULT VALUES").run(&Parameters::None)?;
            let count =
                database.prepare("SELECT count(*) AS n FROM items").get(&Parameters::None)?;
            assert_eq!(count.unwrap()["n"], Value::Integer(1));
            Ok(())
        })
        .unwrap();
}

#[test]
fn writes_through_get_still_wait_for_the_writer() {
    use std::sync::mpsc;
    use std::time::Duration;

    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("returning.db"), false).unwrap();
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY)").unwrap();
    let (started, wait_started) = mpsc::channel();
    let writer = database.clone();
    let holder = std::thread::spawn(move || {
        writer
            .transaction(|| {
                started.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(200));
                Ok(())
            })
            .unwrap();
    });
    wait_started.recv().unwrap();
    let row = database
        .prepare("INSERT INTO items DEFAULT VALUES RETURNING id")
        .get(&Parameters::None)
        .unwrap();
    assert_eq!(row.unwrap()["id"], Value::Integer(1));
    holder.join().unwrap();
}

#[test]
fn process_database_checkpoints_the_wal_in_the_background() {
    use coc_native_core::store::schema;
    use std::time::{Duration, Instant};

    let directory = tempdir().unwrap();
    let path = directory.path().join("checkpoint.db");
    let database = Database::open(&path, false).unwrap();
    schema::initialize(&database).unwrap();
    // Initializing twice starts one thread.
    schema::initialize(&database).unwrap();
    let auto = database.pragma("wal_autocheckpoint").unwrap();
    assert_eq!(auto[0]["wal_autocheckpoint"], Value::Integer(0));

    database
        .exec("CREATE TABLE filler (body TEXT); INSERT INTO filler SELECT hex(randomblob(2000)) FROM (WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 500) SELECT x FROM n)")
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        // Only the background thread copies pages into the main file now.
        let main_size = fs::metadata(&path).unwrap().len();
        if main_size > 500 * 2000 {
            break;
        }
        assert!(Instant::now() < deadline, "the WAL was never checkpointed");
        std::thread::sleep(Duration::from_millis(200));
    }
    database.close().unwrap();
}

#[test]
fn read_transactions_do_not_wait_for_another_threads_writer() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let directory = tempdir().unwrap();
    let database = Database::open(directory.path().join("read-tx.db"), false).unwrap();
    database
        .exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);
             INSERT INTO items (name) VALUES ('committed')",
        )
        .unwrap();

    // With the writer free, the reads run in one transaction on it.
    let count = |database: &Database| {
        database.prepare("SELECT count(*) AS n FROM items").get(&Parameters::None).unwrap().unwrap()
            ["n"]
            .clone()
    };
    assert_eq!(database.read_transaction(|| Ok(count(&database))).unwrap(), Value::Integer(1));

    let (started, wait_started) = mpsc::channel();
    let (release, wait_release) = mpsc::channel::<()>();
    let writer = database.clone();
    let holder = std::thread::spawn(move || {
        writer
            .transaction(|| {
                writer
                    .prepare("INSERT INTO items (name) VALUES ('uncommitted')")
                    .run(&Parameters::None)?;
                started.send(()).unwrap();
                wait_release.recv().unwrap();
                Ok(())
            })
            .unwrap();
    });
    wait_started.recv().unwrap();

    let begin = Instant::now();
    let seen = database.read_transaction(|| Ok(count(&database))).unwrap();
    assert!(begin.elapsed() < Duration::from_secs(2), "read transaction waited for the writer");
    assert_eq!(seen, Value::Integer(1));

    release.send(()).unwrap();
    holder.join().unwrap();
    // This thread's own transaction still sees its own writes.
    database
        .transaction(|| {
            database.prepare("INSERT INTO items (name) VALUES ('mine')").run(&Parameters::None)?;
            assert_eq!(
                database.read_transaction(|| Ok(count(&database))).unwrap(),
                Value::Integer(3)
            );
            Ok(())
        })
        .unwrap();
}

/// Windows can't delete a file that is still open, so a closed database must
/// have let go of its file before `close` returns, even when a read was
/// running on another thread when it was called.
#[cfg(target_os = "linux")]
#[test]
fn close_returns_once_a_running_read_closed_its_file() {
    let open_on = |path: &std::path::Path| {
        fs::read_dir("/proc/self/fd")
            .unwrap()
            .filter_map(|fd| fs::read_link(fd.ok()?.path()).ok())
            .filter(|target| target.starts_with(path))
            .count()
    };
    for _ in 0..200 {
        let directory = tempdir().unwrap();
        let path = directory.path().join("database.sqlite");
        let database = Database::open(&path, false).unwrap();
        database.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (value TEXT)").unwrap();
        let (inside, reading) = std::sync::mpsc::channel();
        let reader = {
            let database = database.clone();
            std::thread::spawn(move || {
                database.read(|reader| {
                    inside.send(()).unwrap();
                    std::thread::sleep(std::time::Duration::from_millis(5));
                    reader.all("SELECT value FROM items", &Parameters::None)
                })
            })
        };
        reading.recv().unwrap();
        database.close().unwrap();
        assert_eq!(
            open_on(directory.path()),
            0,
            "a file of the database is still open after close"
        );
        reader.join().unwrap().unwrap();
    }
}
