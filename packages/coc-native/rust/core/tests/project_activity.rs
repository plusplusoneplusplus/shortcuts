//! Replays `fixtures/project_activity/golden.json` (what coc's pre-port
//! TypeScript answered) against `core::project_activity`, and checks the
//! database operations on a real process database.

use std::collections::HashSet;

use coc_native_core::project_activity::chats::{Move, ProjectChats};
use coc_native_core::project_activity::feed::{ChatFeed, FeedError};
use coc_native_core::project_activity::notifications::{Change, Notifier, RemoteChange};
use coc_native_core::project_activity::{run, usage};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Parameters, Value};

fn golden() -> Js {
    Js::parse(include_str!("fixtures/project_activity/golden.json")).unwrap()
}

fn items(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

/// Text with object keys sorted and `undefined` keys left out.
fn text(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> =
                    entries.iter().map(|(k, v)| (k.clone(), sort(v))).collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    sort(value).stringify().unwrap_or_else(|| "null".into())
}

#[test]
fn operations_answer_as_the_typescript_did() {
    let ops = items(&golden().prop("ops"));
    assert!(ops.len() > 90);
    for step in ops {
        if cfg!(windows) && step.prop("posix").truthy() {
            continue;
        }
        let op = step.prop("op");
        let result = run(&op).unwrap();
        assert_eq!(text(&result), text(&step.prop("result")), "{}", text(&op));
    }
    assert!(run(&Js::obj(vec![("op", Js::str("nope"))])).is_err());
}

fn string(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

#[test]
fn notifications_match_the_typescript() {
    for case in items(&golden().prop("notifier")) {
        let project = case.prop("project");
        let mut notifier = Notifier::default();
        for step in items(&case.prop("steps")) {
            let chat = step.prop("chat");
            let asks = items(&chat.prop("pendingAskUser"));
            let open: Vec<Js> = items(&chat.prop("decisions"))
                .into_iter()
                .filter(|d| d.prop("state") == Js::str("open"))
                .collect();
            let ids = open.iter().map(|d| string(d, "id")).collect();
            let change = notifier.changed(
                string(&chat, "id"),
                string(&chat, "status"),
                asks.len() as f64,
                ids,
            );
            let event = change.map_or(Js::Undef, |change| {
                let decision = open.iter().find(
                    |d| matches!(&change, Change::Decision(id) if d.prop("id") == Js::str(id)),
                );
                let (name, text, question) = match &change {
                    Change::Ask => ("ask", Js::Undef, asks.last().unwrap().prop("question")),
                    Change::Decision(_) => {
                        ("decision", Js::Undef, decision.unwrap().prop("question"))
                    }
                    Change::Failed => ("failed", chat.prop("error"), Js::Undef),
                    Change::Finished => ("finished", chat.prop("result"), Js::Undef),
                };
                let refused = decision.is_some_and(|d| d.prop("kind") == Js::str("not-authorized"));
                let workspace = chat.prop("metadata").prop("workspaceId");
                run(&Js::obj(vec![
                    ("op", Js::str("notificationEvent")),
                    ("change", Js::str(name)),
                    ("text", text),
                    ("question", question),
                    ("notAuthorized", Js::Bool(refused)),
                    ("chat", chat.spread(vec![("workspaceId", workspace)])),
                    ("project", project.clone()),
                ]))
                .unwrap()
            });
            assert_eq!(text(&event), text(&step.prop("event")), "{}", text(&chat));
        }
        for step in items(&case.prop("remote")) {
            let chat = step.prop("chat");
            let change = notifier.remote_changed(
                string(&chat, "chatId"),
                string(&chat, "status"),
                string(&chat, "endTime"),
                chat.prop("asks").to_number(),
                chat.prop("openDecisions").to_number(),
            );
            let event = change.map_or(Js::Undef, |change| {
                let name = match change {
                    RemoteChange::Ask => "ask",
                    RemoteChange::Decision => "decision",
                    RemoteChange::Failed => "failed",
                    RemoteChange::Finished => "finished",
                };
                run(&Js::obj(vec![
                    ("op", Js::str("remoteNotificationEvent")),
                    ("change", Js::str(name)),
                    ("chat", chat.clone()),
                    ("project", project.clone()),
                ]))
                .unwrap()
            });
            assert_eq!(text(&event), text(&step.prop("event")), "{}", text(&chat));
        }
    }
}

/// `new URLSearchParams(text)` for the fixtures' plain queries, validated.
fn parsed_query(text: &str) -> Js {
    let pair = |part: &str| {
        let (name, value) = part.split_once('=').unwrap();
        let value = value.replace("%2C", ",").replace('+', " ");
        Js::Arr(vec![Js::str(name), Js::str(value)])
    };
    let params = Js::Arr(text.split('&').map(pair).collect());
    let op = Js::obj(vec![("op", Js::str("parseFeedQuery")), ("params", params)]);
    run(&op).unwrap().prop("query")
}

/// One page, driven as the wrapper drives it, with the ids of what it lists.
fn feed_page(sources: &[Js], query: &str) -> Js {
    let query = parsed_query(query);
    let workspaces: Vec<String> = sources.iter().map(|s| string(s, "workspace")).collect();
    let mut feed = ChatFeed::new(workspaces.clone(), query.clone());
    let mut records: Vec<Vec<String>> = vec![Vec::new(); sources.len()];
    let mut down = vec![false; sources.len()];
    for (at, source) in sources.iter().enumerate() {
        let Some(queue) = source.get("queue") else {
            feed.fail(at);
            down[at] = true;
            continue;
        };
        let mut tasks = |section: &str| {
            let mut out = Vec::new();
            for task in items(&queue.prop(section)) {
                records[at].push(string(&task, "processId"));
                out.push(Js::obj(vec![
                    ("id", task.prop("processId")),
                    ("type", task.prop("type")),
                    ("hidden", Js::Bool(task.prop("metadata").truthy())),
                    ("ms", task.prop("lastActivityAt")),
                    ("text", task.prop("title")),
                ]));
            }
            Js::Arr(out)
        };
        let slim = Js::obj(vec![("running", tasks("running")), ("queued", tasks("queued"))]);
        feed.add_queue(at, &slim);
    }
    for (at, source) in sources.iter().enumerate() {
        if down[at] || !feed.is_selected(at) {
            continue;
        }
        let heads = source.prop("heads");
        let mut active = Vec::new();
        for load in items(&feed.add_chats(at, &heads)) {
            let load = items(&load);
            if !matches!(load[1], Js::Str(_)) {
                continue;
            }
            let head = items(&heads).into_iter().find(|h| items(h)[0] == load[0]).unwrap();
            active.push(Js::obj(vec![
                ("id", load[0].clone()),
                ("at", Js::Num(records[at].len() as f64)),
                ("text", items(&head)[10].clone()),
            ]));
            records[at].push(load[0].js_string());
        }
        feed.add_active(at, &Js::Arr(active));
        let hits: HashSet<String> = items(&source.prop("hits")).iter().map(Js::js_string).collect();
        feed.finish(at, query.prop("q").truthy().then_some(&hits));
    }
    let page = match feed.page() {
        Ok(page) => page,
        Err(error) => {
            let name = match error {
                FeedError::Stale => "StaleRepoGroupCursorError",
                FeedError::InvalidCursor => "InvalidRepoGroupChatQueryError",
            };
            return Js::obj(vec![("error", Js::str(name))]);
        }
    };
    let mut unread = 0;
    for (at, source) in sources.iter().enumerate().filter(|(at, _)| !down[*at]) {
        let heads = (!feed.is_selected(at)).then(|| source.prop("heads"));
        unread += feed.unread(at, &source.prop("seen"), heads.as_ref());
    }
    let refs = |keys: &[&str]| {
        let rows = keys.iter().flat_map(|key| items(&page.prop(key)));
        Js::Arr(
            rows.map(|row| {
                let row = items(&row);
                let at = row[0].to_number() as usize;
                let id = match &row[1] {
                    Js::Num(record) => Js::str(&records[at][*record as usize]),
                    id => id.clone(),
                };
                Js::Arr(vec![Js::str(&workspaces[at]), id])
            })
            .collect(),
        )
    };
    Js::obj(vec![
        ("membershipKey", page.prop("membershipKey")),
        ("running", refs(&["running"])),
        ("queued", refs(&["queued"])),
        ("history", refs(&["pinned", "history"])),
        ("hasMore", page.prop("hasMore")),
        ("nextCursor", page.prop("nextCursor")),
        ("counts", feed.counts(Js::Num(unread as f64))),
    ])
}

#[test]
fn chat_lists_page_as_the_typescript_paged_them() {
    let feeds = items(&golden().prop("feeds"));
    assert!(feeds.len() >= 8);
    for (round, scenario) in feeds.iter().enumerate() {
        let sources = items(&scenario.prop("sources"));
        for page in items(&scenario.prop("pages")) {
            let query = string(&page, "query");
            let actual = feed_page(&sources, &query);
            assert_eq!(text(&actual), text(&page.prop("result")), "feed {round}: {query}");
        }
    }
}

fn database() -> Database {
    // Tables made here; SQLite only, whose functions need no schema.
    let database = Database::open(":memory:", false).unwrap();
    database
        .exec(
            "CREATE TABLE processes (id TEXT, workspace_id TEXT, status TEXT, metadata TEXT);
             CREATE TABLE wakeups (process_id TEXT, workspace_id TEXT);
             CREATE TABLE pull_request_chat_bindings (origin_id TEXT, pr_id TEXT, task_id TEXT);
             INSERT INTO processes VALUES
                 ('idle', 'repo', 'completed', '{\"mode\":\"ask\"}'), ('bare', 'repo', 'failed', NULL),
                 ('busy', 'repo', 'running', '{}'), ('bot', 'repo', 'completed', '{\"botControl\":{}}'),
                 ('left', 'group-b', 'completed', '{\"migratedFromWorkspaceId\":\"other\"}'),
                 ('orphan', 'group-b', 'completed', '{\"migratedFromWorkspaceId\":\"gone\"}');
             INSERT INTO wakeups VALUES ('idle', 'repo'), ('busy', 'repo');
             INSERT INTO pull_request_chat_bindings VALUES
                 ('o1', '1', 'a'), ('o1', '2', 'a'), ('o2', '2', 'a'), ('o1', '3', 'b');",
        )
        .unwrap();
    database
}

fn column(database: &Database, sql: &str) -> Vec<String> {
    let rows = database.prepare(sql).all(&Parameters::None).unwrap();
    rows.into_iter()
        .map(|row| match row.into_values().next() {
            Some(Value::Text(text)) => text,
            other => format!("{other:?}"),
        })
        .collect()
}

#[test]
fn project_message_search_uses_literal_terms_and_phrases() {
    let database = database();
    database.exec(
        "CREATE TABLE conversation_turns (id INTEGER PRIMARY KEY, process_id TEXT, turn_index INTEGER, interrupted INTEGER, deleted_at TEXT);
         CREATE VIRTUAL TABLE conversation_search USING fts5(content);
         INSERT INTO conversation_turns VALUES
            (1, 'idle', 0, 0, NULL), (2, 'bare', 0, 0, NULL), (3, 'left', 0, 0, '2026-01-01'),
            (4, 'bare', 1, 0, NULL), (5, 'idle', 2, 0, NULL);
         INSERT INTO conversation_search(rowid, content) VALUES
            (1, 'node.js alpha beta AND'), (2, 'node.js beta alpha'), (3, 'node.js deleted'),
            (4, 'alpha diagnost'), (5, 'alpha diagnostics');",
    ).unwrap();
    let chats = ProjectChats::new(database);
    let ids = |query: &str| {
        let mut ids: Vec<_> =
            chats.search("repo", query).unwrap().into_iter().map(|(id, _)| id).collect();
        ids.sort();
        ids
    };
    assert_eq!(ids("node.js"), ["bare", "idle"], "not the deleted message");
    assert_eq!(ids("\"alpha beta\""), ["idle"]);
    assert_eq!(ids("AND"), ["idle"]);
    assert_eq!(ids("\"alpha beta"), ["bare", "idle"]);
    assert!(ids("nod").is_empty());
    let ranked: Vec<_> =
        chats.search("repo", "diagnost").unwrap().into_iter().map(|(id, _)| id).collect();
    assert_eq!(ranked, ["bare", "idle"]);
}

#[test]
fn idle_chats_move_into_their_project_and_back() {
    let database = database();
    let chats = ProjectChats::new(database.clone());
    let registered: HashSet<String> =
        ["repo", "other", "group-a", "group-b"].map(String::from).into();
    let owners = vec![("repo".to_owned(), "group-a".to_owned())];
    let made = chats.reconcile(&owners, &registered, "pads").unwrap();
    let change = |id: &str, from: &str, to: &str, origin: Option<&str>| Move {
        id: id.into(),
        from: from.into(),
        to: to.into(),
        origin: origin.map(String::from),
    };
    assert_eq!(
        made,
        [
            change("left", "group-b", "other", None),
            change("idle", "repo", "group-a", Some("repo")),
            change("bare", "repo", "group-a", Some("repo")),
        ]
    );
    let moved = "SELECT id || ' ' || workspace_id || ' ' || COALESCE(metadata, '-') \
                 FROM processes ORDER BY rowid";
    assert_eq!(
        column(&database, moved),
        [
            r#"idle group-a {"mode":"ask","workspaceId":"group-a","migratedFromWorkspaceId":"repo"}"#,
            r#"bare group-a {"workspaceId":"group-a","migratedFromWorkspaceId":"repo"}"#,
            "busy repo {}",
            r#"bot repo {"botControl":{}}"#,
            r#"left other {"workspaceId":"other"}"#,
            r#"orphan group-b {"migratedFromWorkspaceId":"gone"}"#,
        ]
    );
    let wakeups = "SELECT process_id || ' ' || workspace_id FROM wakeups ORDER BY rowid";
    assert_eq!(column(&database, wakeups), ["idle group-a", "busy repo"]);
    assert_eq!(chats.reconcile(&owners, &registered, "pads").unwrap(), []);

    let back = chats.reconcile(&[], &registered, "pads").unwrap();
    assert_eq!(back.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["idle", "bare"]);
    assert_eq!(column(&database, moved)[0], r#"idle repo {"mode":"ask","workspaceId":"repo"}"#);
}

#[test]
fn counts_the_pull_requests_of_many_tasks() {
    let chats = ProjectChats::new(database());
    let mut tasks: Vec<String> = (0..1200).map(|i| format!("t{i}")).collect();
    tasks.extend(["a".into(), "b".into()]);
    let mut counts = chats.pull_request_counts(&tasks).unwrap();
    counts.sort();
    assert_eq!(counts, [("a".to_owned(), 2), ("b".to_owned(), 1)]);
    assert_eq!(chats.pull_request_counts(&[]).unwrap(), []);
}

#[test]
fn measures_a_folder() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
    std::fs::write(dir.path().join("one"), "12345").unwrap();
    std::fs::write(dir.path().join("a/b/two"), "123").unwrap();
    assert_eq!(usage::folder_size(dir.path()), (2, 8));
    assert_eq!(usage::folder_size(&dir.path().join("missing")), (0, 0));
}
