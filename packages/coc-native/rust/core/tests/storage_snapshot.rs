//! Replays `fixtures/storage_snapshot/golden.json`, recorded from coc's
//! pre-port storage snapshot TypeScript: each scenario builds its tree in a
//! temp dir, runs its steps through `core::storage_snapshot`, and must answer
//! and leave the tree exactly as the TypeScript did. Messages that quoted
//! `JSON.parse`'s own error are checked up to that message (the wrapper asks
//! V8 for it; the boundary test compares it in full).

use std::fs;
use std::path::Path;

use coc_native_core::storage_snapshot::json::{JsJson, ObjectBuilder};
use coc_native_core::storage_snapshot::restore::{self, Collected, Restored};
use coc_native_core::storage_snapshot::{layout, validate, wipe, Message, Thrown};

const GOLDEN: &str = include_str!("fixtures/storage_snapshot/golden.json");

#[test]
fn attachment_snapshot_validation_accepts_old_exports_and_rejects_bad_bytes() {
    let make = |version: u8, data: &str| {
        JsJson::parse(&format!(
            r#"{{"version":{version},"exportedAt":"now","metadata":{{"processCount":1,"workspaceCount":0,"queueFileCount":0}},"processes":[],"workspaces":[],"queueHistory":[],"preferences":{{}},"attachmentFiles":[{{"processId":"p","turnIndex":0,"fileIndex":0,"data":"{data}"}}]}}"#
        )).unwrap()
    };
    assert_eq!(validate::validate_export_payload(&make(1, "AP8=")), None);
    assert_eq!(validate::validate_export_payload(&make(2, "AP8=")), None);
    assert_eq!(
        validate::validate_export_payload(&make(2, "!!")),
        Some("Field \"attachmentFiles\" has an invalid entry".to_owned())
    );
}

fn s(value: &JsJson) -> String {
    match value {
        JsJson::Str(units) => String::from_utf16_lossy(units),
        other => panic!("expected a string, got {other:?}"),
    }
}

fn opt_s(value: Option<&JsJson>) -> Option<String> {
    value.map(s)
}

fn strings(items: impl IntoIterator<Item = String>) -> JsJson {
    JsJson::Arr(items.into_iter().map(|item| JsJson::string(&item)).collect())
}

/// `<root>` for the temp root, `/` for separators after it, `<savedAt>` for stamps.
fn normalize(value: &JsJson, root: &str) -> JsJson {
    match value {
        JsJson::Str(units) => {
            // Lone surrogates never sit next to a path or a stamp: keep them as they are.
            let Ok(mut text) = String::from_utf16(units) else { return value.clone() };
            if text.contains(root) {
                text = text.replace(root, "<root>");
            }
            if text.contains("<root>") {
                text = text.replace('\\', "/");
            }
            let stamp = regex::Regex::new(r#""savedAt": "[^"]*""#).unwrap();
            JsJson::string(&stamp.replace_all(&text, r#""savedAt": "<savedAt>""#))
        }
        JsJson::Arr(items) => JsJson::Arr(items.iter().map(|item| normalize(item, root)).collect()),
        JsJson::Obj(entries) => JsJson::Obj(
            entries
                .iter()
                .map(|(key, item)| {
                    if String::from_utf16_lossy(key) == "savedAt" {
                        (key.clone(), JsJson::string("<savedAt>"))
                    } else {
                        (key.clone(), normalize(item, root))
                    }
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Messages as strings; a `JSON.parse` message is taken from the golden once
/// the native prefix matched it.
fn messages(actual: Vec<Message>, expected: Option<&JsJson>, root: &str) -> JsJson {
    let expected: Vec<String> = expected
        .and_then(JsJson::as_array)
        .map(|items| items.iter().map(s).collect())
        .unwrap_or_default();
    strings(actual.into_iter().enumerate().map(|(index, message)| match message {
        Message::Text(text) => text,
        Message::BadJson { prefix, .. } => {
            let want = expected.get(index).cloned().unwrap_or_default();
            let prefix_norm = s(&normalize(&JsJson::string(&prefix), root));
            assert!(
                want.starts_with(&prefix_norm) && want.len() > prefix_norm.len(),
                "bad JSON message {prefix_norm:?} vs {want:?}"
            );
            want.replacen("<root>", root, 1)
        }
    }))
}

fn thrown(error: Thrown) -> JsJson {
    ObjectBuilder::new()
        .set(
            "thrown",
            Some(
                ObjectBuilder::new()
                    .set(
                        "name",
                        Some(JsJson::string(if error.type_error { "TypeError" } else { "Error" })),
                    )
                    .set("message", Some(JsJson::string(&error.message)))
                    .build(),
            ),
        )
        .build()
}

fn ok(value: JsJson) -> JsJson {
    ObjectBuilder::new().set("result", Some(value)).build()
}

fn listed(result: Result<Vec<String>, String>) -> JsJson {
    match result {
        Ok(paths) => ok(strings(paths)),
        Err(message) => thrown(Thrown::error(message)),
    }
}

fn collected(result: Result<Collected, Thrown>, expected: &JsJson, root: &str) -> JsJson {
    match result {
        Ok(collected) => {
            let count = collected.items.len() as f64;
            ok(ObjectBuilder::new()
                .set("items", Some(JsJson::Arr(collected.items)))
                .set("count", Some(JsJson::Num(count)))
                .set(
                    "warnings",
                    Some(messages(
                        collected.warnings,
                        expected.get("result").and_then(|r| r.get("warnings")),
                        root,
                    )),
                )
                .build())
        }
        Err(error) => thrown(error),
    }
}

fn restored(result: Result<Restored, Thrown>, expected: &JsJson, root: &str) -> JsJson {
    match result {
        Ok(restored) => ok(ObjectBuilder::new()
            .set("written", Some(JsJson::Num(f64::from(restored.written))))
            .set(
                "errors",
                Some(messages(
                    restored.errors,
                    expected.get("result").and_then(|r| r.get("errors")),
                    root,
                )),
            )
            .build()),
        Err(error) => thrown(error),
    }
}

fn run(step: &JsJson, expected: &JsJson, root: &str) -> JsJson {
    let abs = |key: &str| opt_s(step.get(key)).map(|p| p.replacen("<root>", root, 1));
    let data_dir = abs("dataDir").unwrap_or_else(|| root.to_owned());
    let items = || step.get("items").and_then(JsJson::as_array).unwrap_or(&[]).to_vec();
    let merge = opt_s(step.get("mode")).as_deref() == Some("merge");
    const SAVED_AT: &str = "2026-12-22T00:00:00.000Z";
    match s(step.get("op").unwrap()).as_str() {
        "validate" => {
            // The wrapper validates `JSON.stringify(raw)`, which is the payload as stored here.
            let payload = step.get("payload").cloned().unwrap_or(JsJson::Null);
            ok(match validate::validate_export_payload(&payload) {
                None => ObjectBuilder::new().set("valid", Some(JsJson::Bool(true))).build(),
                Some(error) => ObjectBuilder::new()
                    .set("valid", Some(JsJson::Bool(false)))
                    .set("error", Some(JsJson::string(&error)))
                    .build(),
            })
        }
        "isDirectory" => ok(JsJson::Bool(coc_native_core::storage_snapshot::fs::is_directory(
            &abs("path").unwrap(),
        ))),
        "listRepoDirs" => match layout::list_repo_dirs(&data_dir) {
            Ok(dirs) => ok(JsJson::Arr(
                dirs.into_iter()
                    .map(|d| {
                        ObjectBuilder::new()
                            .set("repoId", Some(JsJson::string(&d.repo_id)))
                            .set("dir", Some(JsJson::string(&d.dir)))
                            .build()
                    })
                    .collect(),
            )),
            Err(message) => thrown(Thrown::error(message)),
        },
        "listRepoFiles" => {
            listed(layout::list_repo_files(&data_dir, &s(step.get("filename").unwrap())))
        }
        "listBlobFiles" => listed(layout::list_blob_files(&data_dir)),
        "readRepoRootPath" => {
            ok(JsJson::string(&layout::read_repo_root_path_from_queue_file(&abs("path").unwrap())))
        }
        "preservedFiles" => ok(strings(layout::preserved_files(&data_dir))),
        "collectQueues" => collected(restore::collect_queues(&data_dir), expected, root),
        "collectBlobs" => collected(restore::collect_blobs(&data_dir), expected, root),
        "writeQueues" if merge => {
            restored(restore::merge_queues(&data_dir, &items(), SAVED_AT), expected, root)
        }
        "writeQueues" => {
            restored(restore::write_queues(&data_dir, &items(), SAVED_AT), expected, root)
        }
        "writeBlobs" if merge => {
            restored(restore::merge_blobs(&data_dir, &items()), expected, root)
        }
        "writeBlobs" => restored(restore::write_blobs(&data_dir, &items()), expected, root),
        "delete" => {
            let paths: Vec<String> = step
                .get("paths")
                .and_then(JsJson::as_array)
                .unwrap()
                .iter()
                .map(|p| s(p).replacen("<root>", root, 1))
                .collect();
            let errors = match s(step.get("kind").unwrap()).as_str() {
                "queue" => wipe::delete_files(&paths, "Failed to delete queue file "),
                "blob" => wipe::delete_files(&paths, "Failed to delete blob file "),
                "gitOps" => wipe::delete_files(&paths, "Failed to delete "),
                "repoPreferences" => {
                    wipe::delete_files(&paths, "Failed to delete repo preferences ")
                }
                "globalPreferences" => wipe::delete_file(&paths[0])
                    .map(|m| format!("Failed to delete preferences: {m}"))
                    .into_iter()
                    .collect(),
                "teams" => wipe::delete_files_missing_ok(
                    &paths,
                    "Failed to delete Teams channel bindings: ",
                ),
                "directories" => wipe::delete_directories(&paths, "Failed to delete "),
                other => panic!("unknown delete kind {other}"),
            };
            ok(strings(errors))
        }
        other => panic!("unknown op {other}"),
    }
}

fn write_tree(root: &Path, tree: Option<&JsJson>) {
    let Some(JsJson::Obj(entries)) = tree else { return };
    for (rel, content) in entries {
        let target = String::from_utf16_lossy(rel)
            .split('/')
            .fold(root.to_path_buf(), |p, part| p.join(part));
        match content {
            JsJson::Null => fs::create_dir_all(&target).unwrap(),
            JsJson::Str(units) => {
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                fs::write(&target, String::from_utf16_lossy(units)).unwrap();
            }
            other => panic!("bad tree entry {other:?}"),
        }
    }
}

fn read_tree(root: &Path) -> JsJson {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<(String, Option<String>)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            if entry.path().is_dir() {
                out.push((rel.clone(), None));
                walk(&entry.path(), &rel, out);
            } else {
                out.push((
                    rel,
                    Some(String::from_utf8_lossy(&fs::read(entry.path()).unwrap()).into_owned()),
                ));
            }
        }
    }
    let mut entries = Vec::new();
    walk(root, "", &mut entries);
    entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    JsJson::Arr(
        entries
            .into_iter()
            .map(|(rel, content)| {
                JsJson::Arr(vec![
                    JsJson::string(&rel),
                    content.map_or(JsJson::Null, |c| JsJson::string(&c)),
                ])
            })
            .collect(),
    )
}

fn canonical_root(path: &Path) -> String {
    let text = path.canonicalize().unwrap().to_string_lossy().into_owned();
    text.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(text)
}

fn runs_here(only: Option<String>) -> bool {
    match only.as_deref() {
        None => true,
        Some("posix") => cfg!(unix),
        Some("linux") => cfg!(target_os = "linux"),
        Some(other) => panic!("unknown platform gate {other}"),
    }
}

#[test]
fn replays_the_pre_port_typescript() {
    let golden = JsJson::parse(GOLDEN).expect("golden.json parses");
    let mut replayed = 0;
    for scenario in golden.as_array().unwrap() {
        let name = s(scenario.get("name").unwrap());
        if !runs_here(opt_s(scenario.get("only"))) {
            continue;
        }
        let dir = tempfile::tempdir().unwrap();
        let root = canonical_root(dir.path());
        write_tree(Path::new(&root), scenario.get("tree"));
        let steps = scenario.get("steps").and_then(JsJson::as_array).unwrap();
        let results = scenario.get("results").and_then(JsJson::as_array).unwrap();
        for (index, (step, expected)) in steps.iter().zip(results).enumerate() {
            let actual = normalize(&run(step, expected, &root), &root);
            assert_eq!(
                actual.stringify(),
                expected.stringify(),
                "{name} step {index}: {}",
                step.stringify()
            );
            replayed += 1;
        }
        let after = normalize(&read_tree(Path::new(&root)), &root);
        assert_eq!(
            after.stringify(),
            scenario.get("after").unwrap().stringify(),
            "{name}: tree after"
        );
    }
    assert!(replayed > 60, "replayed only {replayed} steps");
}
