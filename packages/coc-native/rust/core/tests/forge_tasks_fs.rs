//! Replays `fixtures/forge_tasks/golden.json` (what forge's TypeScript task
//! scan and feature-context reads answered over temp-dir scenarios) against
//! `forge_tasks::{scan_task_hierarchy, scan_archive_folder, read_feature_folder}`.
//!
//! The golden was recorded on Linux. Status comes from the caller's YAML
//! parse, so here a document with a recorded status must have frontmatter and
//! the status is dropped before comparing; coc's
//! `test/server/tasks-scan-parity.test.ts` replays the statuses and key order
//! end to end. On Windows names come back in the filesystem's order (as Node's
//! do there), so arrays are compared sorted, and paths with `/`.

use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use coc_native_core::forge_tasks::{
    frontmatter_of, read_feature_folder, scan_archive_folder, scan_task_hierarchy,
    ScannedTaskDocument, ScannedTaskFolder, ScannedTaskGroup,
};
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/forge_tasks/golden.json")).unwrap()
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(&text[i..i + 2], 16).unwrap()).collect()
}

fn materialize(root: &Path, entries: &[Value]) {
    for entry in entries {
        let full = root.join(entry["path"].as_str().unwrap());
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        match entry["type"].as_str().unwrap() {
            "dir" => fs::create_dir_all(&full).unwrap(),
            "symlink" => {
                #[cfg(unix)]
                std::os::unix::fs::symlink(entry["target"].as_str().unwrap(), &full).unwrap();
            }
            _ => {
                let bytes = match entry["hex"].as_str() {
                    Some(h) => hex(h),
                    None => entry["content"].as_str().unwrap().as_bytes().to_vec(),
                };
                fs::write(&full, bytes).unwrap();
            }
        }
    }
    for entry in entries.iter().filter(|e| e["type"] == "file") {
        let secs = entry["mtime"][0].as_i64().unwrap();
        let nanos = entry["mtime"][1].as_u64().unwrap() as u32;
        let time = if secs >= 0 {
            UNIX_EPOCH + Duration::new(secs as u64, nanos)
        } else {
            UNIX_EPOCH - Duration::from_secs(secs.unsigned_abs())
                + Duration::from_nanos(nanos.into())
        };
        let file = fs::File::options().write(true).open(root.join(entry["path"].as_str().unwrap()));
        file.unwrap().set_modified(time).unwrap();
    }
}

fn path_text(path: &str, root: &str) -> Value {
    let path = path.replace(root, "<ROOT>");
    Value::String(if cfg!(windows) { path.replace('\\', "/") } else { path })
}

fn doc_json(doc: &ScannedTaskDocument, root: &str) -> Value {
    let mut out = Map::new();
    out.insert("baseName".into(), json!(doc.base_name));
    if let Some(t) = &doc.doc_type {
        out.insert("docType".into(), json!(t));
    }
    out.insert("fileName".into(), json!(doc.file_name));
    out.insert("filePath".into(), path_text(&doc.file_path, root));
    out.insert("modifiedTime".into(), json!(doc.modified_time));
    out.insert("isArchived".into(), json!(doc.is_archived));
    if let Some(r) = &doc.relative_path {
        out.insert("relativePath".into(), json!(r));
    }
    if doc.frontmatter.is_some() {
        out.insert("hasFrontmatter".into(), json!(true));
    }
    Value::Object(out)
}

fn group_json(group: &ScannedTaskGroup, root: &str) -> Value {
    json!({
        "baseName": group.base_name,
        "documents": group.documents.iter().map(|d| doc_json(d, root)).collect::<Vec<_>>(),
        "isArchived": group.is_archived,
        "latestModifiedTime": group.latest_modified_time,
    })
}

fn folder_json(folder: &ScannedTaskFolder, root: &str) -> Value {
    let mut out = Map::new();
    out.insert("name".into(), json!(folder.name));
    out.insert("folderPath".into(), path_text(&folder.folder_path, root));
    out.insert("relativePath".into(), json!(folder.relative_path));
    out.insert("isArchived".into(), json!(folder.is_archived));
    out.insert(
        "children".into(),
        Value::Array(folder.children.iter().map(|c| folder_json(c, root)).collect()),
    );
    out.insert("tasks".into(), json!([]));
    out.insert(
        "documentGroups".into(),
        Value::Array(folder.document_groups.iter().map(|g| group_json(g, root)).collect()),
    );
    out.insert(
        "singleDocuments".into(),
        Value::Array(folder.single_documents.iter().map(|d| doc_json(d, root)).collect()),
    );
    if let Some(context) = &folder.context_documents {
        out.insert(
            "contextDocuments".into(),
            Value::Array(context.iter().map(|d| doc_json(d, root)).collect()),
        );
    }
    Value::Object(out)
}

/// The golden with numbers as f64, a recorded status turned into the
/// frontmatter it needs, and (on Windows) arrays sorted.
fn expected(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(items) => {
            let mut items: Vec<Value> = items.iter().map(expected).collect();
            if cfg!(windows) {
                items.sort_by_key(|v| v.to_string());
            }
            Value::Array(items)
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k == "status" {
                    out.insert("hasFrontmatter".into(), json!(true));
                } else {
                    out.insert(k.clone(), expected(v));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Documents whose frontmatter did not give a status still carry the flag
/// here; drop it where the golden has no status.
fn strip_unneeded_flags(actual: &mut Value, want: &Value) {
    match (actual, want) {
        (Value::Object(a), Value::Object(w)) => {
            if !w.contains_key("hasFrontmatter") {
                a.remove("hasFrontmatter");
            }
            for (k, v) in a.iter_mut() {
                if let Some(wv) = w.get(k) {
                    strip_unneeded_flags(v, wv);
                }
            }
        }
        (Value::Array(a), Value::Array(w)) => {
            for (av, wv) in a.iter_mut().zip(w) {
                strip_unneeded_flags(av, wv);
            }
        }
        _ => {}
    }
}

fn compare(actual: Value, want: &Value, name: &str) {
    let want = expected(want);
    let mut actual = expected(&actual);
    strip_unneeded_flags(&mut actual, &want);
    assert_eq!(actual, want, "scenario {name}");
}

fn skip(scenario: &Value) -> bool {
    (cfg!(not(unix)) && scenario["unixOnly"] == true)
        || (scenario["caseSensitiveFs"] == true && !case_sensitive_fs())
}

/// Whether the temp volume tells `x` from `X` (macOS and Windows volumes usually don't).
fn case_sensitive_fs() -> bool {
    let probe = tempfile::tempdir().unwrap();
    fs::write(probe.path().join("x"), "").unwrap();
    !probe.path().join("X").exists()
}

#[test]
fn scans_match_the_typescript() {
    let golden = golden();
    for scenario in golden["scan"].as_array().unwrap() {
        if skip(scenario) {
            continue;
        }
        let name = scenario["name"].as_str().unwrap();
        let base = tempfile::tempdir().unwrap();
        let root_path = base.path().join("root");
        if scenario["missingRoot"] != true {
            fs::create_dir(&root_path).unwrap();
        }
        materialize(&root_path, scenario["entries"].as_array().unwrap());
        let root = root_path.to_str().unwrap().to_owned();
        let given = format!("{root}{}", scenario["rootSuffix"].as_str().unwrap_or(""));
        compare(folder_json(&scan_task_hierarchy(&given), &root), &scenario["hierarchy"], name);
        if scenario["archive"] == true {
            let archive = root_path.join("archive");
            match &scenario["archiveNode"] {
                Value::Null => assert!(!archive.exists(), "{name}"),
                node => compare(
                    folder_json(&scan_archive_folder(archive.to_str().unwrap()), &root),
                    node,
                    name,
                ),
            }
        }
    }
}

#[test]
fn feature_reads_match_the_typescript() {
    let golden = golden();
    for scenario in golden["feature"].as_array().unwrap() {
        if skip(scenario) {
            continue;
        }
        let name = scenario["name"].as_str().unwrap();
        let base = tempfile::tempdir().unwrap();
        let folder = base.path().join("feature");
        if scenario["folderIsFile"] == true {
            fs::write(&folder, "file").unwrap();
        } else if scenario["missingRoot"] != true {
            fs::create_dir(&folder).unwrap();
        }
        materialize(&folder, scenario["entries"].as_array().unwrap());
        let result = read_feature_folder(folder.to_str().unwrap());
        let recorded = &scenario["result"];
        if let Some(error) = recorded.get("error") {
            if error["name"] == "TypeError" {
                // Thrown by the caller's YAML handling, after the reads.
                assert!(result.is_ok(), "{name}");
                continue;
            }
            let error_out = result.expect_err(name);
            assert_eq!(error_out.code, error["code"].as_str().unwrap(), "{name}");
            assert_eq!(error_out.message, error["message"].as_str().unwrap(), "{name}");
            continue;
        }
        let files = result.unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let value = &recorded["value"];
        assert_eq!(files.plan_content.as_deref(), value["planContent"].as_str(), "{name}");
        assert_eq!(files.spec_content.as_deref(), value["specContent"].as_str(), "{name}");
        let related_entry =
            scenario["entries"].as_array().unwrap().iter().find(|e| e["path"] == "related.yaml");
        match related_entry {
            None => {
                assert!(files.related_yaml.is_none() && files.related_error.is_none(), "{name}")
            }
            Some(e) if e["type"] == "dir" => {
                assert_eq!(
                    files.related_error.as_deref(),
                    Some("EISDIR: illegal operation on a directory, read"),
                    "{name}"
                );
            }
            Some(e) => assert_eq!(files.related_yaml.as_deref(), e["content"].as_str(), "{name}"),
        }
    }
}

#[test]
fn frontmatter_is_the_trimmed_text_between_markers() {
    assert_eq!(frontmatter_of("---\nstatus: done\n---\n"), Some("status: done".into()));
    assert_eq!(frontmatter_of("---status: done---"), Some("status: done".into()));
    assert_eq!(frontmatter_of("---\ntitle: a---b\n---"), Some("title: a".into()));
    assert_eq!(frontmatter_of("\u{feff}---\nstatus: done\n---"), None);
    assert_eq!(frontmatter_of("---\n \u{3000}\n---"), None);
    assert_eq!(frontmatter_of("---\nstatus: done\n"), None);
    assert_eq!(frontmatter_of("# x"), None);
    assert_eq!(frontmatter_of("----"), None);
}
