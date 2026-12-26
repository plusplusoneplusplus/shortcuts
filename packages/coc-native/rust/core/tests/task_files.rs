//! Replays `fixtures/task_files/golden.json`: what coc's TypeScript tasks
//! folder answered before `task_files` replaced it. `generate-golden.cjs`
//! describes the sections.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::{Duration, UNIX_EPOCH};

use coc_base::workspace::Host;
use coc_native_core::forge_tasks::ScannedTaskFolder;
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::notes_files::{Failure, Refusal};
use coc_native_core::task_files::preview::{
    member_candidates, resolve_requested_path, MemberRoot, Preview, PreviewBody, PreviewTarget,
    PreviewWorkspace,
};
use coc_native_core::task_files::{ItemPath, TaskRepo, TaskText, WriteOutcome};
use serde_json::{json, Map, Value};

static GOLDEN: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("fixtures/task_files/golden.json")).unwrap()
});

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}"))
}

fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

#[test]
fn invalid_utf8_task_text_is_readable_but_cannot_be_saved_or_changed() {
    let world = World::new(&json!({}));
    let repo = world.repo(&json!("ws-a"));
    let path = world.at("data/repos/ws-a/tasks/one.md");
    let original = b"needle caf\xe9\n";
    fs::write(&path, original).unwrap();
    let read = repo.read("one.md", "").unwrap();
    assert!(read.invalid_utf8);
    assert_eq!(read.content, "needle caf\u{fffd}\n");
    for expected in [None, Some(read.mtime), Some(0.0)] {
        assert_eq!(
            repo.write("one.md", "replacement", expected, "").unwrap_err(),
            Failure::Refused(Refusal { status_code: 400, error: "File is not UTF-8 text".into() })
        );
        assert_eq!(fs::read(&path).unwrap(), original);
    }
    assert_eq!(
        repo.set_status("one.md", "done").unwrap_err(),
        Failure::Refused(Refusal { status_code: 400, error: "File is not UTF-8 text".into() })
    );
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn writing_a_task_folder_keeps_the_existing_refusal() {
    let world = World::new(&json!({}));
    let repo = world.repo(&json!("ws-a"));
    let expected =
        Failure::Refused(Refusal { status_code: 400, error: "Path is not a file".into() });
    assert_eq!(repo.write("feature", "text", None, "").unwrap_err(), expected);
}

fn members(v: &Value) -> Vec<MemberRoot> {
    list(v)
        .map(|m| MemberRoot {
            workspace_id: s(&m["workspaceId"]).to_owned(),
            root_path: s(&m["rootPath"]).to_owned(),
        })
        .collect()
}

/// One temp folder laid out as the recording's.
struct World {
    _temp: tempfile::TempDir,
    base: PathBuf,
}

impl World {
    fn new(case: &Value) -> World {
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().canonicalize().unwrap();
        let base = PathBuf::from(real.to_string_lossy().trim_start_matches(r"\\?\"));
        let world = World { _temp: temp, base };
        for (file, text) in GOLDEN["files"].as_object().unwrap() {
            world.put(file, s(text));
        }
        for (file, text) in case.get("extra").and_then(Value::as_object).into_iter().flatten() {
            match text["repeat"].as_u64() {
                Some(count) => world.put(file, &"x".repeat(count as usize)),
                None => world.put(file, s(text)),
            }
        }
        #[cfg(unix)]
        if case["unix"] == json!(true) {
            for (file, to) in GOLDEN["links"].as_object().unwrap() {
                std::os::unix::fs::symlink(s(to), world.at(file)).unwrap();
            }
        }
        world
    }

    fn at(&self, path: &str) -> PathBuf {
        path.split('/').fold(self.base.clone(), |dir, part| dir.join(part))
    }

    fn path(&self, path: &str) -> String {
        self.at(path).to_string_lossy().into_owned()
    }

    fn put(&self, file: &str, text: &str) {
        let path = self.at(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let base = self.base.to_string_lossy();
        let base = if file.ends_with(".json") { base.replace('\\', "\\\\") } else { base.into() };
        fs::write(&path, text.replace("<base>", &base)).unwrap();
        let mtime = Duration::from_millis(GOLDEN["mtime"].as_u64().unwrap());
        let open = fs::File::options().write(true).open(&path).unwrap();
        open.set_modified(UNIX_EPOCH + mtime).unwrap();
    }

    fn real(&self, v: &Value) -> String {
        s(v).replace("<base>", &self.base.to_string_lossy())
    }

    /// `<base>` for the temp folder (its separators as `/`), `<now>` for a
    /// collision's timestamp.
    fn scrub(&self, text: &str) -> String {
        let base = self.base.to_string_lossy();
        let escaped = base.replace('\\', "\\\\");
        let mut pieces = text.split(base.as_ref()).flat_map(|t| t.split(&escaped));
        let mut out = pieces.next().unwrap().to_owned();
        for piece in pieces {
            let end = piece.find(['\'', '"', ',', '\n']).unwrap_or(piece.len());
            let path = piece[..end].replace("\\\\", "/").replace('\\', "/");
            out.push_str(&format!("<base>{path}{}", &piece[end..]));
        }
        without_timestamp(&out)
    }

    fn repo(&self, id: &Value) -> TaskRepo {
        TaskRepo::new(
            self.path("data"),
            s(id).to_owned(),
            self.path(s(&GOLDEN["workspaces"][s(id)]["rootPath"])),
            self.trusted(),
        )
    }

    fn trusted(&self) -> Vec<String> {
        vec![self.path("home/.copilot"), self.path("tmp")]
    }

    fn snapshot(&self, dir: &Path, into: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(dir).unwrap().map(Result::unwrap) {
            let full = self.scrub(&entry.path().to_string_lossy());
            let name = full.strip_prefix("<base>/").unwrap();
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                into.insert(format!("{name}/"), String::new());
                self.snapshot(&entry.path(), into);
            } else if kind.is_symlink() {
                let to = fs::read_link(entry.path()).unwrap();
                into.insert(name.to_owned(), format!("-> {}", to.display()));
            } else {
                let text = String::from_utf8(fs::read(entry.path()).unwrap()).unwrap();
                into.insert(name.to_owned(), self.scrub(&text));
            }
        }
    }

    fn files(&self) -> BTreeMap<String, String> {
        let mut into = BTreeMap::new();
        self.snapshot(&self.base, &mut into);
        into
    }

    /// The recorded fields of a result: `value`, or `error` and `status`.
    fn answer(&self, result: Result<Value, Failure>) -> Map<String, Value> {
        let answer = match result {
            Ok(value) => json!({ "value": value }),
            Err(Failure::Refused(Refusal { error, status_code })) => {
                json!({ "error": self.scrub(&error), "status": status_code })
            }
            Err(Failure::Io(message)) => json!({ "failed": self.scrub(&message) }),
        };
        answer.as_object().unwrap().clone()
    }
}

fn without_timestamp(text: &str) -> String {
    static STAMP: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"-\d{13}\b").unwrap());
    STAMP.replace_all(text, "-<now>").into_owned()
}

/// A relative result path, as recorded on Linux.
fn relative(path: &str) -> String {
    without_timestamp(&path.replace('\\', "/"))
}

fn shape(world: &World, f: &ScannedTaskFolder) -> Value {
    let grouped = f.document_groups.iter().flat_map(|g| &g.documents);
    let files =
        f.single_documents.iter().chain(grouped).chain(f.context_documents.iter().flatten());
    let base_name = world.base.file_name().unwrap().to_string_lossy();
    json!({
        "name": f.name.replace('\\', "/").replace(base_name.as_ref(), "<base>"),
        "folderPath": world.scrub(&f.folder_path),
        "relativePath": f.relative_path,
        "isArchived": f.is_archived,
        "taskRootPath": f.task_root_path.as_deref().map(|p| world.scrub(p)),
        "files": files.map(|d| &d.file_name).collect::<Vec<_>>(),
        "children": f.children.iter().map(|c| shape(world, c)).collect::<Vec<_>>(),
    })
}

fn item(item: ItemPath) -> Value {
    json!({ "path": relative(&item.path), "name": without_timestamp(&item.name) })
}

fn run_op(world: &World, op: &str, args: &Value) -> Map<String, Value> {
    let repo = world.repo(&args[0]);
    let arg = |i: usize| args[i].as_str().map(|_| world.real(&args[i])).unwrap_or_default();
    let result = match op {
        "tree" => Ok(shape(world, &repo.tree())),
        "rootPath" => repo.named_root(&arg(1)).map(|p| json!(world.scrub(&p))),
        "read" => repo.read(&arg(1), &arg(2)).map(
            |TaskText { content, mtime, .. }| json!({ "content": content, "mtime": mtime as i64 }),
        ),
        "write" => match repo.write(&arg(1), &arg(2), args[3].as_f64(), &arg(4)) {
            Ok(WriteOutcome::Written(_)) => Ok(json!({ "mtime": "number" })),
            Ok(WriteOutcome::Conflict(now)) => {
                let conflict = json!({
                    "error": "the file changed since it was read", "status": 409,
                    "mtime": now.mtime as i64, "content": now.content,
                });
                return conflict.as_object().unwrap().clone();
            }
            Err(e) => Err(e),
        },
        "createFolder" => repo.create_folder(&arg(1), &arg(2)).map(item),
        "createTask" => {
            repo.create_task(&arg(1), &arg(2), args.get(3).map(|_| arg(3)).as_deref()).map(item)
        }
        "rename" => repo.rename(&arg(1), &arg(2)).map(item),
        "setStatus" => repo.set_status(&arg(1), &arg(2)).map(|()| Value::Null),
        "remove" => repo.remove(&arg(1), &arg(2)).map(|()| Value::Null),
        "move" => {
            let other = args.get(3).filter(|id| **id != args[0]).map(|id| world.repo(id));
            repo.move_item(&arg(1), &arg(2), other.as_ref()).map(item)
        }
        "archive" => repo
            .archive(&arg(1), args[2].as_bool().unwrap(), &arg(3))
            .map(|path| json!({ "path": relative(&path) })),
        "settings" => {
            let settings = repo.settings();
            Ok(json!({
                "folderPaths": settings.folder_paths.iter().map(|p| world.scrub(p)).collect::<Vec<_>>(),
                "hasDefaultFolderPaths": settings.is_default,
                "taskRootPath": world.scrub(&settings.task_root_path),
            }))
        }
        "setFolderPaths" => {
            let paths: Vec<String> = list(&args[1]).map(|p| world.real(p)).collect();
            repo.save_folder_paths(&paths).map(|()| {
                let saved = repo.settings().folder_paths;
                json!(saved.iter().map(|p| world.scrub(p)).collect::<Vec<_>>())
            })
        }
        other => panic!("unknown op {other}"),
    };
    world.answer(result)
}

fn recorded_here(case: &Value) -> bool {
    cfg!(unix) || case["unix"] != json!(true)
}

#[test]
fn task_file_operations_answer_and_change_the_same_files() {
    let mut failures = Vec::new();
    for case in list(&GOLDEN["ops"]).filter(|c| recorded_here(c)) {
        let world = World::new(case);
        let before = world.files();
        let mut actual = run_op(&world, s(&case["op"]), &case["args"]);
        let after = world.files();
        let mut changed = Map::new();
        for key in before.keys().chain(after.keys()) {
            if before.get(key) != after.get(key) {
                changed.insert(key.clone(), json!(after.get(key)));
            }
        }
        actual.insert("changed".into(), changed.into());

        let mut expected = case.as_object().unwrap().clone();
        for key in ["op", "args", "unix", "extra"] {
            expected.remove(key);
        }
        // The TypeScript read from any folder a caller named as the root.
        if case["args"] == json!(["ws-a", "secret.md", "<base>/outside"]) {
            expected.remove("value");
            expected.insert("error".into(), json!("Access denied: path is outside tasks folder"));
            expected.insert("status".into(), json!(403));
        }
        // An operation without an answer recorded nothing.
        if !["value", "error", "failed"].iter().any(|k| expected.contains_key(*k)) {
            expected.insert("value".into(), Value::Null);
        }
        if actual != expected {
            failures.push(format!(
                "{} {}\n  expected {}\n  actual   {}",
                case["op"],
                case["args"],
                Value::from(expected),
                Value::from(actual)
            ));
        }
    }
    assert!(failures.is_empty(), "{} cases differ:\n{}", failures.len(), failures.join("\n"));
}

// ── Previews ────────────────────────────────────────────────────────────────

fn preview_workspace(world: &World, id: &str) -> PreviewWorkspace {
    let ws = &GOLDEN["workspaces"][id];
    PreviewWorkspace {
        data_dir: world.path("data"),
        workspace_id: id.to_owned(),
        root_path: world.path(s(&ws["rootPath"])),
        is_project: id.starts_with("group-"),
        members: list(&ws["members"])
            .map(|m| MemberRoot {
                workspace_id: s(&m[0]).to_owned(),
                root_path: world.path(s(&m[1])),
            })
            .collect(),
        checkouts: list(&ws["checkouts"]).map(|c| world.path(s(c))).collect(),
        trusted_dirs: world.trusted(),
    }
}

fn preview_json(world: &World, Preview { target, name, body }: Preview) -> Value {
    let path = world.scrub(&target.resolved_path);
    let ws = target.workspace_id;
    match body {
        PreviewBody::Directory { entries, total } => json!({
            "type": "directory", "path": path, "resolvedWorkspaceId": ws, "dirName": name,
            "truncated": total > entries.len(), "totalEntries": total,
            "entries": entries.iter()
                .map(|(name, dir)| json!({ "name": name, "isDirectory": dir })).collect::<Vec<_>>(),
        }),
        PreviewBody::Image { mime_type, data } => json!({
            "type": "image", "path": path, "resolvedWorkspaceId": ws, "fileName": name,
            "mimeType": mime_type, "size": data.len(), "content": String::from_utf8(data).unwrap(),
        }),
        PreviewBody::ImageTooLarge { size } => json!({
            "type": "image-too-large", "path": path, "resolvedWorkspaceId": ws, "fileName": name,
            "size": size,
        }),
        PreviewBody::Text { lines, total_lines, truncated, language, mtime, content } => {
            let mut file = json!({
                "type": "file", "path": path, "resolvedWorkspaceId": ws, "fileName": name,
                "lines": lines, "totalLines": total_lines, "truncated": truncated,
                "language": language, "mtime": mtime as i64,
            });
            if let Some(content) = content {
                file["content"] = json!(content);
            }
            file
        }
    }
}

#[test]
fn previews_answer_the_same() {
    let plain = World::new(&json!({}));
    let linked = World::new(&json!({ "unix": true }));
    let mut failures = Vec::new();
    for case in list(&GOLDEN["previews"]).filter(|c| recorded_here(c)) {
        let own = case.get("extra").map(|_| World::new(case));
        let shared = if case["unix"] == json!(true) { &linked } else { &plain };
        let world = own.as_ref().unwrap_or(shared);
        let ws = preview_workspace(world, s(&case["args"][0]));
        let requested = world.real(&case["args"][1]);
        let result = match s(&case["op"]) {
            "preview" => {
                ws.preview(&requested, case["args"][2].as_f64()).map(|p| preview_json(world, p))
            }
            "resolve" => ws.resolve(&requested).map(|f| {
                json!({
                    "type": if f.is_dir { "directory" } else { "file" },
                    "path": world.scrub(&f.target.resolved_path),
                    "resolvedWorkspaceId": f.target.workspace_id,
                    "fileName": f.name,
                    "size": f.size,
                })
            }),
            "target" => ws.target(&requested).map(
                |PreviewTarget { resolved_path, real_path, workspace_id }| {
                    json!({
                        "resolvedPath": world.scrub(&resolved_path),
                        "realPath": world.scrub(&real_path),
                        "resolvedWorkspaceId": workspace_id,
                    })
                },
            ),
            "resolveHtml" => {
                ws.html(&requested, &world.path("home")).map(|p| json!(world.scrub(&p)))
            }
            other => panic!("unknown preview {other}"),
        };
        let mut actual = world.answer(result);
        let mut expected = case.as_object().unwrap().clone();
        for key in ["op", "args", "unix", "extra"] {
            expected.remove(key);
        }
        // A folder's own size depends on the file system.
        for answer in [&mut actual, &mut expected] {
            if let Some(value) = answer.get_mut("value").filter(|v| v["type"] == "directory") {
                value.as_object_mut().unwrap().remove("size");
            }
        }
        if actual != expected {
            failures.push(format!(
                "{} {}\n  expected {}\n  actual   {}",
                case["op"],
                case["args"],
                Value::from(expected),
                Value::from(actual)
            ));
        }
    }
    assert!(failures.is_empty(), "{} cases differ:\n{}", failures.len(), failures.join("\n"));
}

#[test]
fn requested_paths_resolve_for_both_path_flavours() {
    for case in list(&GOLDEN["requested"]) {
        let np = NodePath::new(case["win32"] == json!(true), "/cwd");
        let resolved = resolve_requested_path(np, s(&case["path"]), s(&case["root"]));
        assert_eq!(resolved, s(&case["result"]), "{case}");
    }
}

#[test]
fn project_paths_belong_to_the_member_that_contains_them() {
    for case in list(&GOLDEN["candidates"]) {
        // Recorded on Linux with `win32` paths: containment used the host's rules.
        let np = NodePath::new(true, "C:\\cwd");
        let host = Host { win32: cfg!(windows), ..Host::current() };
        let found = member_candidates(np, host, s(&case["path"]), &members(&case["roots"]));
        let expected: Vec<_> = list(&case["result"])
            .map(|r| (members(&json!([r["member"]])).remove(0), s(&r["path"]).to_owned()))
            .collect();
        assert_eq!(found, expected, "{case}");
    }
}

/// macOS's temp folder is a link (`/var` -> `/private/var`): a trusted folder
/// or repo reached through a link holds what is asked for by its real path,
/// and a link inside one still can't lead out of it.
#[cfg(unix)]
#[test]
fn roots_reached_through_a_link_hold_their_real_paths() {
    let dir = tempfile::tempdir().unwrap();
    let real = fs::canonicalize(dir.path()).unwrap();
    let (private, outside) = (real.join("private/var/T"), real.join("outside"));
    fs::create_dir_all(private.join("repo")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(private.join("tool-output.txt"), "out\n").unwrap();
    fs::write(outside.join("secret.txt"), "no\n").unwrap();
    std::os::unix::fs::symlink(real.join("private/var"), real.join("var")).unwrap();
    std::os::unix::fs::symlink(&outside, private.join("repo/away")).unwrap();
    let linked = |path: &str| real.join("var/T").join(path).to_string_lossy().into_owned();
    let workspace = PreviewWorkspace {
        data_dir: linked("data"),
        workspace_id: "ws".into(),
        root_path: linked("repo"),
        is_project: false,
        members: Vec::new(),
        checkouts: Vec::new(),
        trusted_dirs: vec![linked("")],
    };
    let in_temp = private.join("tool-output.txt").to_string_lossy().into_owned();
    let target = workspace.target(&in_temp).unwrap();
    assert_eq!(target.real_path, in_temp);
    let missing = private.join("gone.txt").to_string_lossy().into_owned();
    let gone = workspace.target(&missing).unwrap_err();
    assert!(matches!(&gone, Failure::Refused(r) if r.status_code == 404), "{gone:?}");
    let away = workspace.target("away/secret.txt").unwrap_err();
    assert!(
        matches!(&away, Failure::Refused(r) if r.error.contains("outside allowed file roots")),
        "{away:?}"
    );
    let elsewhere = outside.join("secret.txt").to_string_lossy().into_owned();
    let refused = workspace.target(&elsewhere).unwrap_err();
    assert!(matches!(&refused, Failure::Refused(r) if r.status_code == 403), "{refused:?}");
}
