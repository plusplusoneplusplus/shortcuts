//! Replays `fixtures/workspaces/golden.json` (what coc's pre-port TypeScript
//! did with project files, the My Work notes and the server's own folders)
//! against `core::workspaces`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use base64::Engine;
use coc_native_core::ralph::json::Js;
use coc_native_core::workspaces::{my_work, project_files, server_fs, Outcome};

#[test]
fn project_text_writes_refuse_invalid_utf8_but_binary_writes_still_work() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("file.txt");
    let root = root.path().to_str().unwrap();
    let original = b"needle caf\xe9\n";
    fs::write(&path, original).unwrap();
    let error = project_files::write_text(root, "file.txt", "replacement").unwrap_err();
    assert_eq!(error.message, "File is not UTF-8 text");
    assert_eq!(fs::read(&path).unwrap(), original);
    project_files::write(root, "file.txt", b"\xff\0").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"\xff\0");
    project_files::write_text(root, "new.txt", "new").unwrap();
    assert_eq!(fs::read(root.to_owned() + "/new.txt").unwrap(), b"new");
}

#[test]
fn project_text_write_reports_folder_as_before() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("folder")).unwrap();
    let root = root.path().to_str().unwrap();
    for path in ["folder", ""] {
        let expected = project_files::write(root, path, b"text").unwrap_err();
        let actual = project_files::write_text(root, path, "text").unwrap_err();
        assert_eq!(actual, expected);
    }
    let error = project_files::write_text(root, "folder", "text").unwrap_err();
    assert_eq!((error.kind, error.message.as_str()), ("path", "A folder with that name exists"));
}

fn items(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn map_strings(value: &Js, change: &dyn Fn(&str) -> String) -> Js {
    match value {
        Js::Str(s) => Js::Str(change(s)),
        Js::Arr(items) => Js::Arr(items.iter().map(|v| map_strings(v, change)).collect()),
        Js::Obj(entries) => {
            Js::Obj(entries.iter().map(|(k, v)| (k.clone(), map_strings(v, change))).collect())
        }
        other => other.clone(),
    }
}

/// Comparable text: keys sorted, `undefined` ones left out.
fn text(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Undef => Js::Null,
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> = entries
                    .iter()
                    .filter(|(_, v)| *v != Js::Undef)
                    .map(|(k, v)| (k.clone(), sort(v)))
                    .collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    sort(value).to_pretty_json().unwrap_or_default()
}

/// `<TIME>` for a time the scenario did not set, `<FREE>` for free space, and
/// long content by its length, as the golden records them.
fn mask(value: &Js, root: &str, times: &[String]) -> Js {
    match value {
        Js::Str(s) if s.contains(root) => Js::Str(s.replace(root, "<ROOT>").replace('\\', "/")),
        Js::Arr(items) => Js::Arr(items.iter().map(|v| mask(v, root, times)).collect()),
        Js::Obj(entries) => Js::Obj(
            entries
                .iter()
                .map(|(key, value)| {
                    let masked = match (key.as_str(), value) {
                        ("modifiedAt", Js::Str(at)) if !times.contains(at) => Js::str("<TIME>"),
                        ("freeBytes", Js::Num(_)) => Js::str("<FREE>"),
                        ("content", Js::Str(s)) if s.len() > 9000 => {
                            Js::Str(format!("<{} characters>", s.chars().count()))
                        }
                        _ => mask(value, root, times),
                    };
                    (key.clone(), masked)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

fn snapshot(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
    for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
        let kind = entry.file_type().unwrap();
        let path = entry.path();
        let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        if kind.is_dir() {
            out.insert(format!("{name}/"), String::new());
            snapshot(root, &path, out);
        } else if kind.is_file() {
            let bytes = fs::read(&path).unwrap();
            out.insert(name, String::from_utf8_lossy(&bytes).into_owned());
        } else {
            out.insert(name, "<LINK>".into());
        }
    }
}

#[cfg(unix)]
fn link(target: &Path, at: &Path) -> bool {
    std::os::unix::fs::symlink(target, at).is_ok()
}

/// Making links needs a privilege on Windows; without it the scenario is skipped.
#[cfg(windows)]
fn link(target: &Path, at: &Path) -> bool {
    std::os::windows::fs::symlink_dir(target, at).is_ok()
}

fn seed_file(path: &Path, content: &Js) {
    let bytes = match content {
        Js::Str(text) => text.clone().into_bytes(),
        other => match other.get("base64") {
            Some(data) => {
                base64::engine::general_purpose::STANDARD.decode(data.js_string()).unwrap()
            }
            None => {
                other.prop("repeat").js_string().repeat(other.prop("count").to_number() as usize)
            }
            .into_bytes(),
        },
    };
    fs::write(path, bytes).unwrap();
}

/// Runs one op as the wrapper would.
fn run(root: &Path, op: &Js, today: &Js) -> Outcome {
    let prop = |key: &str| op.prop(key).js_string();
    let place = |parts: &[&str]| {
        parts.iter().fold(root.to_path_buf(), |p, part| p.join(part)).to_string_lossy().into_owned()
    };
    match prop("api").as_str() {
        "files" if prop("op") == "write" => {
            let data = match op.get("bytes") {
                Some(count) => vec![0; count.to_number() as usize],
                None => prop("text").into_bytes(),
            };
            project_files::write(&place(&["files"]), &prop("path"), &data)
        }
        "files" => project_files::run(&place(&["files"]), op),
        "text" => my_work::run(&op.spread(vec![("today", today.clone())])),
        "notes" => my_work::run_on_disk(
            &place(&["repos", "my_work", "notes"]),
            &op.spread(vec![("today", today.clone())]),
        ),
        "seed" => my_work::seed_default_notes(&prop("root")).map(Js::Bool),
        "browse" => {
            // The drives and WSL home beside it are this machine's own.
            server_fs::browse_for_picker(&prop("dir"), op.prop("showHidden").truthy(), None).map(
                |mut found| {
                    found.remove("drives");
                    found.remove("browseRoots");
                    found
                },
            )
        }
        "read" => server_fs::read(&prop("path")),
        "discover" => {
            let registered: Vec<String> =
                items(&op.prop("registered")).iter().map(Js::js_string).collect();
            server_fs::discover_repos(&prop("dir"), &registered)
        }
        "hasGit" => Ok(Js::Bool(server_fs::has_git_directory(&prop("dir")))),
        "contentType" => Ok(Js::str(project_files::content_type(&prop("file")))),
        other => panic!("unknown api {other}"),
    }
}

fn replay(scenario: &Js) {
    if cfg!(windows) && scenario.prop("posix").truthy() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let real = fs::canonicalize(dir.path()).unwrap().to_string_lossy().into_owned();
    let real = real.strip_prefix(r"\\?\").unwrap_or(&real).to_owned();
    let root = Path::new(&real);
    for (name, body) in scenario.prop("files").spread_entries() {
        let path = root.join(&name);
        if name.ends_with('/') {
            fs::create_dir_all(&path).unwrap();
        } else {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            seed_file(&path, &body);
        }
    }
    for (name, target) in scenario.prop("links").spread_entries() {
        if !link(&root.join(target.js_string()), &root.join(name)) {
            return;
        }
    }
    let mut times = Vec::new();
    for (name, ms) in scenario.prop("times").spread_entries() {
        let ms = ms.to_number() as u64;
        let file = fs::File::options().write(true).open(root.join(name)).unwrap();
        file.set_modified(UNIX_EPOCH + Duration::from_millis(ms)).unwrap();
        times.push(coc_native_core::providers::util::iso_from_millis(ms as i64));
    }
    let name = scenario.prop("name").js_string();
    let mut before = BTreeMap::new();
    snapshot(root, root, &mut before);
    for (at, step) in items(&scenario.prop("ops")).iter().enumerate() {
        let label = format!("{name}, op {at}: {}", text(&step.prop("op")));
        let op = map_strings(&step.prop("op"), &|s| s.replace("<ROOT>", &real));
        let (result, error) = match run(root, &op, &scenario.prop("today")) {
            Ok(value) => (value, Js::Undef),
            Err(error) => {
                let mut error = error.to_js();
                error.remove("kind");
                (Js::Undef, error)
            }
        };
        assert_eq!(text(&mask(&error, &real, &times)), text(&step.prop("error")), "{label}");
        assert_eq!(text(&mask(&result, &real, &times)), text(&step.prop("result")), "{label}");

        let mut after = BTreeMap::new();
        snapshot(root, root, &mut after);
        let written = after
            .iter()
            .filter(|(k, v)| before.get(*k) != Some(*v))
            .map(|(k, v)| (k.clone(), Some(v.clone())));
        let removed = before.keys().filter(|k| !after.contains_key(*k)).map(|k| (k.clone(), None));
        let changed: BTreeMap<String, Option<String>> = written.chain(removed).collect();
        let expected: BTreeMap<String, Option<String>> = step
            .prop("changed")
            .spread_entries()
            .into_iter()
            .map(|(k, v)| (k, (v != Js::Null).then(|| v.js_string())))
            .collect();
        assert_eq!(changed, expected, "{label}");
        before = after;
    }
}

#[test]
fn folders_and_notes_change_as_the_typescript_changed_them() {
    let golden = Js::parse(include_str!("fixtures/workspaces/golden.json")).unwrap();
    let scenarios = items(&golden.prop("scenarios"));
    assert!(scenarios.len() >= 15);
    scenarios.iter().for_each(replay);
}
