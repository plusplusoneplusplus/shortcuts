//! What a Postgres chat database does that the tests shared with SQLite
//! don't show. They run with `COC_TEST_POSTGRES` set, as CI does on Linux.

#[path = "support/chat_database.rs"]
mod chat_database;

use coc_native_core::sqlite::process_search::{search_conversations, SearchFilter};
use coc_native_core::sqlite::{Database, Error, Parameters, Result, Value};
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process::{get_process_history, set_process_pinned};
use coc_native_core::store::{project_chats::ProjectChats, schema};

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

fn given(values: Vec<Value>) -> Parameters {
    Parameters::Positional(values)
}

/// A new chat database with its address, or `None` without a server to ask.
fn open() -> Option<(Database, String)> {
    if !chat_database::is_postgres() {
        return None;
    }
    let (database, address) = chat_database::open_with_address();
    schema::initialize(&database).unwrap();
    Some((database, address))
}

fn add_chat(database: &Database, id: &str) -> Result<()> {
    database
        .prepare("INSERT INTO processes (id, workspace_id, type, status, start_time) VALUES (?, 'ws', 'chat', 'completed', '2026')")
        .run(&given(vec![text(id)]))
        .map(drop)
}

fn count(database: &Database) -> i64 {
    database
        .read(|reader| reader.integer("SELECT COUNT(*) FROM processes", &Parameters::None))
        .unwrap()
}

fn one(database: &Database, sql: &str, values: Vec<Value>) -> Value {
    let row = database.prepare(sql).get(&given(values)).unwrap().unwrap();
    row.into_values().next().unwrap()
}

#[test]
fn a_transaction_is_all_or_nothing() {
    let Some((database, _)) = open() else { return };
    // A failure the caller passes over still undoes the whole transaction.
    let ignored = database.transaction(|| {
        add_chat(&database, "a")?;
        assert!(add_chat(&database, "a").is_err());
        Ok(())
    });
    assert!(ignored.is_err());
    assert_eq!(count(&database), 0);

    // One inside a transaction of its own undoes only that one.
    database
        .transaction(|| {
            add_chat(&database, "a")?;
            let inner = database.transaction(|| {
                add_chat(&database, "b")?;
                add_chat(&database, "a")
            });
            assert!(inner.is_err());
            assert_eq!(count(&database), 0, "others don't see it yet");
            add_chat(&database, "c")
        })
        .unwrap();
    assert_eq!(count(&database), 2);

    let writer = database.clone();
    let panicked = std::thread::spawn(move || {
        writer.transaction(|| -> Result<()> {
            add_chat(&writer, "d")?;
            panic!("in the middle");
        })
    });
    assert!(panicked.join().is_err());
    add_chat(&database, "e").unwrap();
    assert_eq!(count(&database), 3);
}

#[test]
fn a_read_does_not_wait_for_a_long_write() {
    let Some((database, _)) = open() else { return };
    database
        .transaction(|| {
            add_chat(&database, "a")?;
            let other = database.clone();
            let seen = std::thread::spawn(move || {
                one(&other, "SELECT COUNT(*) AS n FROM processes", vec![])
            });
            assert_eq!(seen.join().unwrap(), Value::Integer(0));
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_lost_connection_is_an_error_and_the_next_use_connects_again() {
    let Some((database, _)) = open() else { return };
    let end = "SELECT pg_terminate_backend(pg_backend_pid())";
    let cut = database.transaction(|| {
        add_chat(&database, "a")?;
        let _ = database.exec(end);
        add_chat(&database, "b")
    });
    assert!(matches!(cut, Err(Error::Unreachable(_) | Error::Postgres { .. })), "{cut:?}");
    add_chat(&database, "c").unwrap();
    assert_eq!(count(&database), 1);
}

#[test]
fn one_server_uses_a_database_at_a_time() {
    let Some((database, address)) = open() else { return };
    let second = Database::connect(&address).err().expect("a second server is refused");
    assert!(second.to_string().contains("another CoC server"), "{second}");
    add_chat(&database, "a").unwrap();
    database.close().unwrap();
    assert!(matches!(add_chat(&database, "b"), Err(Error::Closed)));
    // The server lets go of the lock a moment after the connection ends.
    let again = (0..100)
        .find_map(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            Database::connect(&address).ok()
        })
        .expect("the database is free again");
    schema::initialize(&again).unwrap();
    assert_eq!(count(&again), 1);
}

#[test]
fn refuses_what_it_can_not_use() {
    let Some((database, address)) = open() else { return };
    database.set_schema_version(schema::SCHEMA_VERSION + 1).unwrap();
    assert!(matches!(schema::initialize(&database), Err(Error::UnsupportedVersion(_))));
    assert!(database.pragma("quick_check").is_err());

    let secret = Database::connect("postgres://coc:secret@[bad").err().unwrap();
    assert!(!secret.to_string().contains("secret"), "{secret}");
    // Without `sslmode=disable` it never goes on unencrypted.
    let plain = address.replace("sslmode=disable&", "");
    let refused = Database::connect(&plain).err().expect("the test server has no TLS for this");
    assert!(matches!(refused, Error::Unreachable(_)), "{refused:?}");
}

#[tokio::test]
async fn works_on_a_tokio_thread() {
    let Some((database, _)) = open() else { return };
    add_chat(&database, "a").unwrap();
    assert_eq!(count(&database), 1);
}

#[test]
fn texts_postgres_can_not_hold_are_kept_readable() {
    let Some((database, _)) = open() else { return };
    add_chat(&database, "a").unwrap();
    let set = |metadata: &str| {
        database
            .prepare("UPDATE processes SET title = ?, metadata = ? WHERE id = 'a'")
            .run(&given(vec![text("nul \0 here"), text(metadata)]))
            .unwrap();
        one(&database, "SELECT json_extract(metadata, '$.a.b') AS b FROM processes", vec![])
    };
    let half = set(r#"{"a":{"b":"x\ud83dy\u0000\u0000z\\u0000 \ud83d\ude00 \ude00"}}"#);
    assert_eq!(half, text("x\u{fffd}y\u{fffd}\u{fffd}z\\u0000 😀 \u{fffd}"));
    assert_eq!(one(&database, "SELECT title FROM processes", vec![]), text("nul \u{fffd} here"));
}

#[test]
fn the_json_functions_answer_as_sqlite_does() {
    let Some((postgres, _)) = open() else { return };
    let sqlite = Database::open(":memory:", false).unwrap();
    let document = r#"{"z":1,"a":{"b":[1,2.5,null,"x",{"c":true}],"d":""},"n":null,"f":false}"#;
    for expression in [
        "json_type(?1, '$.z')",
        "json_type(?1, '$.f')",
        "json_type(?1, '$.n')",
        "json_type(?1, '$.missing')",
        "json_type(?1)",
        "json_array_length(?1, '$.a.b')",
        "json_array_length(?1, '$.a')",
        "json_array_length(?1, '$.missing')",
        "json_valid(?1)",
        "json_valid('{')",
        "json_extract(?1, '$.a.d')",
        "json_extract(?1, '$.n')",
        "json_extract(?1, '$.a.b')",
        "?1 -> '$.a'",
        "json_set(?1, '$.a.d', 'q\"')",
        "json_set(?1, '$.new.er', 'v', '$.z', 'w')",
        "json_set('{}', '$.a', json('{\"b\": [1]}'))",
        "json_remove(?1, '$.a')",
        "json_remove(?1, '$.missing')",
        "instr(?1, 'z')",
        "(SELECT COUNT(*) FROM json_each(?1, '$.a.b'))",
        "(SELECT COUNT(*) FROM json_each(?1, '$.n'))",
        "(SELECT COUNT(*) FROM json_each(?1, '$.missing'))",
    ] {
        let sql = format!("SELECT {expression} AS answer");
        let asked = if sql.contains("?1") { vec![text(document)] } else { vec![] };
        let answer = |database: &Database| match one(database, &sql, asked.clone()) {
            // Postgres may write a space after a comma or colon.
            Value::Text(json) if json.starts_with(['{', '[']) => {
                Value::Text(serde_json::from_str::<serde_json::Value>(&json).unwrap().to_string())
            }
            other => other,
        };
        assert_eq!(answer(&postgres), answer(&sqlite), "{expression}");
    }
    let order = "SELECT json_set(?, '$.a.d', 'q') AS answer";
    let Value::Text(kept) = one(&postgres, order, vec![text(document)]) else { panic!() };
    assert!(kept.starts_with(r#"{"z":1,"a":{"b":[1,2.5"#), "keys keep their order: {kept}");
}

#[test]
fn a_project_finds_its_chats_and_takes_in_a_repos() {
    let Some((database, _)) = open() else { return };
    for (id, words) in [("a", "alpha beta"), ("b", "beta alpha"), ("c", "gamma")] {
        add_chat(&database, id).unwrap();
        for turn in 0..2 {
            database
                .prepare(
                    "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                     VALUES (?, ?, 'user', ?, '2026')",
                )
                .run(&given(vec![text(id), Value::Integer(turn), text(&format!("{words} {turn}"))]))
                .unwrap();
        }
    }
    let chats = ProjectChats::new(database.clone());
    let mut found = chats.search("ws", "alpha").unwrap();
    found.sort();
    let latest = |id: &str, words: &str| (id.to_owned(), words.to_owned());
    assert_eq!(found, [latest("a", "alpha beta 1"), latest("b", "beta alpha 1")]);
    assert_eq!(chats.search("ws", "\"alpha beta\"").unwrap().len(), 1);

    let owners = [("ws".to_owned(), "group-a".to_owned())];
    let registered = ["ws", "group-a"].map(String::from).into();
    assert_eq!(chats.reconcile(&owners, &registered, "pads").unwrap().len(), 3);
    assert_eq!(chats.search("group-a", "gamma").unwrap().len(), 1);
    assert_eq!(chats.reconcile(&[], &registered, "pads").unwrap().len(), 3);
    assert_eq!(
        one(&database, "SELECT metadata FROM processes WHERE id = 'a'", vec![]),
        text("{\"workspaceId\":\"ws\"}")
    );
}

#[test]
fn search_ignores_accents_and_case_and_takes_a_huge_message() {
    let Some((database, _)) = open() else { return };
    add_chat(&database, "a").unwrap();
    let add = |index: i64, content: &str| {
        database
            .prepare(
                "INSERT INTO conversation_turns (process_id, turn_index, role, content, timestamp)
                 VALUES ('a', ?, 'user', ?, '2026')",
            )
            .run(&given(vec![Value::Integer(index), text(content)]))
            .unwrap();
    };
    add(0, "Le CAFÉ de src/main.rs, bien sûr");
    add(2, "alpha diagnostics");
    add(3, "alpha diagnost");
    add(4, "COC_STORE_OWNER_SQLITE node.javascript some-word");
    let huge: String = (0..400_000).map(|n| format!("word{n} ")).collect();
    add(1, &huge);
    let filter = SearchFilter { limit: 5, ..SearchFilter::default() };
    let found = |query: &str| {
        let page = search_conversations(&database, query, &filter).unwrap();
        page.results.into_iter().map(|hit| (hit.turn_index, hit.snippet)).collect::<Vec<_>>()
    };
    assert_eq!(found("cafe"), [(0, "Le <mark>CAFÉ</mark> de src/main.rs, bien sûr".to_owned())]);
    assert_eq!(found("main.rs SÛR").len(), 1);
    assert_eq!(found("\"rs main\"").len(), 0);
    assert_eq!(found("word7").len(), 1);
    let prefix = found("alpha diagnost");
    assert_eq!(prefix.iter().map(|(index, _)| *index).collect::<Vec<_>>(), [3, 2]);
    assert!(prefix[1].1.contains("<mark>diagnostics</mark>"));
    assert_eq!(found("alpha diagnost ").len(), 1);
    assert_eq!(found("\"alpha diagnost\"").len(), 1);
    assert!(found("di").is_empty());
    assert!(found("COC_STORE_OWNER_SQL").is_empty());
    assert_eq!(found("COC_STORE_OWNER_SQLI").len(), 1);
    assert!(found("node.jav").is_empty());
    assert_eq!(found("node.java").len(), 1);
    assert!(found("some-wor").is_empty());
    assert_eq!(found("some-word").len(), 1);
}

#[test]
fn a_change_takes_few_trips_to_the_server() {
    let Some((database, _)) = open() else { return };
    let trips = |work: &dyn Fn()| {
        work(); // Prepares the statements.
        let before = database.round_trips();
        work();
        database.round_trips() - before
    };
    add_chat(&database, "a").unwrap();
    // The change and the commit; the begin goes along with the change.
    let pin = || {
        database.transaction(|| set_process_pinned(&database, "a", Some("2026"))).unwrap();
    };
    assert_eq!(trips(&pin), 2);
    // The chat and its turns, at one moment.
    let read = || {
        let page = get_process_history(&database, "a", None, 50, None, true).unwrap();
        assert_eq!(page.unwrap().total_turns, 0);
    };
    assert_eq!(trips(&read), 2);
    // The tables a store asks for are there.
    let open = || drop(Documents::new(database.clone(), "x").unwrap());
    assert_eq!(trips(&open), 0);
}

#[test]
fn a_read_at_one_moment_refuses_writes() {
    let Some((database, _)) = open() else { return };
    add_chat(&database, "a").unwrap();
    // A read-only moment refuses a write, and the next change works again.
    let refused = database.read_transaction(|| add_chat(&database, "b"));
    assert!(matches!(refused, Err(Error::Postgres { .. })), "{refused:?}");
    database.transaction(|| add_chat(&database, "c")).unwrap();
    assert_eq!(count(&database), 2);
}
