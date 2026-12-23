//! Replays `fixtures/cli_sessions/golden.json` (how coc's pre-port TypeScript
//! listed and imported Copilot CLI sessions) against `core::cli_sessions`.

use std::fs::{self, File};
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

#[cfg(unix)]
use coc_native_core::cli_sessions;
use coc_native_core::cli_sessions::import::{build_chat, NewChat};
use coc_native_core::cli_sessions::{is_folder_within, ListQuery, SessionIndex};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::schedules::iso_from_ms;

fn rows(key: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/cli_sessions/golden.json")).unwrap();
    list(&golden.prop(key))
}

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        other => panic!("not an array: {other:?}"),
    }
}

fn text(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

fn write_events(dir: &Path, events: &str, modified_ms: f64) {
    let path = dir.join("events.jsonl");
    fs::write(&path, events).unwrap();
    let modified = UNIX_EPOCH + Duration::from_millis(modified_ms as u64);
    File::options().write(true).open(&path).unwrap().set_modified(modified).unwrap();
}

/// The golden's `session-state` folder.
fn state_dir() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for session in rows("sessions") {
        let folder = dir.path().join(session.prop("id").js_string());
        fs::create_dir(&folder).unwrap();
        if let Some(yaml) = text(&session.prop("yaml")) {
            fs::write(folder.join("workspace.yaml"), yaml).unwrap();
        }
        if let Some(events) = text(&session.prop("events")) {
            write_events(&folder, &events, session.prop("mtimeMs").to_number());
        }
    }
    dir
}

#[test]
fn lists_the_same_sessions() {
    let dir = state_dir();
    let iso = |ms: f64| Js::Str(iso_from_ms(ms).unwrap());
    let listed: Vec<String> = SessionIndex::new(dir.path())
        .list()
        .into_iter()
        .map(|s| {
            let mut out = Js::obj(vec![
                ("id", Js::str(s.id)),
                ("title", Js::str(s.title)),
                ("folder", Js::str(s.folder)),
                ("realFolder", Js::str(s.real_folder)),
            ]);
            if let Some(branch) = s.branch {
                out.set("branch", Js::str(branch));
            }
            if let Some(created) = s.created_at {
                out.set("createdAt", iso(created));
            }
            out.set("updatedAt", iso(s.updated_at));
            out.to_json()
        })
        .collect();
    let expected: Vec<String> = rows("listed").iter().map(Js::to_json).collect();
    assert_eq!(listed, expected);
}

#[test]
fn narrows_the_list_to_the_same_page() {
    let dir = state_dir();
    let index = SessionIndex::new(dir.path());
    for case in rows("answers") {
        let options = case.prop("options");
        let number = |key: &str| options.get(key).map_or(0, |n| n.to_number() as i64);
        let (sessions, total) = index.page(&ListQuery {
            root: case.prop("root").js_string(),
            hidden: list(&case.prop("hidden")).iter().map(Js::js_string).collect(),
            repo_folder_only: options.prop("repoFolderOnly").truthy(),
            query: text(&options.prop("query")).unwrap_or_default(),
            offset: number("offset"),
            limit: number("limit"),
        });
        let ids: Vec<Js> = sessions.into_iter().map(|s| Js::str(s.id)).collect();
        assert_eq!(Js::Arr(ids), case.prop("ids"), "{}", case.to_json());
        assert_eq!(total as f64, case.prop("total").to_number());
    }
}

#[test]
fn builds_the_same_chats() {
    for case in rows("chats") {
        let request = case.prop("request");
        let chat = NewChat {
            id: "queue_new".into(),
            workspace_id: "ws1".into(),
            working_directory: text(&request.prop("workingDirectory")),
            now: date_parse(&case.prop("now").js_string()),
        };
        let title = text(&request.prop("title"));
        let built = build_chat("abc", title.as_deref(), &request.prop("conversation"), &chat);
        assert_eq!(built.to_json(), case.prop("chat").to_json());
    }
}

#[test]
fn a_session_is_read_again_only_when_its_files_change() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("s1");
    fs::create_dir(&folder).unwrap();
    let index = SessionIndex::new(dir.path());
    let titles = || index.list().into_iter().map(|s| s.title).collect::<Vec<_>>();
    assert!(titles().is_empty());

    fs::write(folder.join("workspace.yaml"), "client_name: github/cli\n").unwrap();
    let event = |text: &str| format!(r#"{{"type":"user.message","data":{{"content":"{text}"}}}}"#);
    write_events(&folder, &event("one"), 1_000.0);
    assert_eq!(titles(), ["one"]);
    write_events(&folder, &event("two"), 1_000.0);
    assert_eq!(titles(), ["one"]);
    write_events(&folder, &event("two"), 2_000.0);
    assert_eq!(titles(), ["two"]);
}

#[test]
fn a_session_of_another_client_is_never_looked_at_again() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("s1");
    fs::create_dir(&folder).unwrap();
    write_events(&folder, r#"{"type":"user.message","data":{"content":"x"}}"#, 1_000.0);
    fs::write(folder.join("workspace.yaml"), "client_name: sdk\n").unwrap();
    let index = SessionIndex::new(dir.path());
    assert!(index.list().is_empty());
    fs::write(folder.join("workspace.yaml"), "client_name: github/cli\n").unwrap();
    assert!(index.list().is_empty());
    assert_eq!(SessionIndex::new(dir.path()).list().len(), 1);
}

#[test]
fn folders_match_whole_names() {
    assert!(is_folder_within("/work/repo/a", "/work/repo"));
    assert!(is_folder_within("/work/repo/", "/work/repo"));
    assert!(is_folder_within("/work/repo", "/"));
    assert!(!is_folder_within("/work/repo-other", "/work/repo"));
    assert!(!is_folder_within("", "/work/repo"));
}

#[cfg(unix)]
#[test]
fn copilot_home_moves_the_folder() {
    for case in rows("homes") {
        let home = case.prop("home").js_string();
        let dir = cli_sessions::default_session_state_dir(
            text(&case.prop("copilotHome")).as_deref(),
            &home,
        );
        assert_eq!(Js::Str(dir), case.prop("dir"), "{}", case.to_json());
    }
}
