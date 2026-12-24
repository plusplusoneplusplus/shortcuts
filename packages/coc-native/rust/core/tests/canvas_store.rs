//! Replays `fixtures/canvas_store/golden.json`, recorded from coc's
//! pre-port canvas persistence (see `generate-golden.cjs`): the id and path
//! rules, Excalidraw normalization, Kusto state parsing, and store scenarios
//! run step by step against a fresh data directory, comparing every result,
//! every corruption report and the files on disk, key order included.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use coc_native_core::canvas::excalidraw::normalise_excalidraw_scene;
use coc_native_core::canvas::ids::{
    canvas_id_slug, has_encoded_path_escape, is_safe_canvas_file_path, is_valid_canvas_id,
    normalize_canvas_language,
};
use coc_native_core::canvas::js;
use coc_native_core::canvas::kusto::{create_empty_kusto_state, parse_kusto_state};
use coc_native_core::canvas::{read_version_meta, CanvasStore, Report};
use coc_native_core::store::task_group_domain::now_iso;
use coc_native_core::transcripts::json::Json;
use regex::Regex;

fn golden() -> Json {
    let text = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/canvas_store/golden.json"),
    )
    .expect("golden");
    js::parse(&text).expect("golden parses")
}

fn arr(value: &Json) -> &[Json] {
    value.as_array().expect("array")
}

fn s(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn get<'a>(value: &'a Json, key: &str) -> &'a Json {
    value.get(key).unwrap_or(&Json::Null)
}

fn text(value: &Json, key: &str) -> String {
    get(value, key).as_str().unwrap_or_default().to_owned()
}

#[test]
fn pure_rules_match() {
    let g = golden();
    for row in arr(get(&g, "isValidCanvasId")) {
        let row = arr(row);
        assert_eq!(
            Json::Bool(is_valid_canvas_id(row[0].as_str().unwrap())),
            row[1],
            "{:?}",
            row[0]
        );
    }
    for row in arr(get(&g, "normalizeCanvasLanguage")) {
        let row = arr(row);
        let out = normalize_canvas_language(row[0].as_str().unwrap())
            .map(Json::Str)
            .unwrap_or(Json::Null);
        assert_eq!(out, row[1], "{:?}", row[0]);
    }
    for row in arr(get(&g, "generateCanvasIdPrefix")) {
        let row = arr(row);
        let slug = canvas_id_slug(row[0].as_str().unwrap());
        let prefix = if slug.is_empty() { "canvas-".to_owned() } else { format!("{slug}-") };
        assert_eq!(s(&prefix), row[1], "{:?}", row[0]);
    }
    for row in arr(get(&g, "hasEncodedPathEscape")) {
        let row = arr(row);
        assert_eq!(
            Json::Bool(has_encoded_path_escape(row[0].as_str().unwrap())),
            row[1],
            "{:?}",
            row[0]
        );
    }
    for row in arr(get(&g, "isSafeCanvasFilePath")) {
        let row = arr(row);
        assert_eq!(
            Json::Bool(is_safe_canvas_file_path(row[0].as_str().unwrap())),
            row[1],
            "{:?}",
            row[0]
        );
    }
}

#[test]
fn excalidraw_scenes_match() {
    let g = golden();
    for case in arr(get(&g, "normaliseExcalidrawScene")) {
        let result = match case.get("raw") {
            Some(Json::Str(raw)) => normalise_excalidraw_scene(raw, true),
            _ => normalise_excalidraw_scene(&get(case, "object").stringify(), false),
        };
        let expected = get(case, "result");
        match result {
            Ok(content) => {
                assert_eq!(Some(&s(&content)), expected.get("content"), "{case:?}");
                assert_eq!(js::parse(&content).as_ref(), expected.get("scene"));
            }
            Err(error) => assert_eq!(Some(&s(error)), expected.get("error"), "{case:?}"),
        }
    }
}

#[test]
fn kusto_states_match() {
    let g = golden();
    for case in arr(get(&g, "parseKustoState")) {
        let content = get(case, "content").as_str();
        assert_eq!(&parse_kusto_state(content), get(case, "state"), "{content:?}");
    }
    for case in arr(get(&g, "createEmptyKustoState")) {
        assert_eq!(&create_empty_kusto_state(get(case, "seed")), get(case, "state"));
    }
}

struct Normalizer {
    data: String,
    tmp: Regex,
    generated: Regex,
    iso: Regex,
}

impl Normalizer {
    fn string(&self, value: &str) -> String {
        let out = value.replace(&self.data, "<data>").replace('\\', "/");
        let out = self.tmp.replace_all(&out, "${1}<rand>").into_owned();
        let out = self.generated.replace_all(&out, "${1}<rand>").into_owned();
        self.iso
            .replace_all(&out, |c: &regex::Captures| {
                if c[1].parse::<u32>().unwrap() >= 2025 {
                    "<now>".to_owned()
                } else {
                    c[0].to_owned()
                }
            })
            .into_owned()
    }

    fn json(&self, value: Json) -> Json {
        match value {
            Json::Str(v) => Json::Str(self.string(&v)),
            Json::Arr(items) => Json::Arr(items.into_iter().map(|v| self.json(v)).collect()),
            Json::Obj(entries) => {
                Json::Obj(entries.into_iter().map(|(k, v)| (k, self.json(v))).collect())
            }
            other => other,
        }
    }
}

fn report_json(report: &Report) -> Json {
    let mut out = Json::Obj(vec![
        ("workspaceId".into(), s(&report.workspace_id)),
        ("role".into(), s(report.role)),
        ("errorClass".into(), s(report.error_class)),
    ]);
    if let Some(id) = &report.canvas_id {
        js::set(&mut out, "canvasId", s(id));
    }
    if let Some(file) = &report.file {
        js::set(&mut out, "file", s(file));
    }
    if let Some(code) = &report.error_code {
        js::set(&mut out, "errorCode", s(code));
    }
    out
}

fn tree(dir: &Path, prefix: &str, out: &mut Vec<Json>) {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    for name in names {
        let full = dir.join(&name);
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let meta = fs::symlink_metadata(&full).unwrap();
        if meta.file_type().is_symlink() {
            out.push(Json::Arr(vec![s(&rel), s("<link>")]));
        } else if meta.is_dir() {
            out.push(Json::Arr(vec![s(&format!("{rel}/")), Json::Null]));
            tree(&full, &rel, out);
        } else {
            let content = String::from_utf8_lossy(&fs::read(&full).unwrap()).into_owned();
            out.push(Json::Arr(vec![s(&rel), s(&content)]));
        }
    }
}

fn opt(value: Option<Json>) -> Json {
    value.unwrap_or(Json::Null)
}

fn process(step: &Json) -> Option<String> {
    step.get("processId").and_then(Json::as_str).map(str::to_owned)
}

/// One step's `{ value | error, seen }`.
fn run_step(store: &CanvasStore, data: &Path, step: &Json) -> Vec<(String, Json)> {
    // The golden stores staging suffixes as `<rand>`, which Windows refuses
    // in file names; write a fixed hex suffix the normaliser maps back.
    let abs = |rel: &str| {
        rel.replace("<rand>", "0badc0de")
            .split('/')
            .fold(data.to_path_buf(), |p, part| p.join(part))
    };
    let ws = text(step, "ws");
    let id = text(step, "id");
    let value = |v: Json| vec![("value".to_owned(), v)];
    let failure = |m: String| vec![("error".to_owned(), s(&m))];
    match text(step, "op").as_str() {
        "create" => match store.create_canvas(get(step, "input"), &now_iso()) {
            Ok(record) => value(record),
            Err(e) => failure(e.message),
        },
        "update" => match store.update_canvas(&ws, &id, get(step, "input"), &now_iso()) {
            Ok(result) => value(result.to_json()),
            Err(e) => failure(e.message),
        },
        "get" => value(opt(store.get_canvas(&ws, &id).unwrap())),
        "list" => value(Json::Arr(store.list_canvases(&ws, process(step).as_deref()).unwrap())),
        "listArtifacts" => {
            value(Json::Arr(store.list_artifacts(&ws, process(step).as_deref()).unwrap()))
        }
        "listArtifactsAsync" => value(Json::Arr(
            store.list_artifacts_unrepaired(&ws, process(step).as_deref()).unwrap(),
        )),
        "versions" => value(Json::Arr(store.list_versions(&ws, &id).unwrap())),
        "version" => {
            value(opt(store.get_version(&ws, &id, js::to_number(step.get("revision"))).unwrap()))
        }
        "comments" => value(opt(store.read_comments(&ws, &id).unwrap().map(Json::Arr))),
        "setComments" => {
            let mut seen = Json::Null;
            let next = get(step, "comments").clone();
            let result = store
                .update_comments::<coc_native_core::canvas::fsx::Failure>(&ws, &id, |comments| {
                    seen = Json::Arr(comments.clone());
                    Ok(match next {
                        Json::Null => None,
                        Json::Str(_) => Some(Json::Arr(comments)),
                        other => Some(other),
                    })
                })
                .unwrap();
            vec![("value".into(), Json::Bool(result)), ("seen".into(), seen)]
        }
        "delete" => match store.delete_canvas(&ws, &id) {
            Ok(()) => value(Json::Null),
            Err(e) => failure(e.message),
        },
        "move" => {
            let ids: HashSet<String> = arr(get(step, "processIds"))
                .iter()
                .map(|p| p.as_str().unwrap().to_owned())
                .collect();
            match store.move_process_records(&text(step, "from"), &text(step, "to"), &ids) {
                Ok(n) => value(Json::Num(n as f64)),
                Err(e) => failure(e.message),
            }
        }
        "find" => {
            value(Json::Arr(store.find_workspace_ids(&id).unwrap().iter().map(|w| s(w)).collect()))
        }
        "write" => {
            let path = abs(&text(step, "path"));
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text(step, "content")).unwrap();
            vec![]
        }
        "mkdir" => {
            fs::create_dir_all(abs(&text(step, "path"))).unwrap();
            vec![]
        }
        "rm" => {
            let path = abs(&text(step, "path"));
            match fs::symlink_metadata(&path) {
                Ok(m) if m.is_dir() => fs::remove_dir_all(path).unwrap(),
                Ok(_) => fs::remove_file(path).unwrap(),
                Err(_) => {}
            }
            vec![]
        }
        "rename" => {
            fs::rename(abs(&text(step, "from")), abs(&text(step, "path"))).unwrap();
            vec![]
        }
        "symlink" => {
            let target = abs(&text(step, "target"));
            let link = abs(&text(step, "path"));
            fs::create_dir_all(&target).unwrap();
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&target, &link).unwrap();
                vec![]
            }
            #[cfg(not(unix))]
            unreachable!("symlink scenarios are unix-only: {target:?} {link:?}")
        }
        "tree" => {
            let mut out = Vec::new();
            tree(data, "", &mut out);
            value(Json::Arr(out))
        }
        "versionMeta" => {
            let file = data.join(format!("{}.json", js::to_js_string(get(step, "index"))));
            fs::write(&file, text(step, "content")).unwrap();
            match read_version_meta(&file.to_string_lossy()) {
                Ok(v) => value(v),
                Err(e) => failure(e.class.to_owned()),
            }
        }
        other => panic!("unknown op {other}"),
    }
}

/// The real path of a temp root, without Windows' `\\?\` prefix.
fn canonical(path: &Path) -> std::path::PathBuf {
    let real = fs::canonicalize(path).unwrap().to_string_lossy().into_owned();
    std::path::PathBuf::from(real.strip_prefix(r"\\?\").unwrap_or(&real))
}

#[test]
fn store_scenarios_match() {
    let g = golden();
    let tmp = Regex::new(r"(\.tmp-[^'/]*-)[0-9a-f]{8}").unwrap();
    let generated = Regex::new(r"(generated-title-)[0-9a-f]{6}").unwrap();
    let iso = Regex::new(r"\b(20[2-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\b").unwrap();
    for scenario in arr(get(&g, "scenarios")) {
        let name = text(scenario, "name");
        if scenario.get("unixOnly").is_some() && !cfg!(unix) {
            continue;
        }
        let temp = tempfile::tempdir().unwrap();
        let data = canonical(temp.path());
        let data_text = data.to_string_lossy().into_owned();
        let normalizer = Normalizer {
            data: data_text.clone(),
            tmp: tmp.clone(),
            generated: generated.clone(),
            iso: iso.clone(),
        };
        let store = CanvasStore::new(&data_text);
        for (index, step) in arr(get(scenario, "steps")).iter().enumerate() {
            let result = run_step(&store, &data, step);
            let reports: Vec<Json> = store.take_reports().iter().map(report_json).collect();
            let label = format!(
                "{name} step {index} {}",
                step.stringify().chars().take(200).collect::<String>()
            );
            if step.get("quiet").is_some() {
                assert!(result.iter().all(|(k, _)| k != "error"), "{label}: {result:?}");
                assert!(reports.is_empty(), "{label}: {reports:?}");
                continue;
            }
            for (key, actual) in result {
                assert_eq!(normalizer.json(actual), *get(step, &key), "{label}: {key}");
            }
            assert_eq!(
                normalizer.json(Json::Arr(reports)),
                *get(step, "reports"),
                "{label}: reports"
            );
        }
    }
}

#[test]
fn write_queue_serializes_and_degrades() {
    use coc_native_core::canvas::lock::{WriteQueue, LOCK_WAIT_TIMEOUT};
    use std::time::{Duration, Instant, SystemTime};
    let temp = tempfile::tempdir().unwrap();
    let locks = temp.path().join("locks").to_string_lossy().into_owned();
    let queue = WriteQueue::default();
    let lock = Path::new(&locks).join("c.lock");

    // Held for the section, released after, also when the section panics.
    queue.run_exclusive(&locks, "ws", "c", || {
        assert!(lock.is_dir());
        assert!(queue.is_held("ws", "c"));
        // A nested section on the same record runs inline.
        queue.run_exclusive(&locks, "ws", "c", || assert!(lock.is_dir()));
        // Other records lock independently.
        queue.run_exclusive(&locks, "ws", "d", || {
            assert!(Path::new(&locks).join("d.lock").is_dir())
        });
    });
    assert!(!lock.exists());
    assert!(!queue.is_held("ws", "c"));
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        queue.run_exclusive(&locks, "ws", "c", || panic!("boom"));
    }));
    assert!(caught.is_err());
    assert!(!lock.exists());

    // A lock another holder never releases: wait, then proceed anyway.
    fs::create_dir_all(&lock).unwrap();
    let started = Instant::now();
    queue.run_exclusive(&locks, "ws", "c", || {});
    assert!(started.elapsed() >= LOCK_WAIT_TIMEOUT - Duration::from_millis(50));
    assert!(lock.is_dir(), "a lock this store did not take stays");

    // A stale lock is taken over at once.
    let old = SystemTime::now() - Duration::from_secs(60);
    // Windows opens a directory only with FILE_FLAG_BACKUP_SEMANTICS, and
    // needs write access to change its times.
    #[cfg(windows)]
    let dir = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().write(true).custom_flags(0x0200_0000).open(&lock)
    };
    #[cfg(not(windows))]
    let dir = fs::File::open(&lock);
    if let Ok(dir) = dir {
        dir.set_modified(old).ok();
    }
    if fs::metadata(&lock).unwrap().modified().unwrap() <= old + Duration::from_secs(1) {
        let started = Instant::now();
        queue.run_exclusive(&locks, "ws", "c", || {});
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(!lock.exists());
    }

    // An uncreatable locks directory degrades to no lock.
    let blocked = temp.path().join("file");
    fs::write(&blocked, "x").unwrap();
    let ran = queue.run_exclusive(&blocked.join("locks").to_string_lossy(), "ws", "c", || 7);
    assert_eq!(ran, 7);
}
