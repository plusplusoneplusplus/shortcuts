//! Replays `fixtures/ralph_session_store/golden.json` (what coc's pre-port
//! TypeScript Ralph session store and `recordRalphIteration` did, files on
//! disk included) against `core::ralph::session_store`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store::{run, session_paths, StoreErrorKind};
use serde_json::{json, Value};

const WS: &str = "ws-7f3a";
const SID: &str = "ralph-1700000000000-abc";

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/ralph_session_store/golden.json")).unwrap()
}

fn temp_root() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let canonical = dunce(fs::canonicalize(dir.path()).unwrap());
    (dir, canonical)
}

/// `fs.realpathSync.native` without Windows' `\\?\` prefix.
fn dunce(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy().into_owned();
    match text.strip_prefix(r"\\?\") {
        Some(rest) => PathBuf::from(rest),
        None => path,
    }
}

fn seed(data_dir: &Path, files: &Value) {
    for file in files.as_array().unwrap() {
        let mut path = data_dir.to_path_buf();
        for seg in file["path"].as_array().unwrap() {
            path.push(seg.as_str().unwrap());
        }
        if file.get("dir").is_some() {
            fs::create_dir_all(&path).unwrap();
            continue;
        }
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        if let Some(text) = file.get("text") {
            fs::write(&path, text.as_str().unwrap()).unwrap();
        } else if let Some(hex) = file.get("bytesHex") {
            fs::write(&path, unhex(hex.as_str().unwrap())).unwrap();
        } else if let Some(spec) = file.get("generate") {
            let line = spec["line"].as_str().unwrap().as_bytes();
            let min = spec["minBytes"].as_f64().unwrap() as usize;
            let count = min.div_ceil(line.len());
            fs::write(&path, line.repeat(count)).unwrap();
        }
    }
}

fn unhex(hex: &str) -> Vec<u8> {
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

const BIG: usize = 64 * 1024;

fn snapshot(data_dir: &Path) -> BTreeMap<String, Value> {
    fn walk(dir: &Path, rel: &[String], out: &mut BTreeMap<String, Value>) {
        let mut entries: Vec<_> = fs::read_dir(dir).unwrap().map(Result::unwrap).collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().encode_utf16().collect::<Vec<_>>());
        for entry in entries {
            let mut segs = rel.to_vec();
            segs.push(entry.file_name().to_string_lossy().into_owned());
            // Not in the recording: it came with the second server process.
            if entry.file_name() == "ralph-sessions.lock" {
                continue;
            }
            if entry.file_type().unwrap().is_dir() {
                out.insert(format!("{}/", segs.join("/")), Value::Null);
                walk(&entry.path(), &segs, out);
            } else {
                let bytes = fs::read(entry.path()).unwrap();
                let value = if bytes.len() > BIG {
                    json!({
                        "bytes": bytes.len(),
                        "head": hex(&bytes[..400]),
                        "tail": hex(&bytes[bytes.len() - 400..]),
                    })
                } else {
                    match String::from_utf8(bytes.clone()) {
                        Ok(text) => Value::String(text),
                        Err(_) => json!({ "hex": hex(&bytes) }),
                    }
                };
                out.insert(segs.join("/"), value);
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(data_dir, &[], &mut out);
    out
}

/// Numbers as `f64`, so `2` and `2.0` compare equal.
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

/// An op as recorded: JSON text, so its key order survives.
fn op_js(op: &Value) -> Js {
    let text = match op {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let mut js = Js::parse_with_undefined(&text).unwrap();
    if js.prop("ws").is_nullish() {
        js.set("ws", Js::str(WS));
    }
    if js.prop("sid").is_nullish() {
        js.set("sid", Js::str(SID));
    }
    js
}

fn call(data_dir: &str, op: Js, now: &str) -> Result<Js, Value> {
    run(data_dir, &op, now).map_err(|err| {
        let mut out = json!({
            "name": if err.kind == StoreErrorKind::Type { "TypeError" } else { "Error" },
            "message": err.message.replace(data_dir, "<DATA>").replace('\\', "/"),
        });
        match err.kind {
            StoreErrorKind::Status(code) => out["statusCode"] = json!(code),
            StoreErrorKind::Fs(code) => out["code"] = json!(code),
            _ => {}
        }
        out
    })
}

fn with(mut op: Js, entries: Vec<(&str, Js)>) -> Js {
    for (k, v) in entries {
        op.set(k, v);
    }
    op
}

/// The TypeScript helpers the golden drove that stay host-side: the
/// `updateSessionRecord` mutators and `recordRalphIteration`'s glue.
fn run_case(data_dir: &str, op: Js, now: &str, heads: &Value) -> Result<Js, Value> {
    let name = op.prop("op").js_string();
    let ws = op.prop("ws");
    let sid = op.prop("sid");
    match name.as_str() {
        "updateSessionRecord" => {
            let rec = call(
                data_dir,
                with(
                    op.clone(),
                    vec![("op", Js::str("readSessionRecord")), ("ensureDir", Js::Bool(true))],
                ),
                now,
            )?;
            let next = if op.prop("mutator").js_string() == "replace" {
                op.prop("value")
            } else {
                let mut next =
                    Js::Obj(if rec.is_nullish() { Vec::new() } else { rec.spread_entries() });
                for (k, v) in op.prop("patch").spread_entries() {
                    next.set(&k, v);
                }
                next
            };
            call(
                data_dir,
                with(op, vec![("op", Js::str("writeSessionRecord")), ("record", next.clone())]),
                now,
            )?;
            Ok(next)
        }
        "recordIteration" => {
            let input = op.prop("input");
            if ws.js_string().is_empty() || sid.js_string().is_empty() {
                return Ok(Js::obj(vec![("skipped", Js::Bool(true))]));
            }
            let now_iso = match input.prop("nowIso") {
                Js::Undef => Js::str(now),
                other => other,
            };
            let mut ai_wrote = false;
            if let Js::Num(start) = input.prop("iterationStartMs") {
                ai_wrote = call(
                    data_dir,
                    with(
                        op.clone(),
                        vec![
                            ("op", Js::str("progressMtimeAfter")),
                            ("thresholdMs", Js::Num(start)),
                        ],
                    ),
                    now,
                )?
                .truthy();
            }
            if !ai_wrote {
                let body = input.prop("progressBody");
                let body =
                    if body.truthy() { body } else { Js::str("(no RALPH_PROGRESS body provided)") };
                let section = Js::obj(vec![
                    ("iteration", input.prop("iteration")),
                    ("signal", input.prop("signal")),
                    ("timestamp", now_iso.clone()),
                    ("body", body),
                ]);
                call(
                    data_dir,
                    with(
                        op.clone(),
                        vec![("op", Js::str("appendProgressSection")), ("section", section)],
                    ),
                    now,
                )?;
            }
            let rec =
                call(data_dir, with(op.clone(), vec![("op", Js::str("readSessionRecord"))]), now)
                    .unwrap_or(Js::Null);
            let cwd = rec.prop("worktree").prop("path").js_string();
            let mut outcome = with(input.clone(), vec![("nowIso", now_iso)]);
            if let Some(head) = heads.get(&cwd).and_then(Value::as_str) {
                outcome.set("headSha", Js::str(head));
            }
            let record = call(
                data_dir,
                with(op, vec![("op", Js::str("recordIterationOutcome")), ("input", outcome)]),
                now,
            )?;
            Ok(Js::obj(vec![
                ("skipped", Js::Bool(false)),
                ("aiWroteSection", Js::Bool(ai_wrote)),
                ("record", record),
            ]))
        }
        "paths" => {
            let paths = session_paths(data_dir, &ws.js_string(), &sid.js_string());
            let rel = |p: &str| {
                let rest = p.strip_prefix(data_dir).unwrap().trim_start_matches(['/', '\\']);
                Js::Arr(rest.split(['/', '\\']).map(Js::str).collect())
            };
            Ok(Js::obj(vec![
                ("sessionDir", rel(&paths.session_dir)),
                ("progressPath", rel(&paths.progress_path)),
                ("contextPath", rel(&paths.context_path)),
                ("recordPath", rel(&paths.record_path)),
            ]))
        }
        // Returns the record it created (for the change listener); the method is void.
        "initSession" => call(data_dir, op, now).map(|_| Js::Undef),
        _ => call(data_dir, op, now),
    }
}

#[test]
fn replays_the_pre_port_session_store() {
    let golden = golden();
    let now = golden["fixedNow"].as_str().unwrap();
    let heads = &golden["heads"];
    let (_guard, root) = temp_root();
    let mut checked = 0;
    for (index, scenario) in golden["scenarios"].as_array().unwrap().iter().enumerate() {
        let name = scenario["name"].as_str().unwrap();
        let data_path = root.join(format!("s{index}"));
        fs::create_dir_all(&data_path).unwrap();
        seed(&data_path, &scenario["files"]);
        let data_dir = data_path.to_string_lossy().into_owned();
        let mut previous = snapshot(&data_path);
        for (op, expected) in
            scenario["ops"].as_array().unwrap().iter().zip(scenario["results"].as_array().unwrap())
        {
            let label = format!("{name} / {}", op.as_str().unwrap());
            match run_case(&data_dir, op_js(op), now, heads) {
                Ok(value) => {
                    if value == Js::Undef {
                        assert!(
                            expected["result"].is_null(),
                            "{label}: expected {}",
                            expected["result"]
                        );
                    } else {
                        assert_eq!(
                            Some(value.to_json().as_str()),
                            expected["result"].as_str(),
                            "{label}"
                        );
                    }
                }
                Err(error) => {
                    let want = &expected["error"];
                    assert!(!want.is_null(), "{label}: unexpected error {error}");
                    assert_eq!(error["name"], want["name"], "{label}");
                    assert_eq!(error["statusCode"], want["statusCode"], "{label}");
                    assert_eq!(error["code"], want["code"], "{label}");
                    if want.get("code").is_none() {
                        assert_eq!(error["message"], want["message"], "{label}");
                    }
                }
            }
            let current = snapshot(&data_path);
            let mut changed = serde_json::Map::new();
            for (key, value) in &current {
                if previous.get(key) != Some(value) {
                    changed.insert(key.clone(), value.clone());
                }
            }
            let removed: Vec<Value> =
                previous.keys().filter(|k| !current.contains_key(*k)).map(|k| json!(k)).collect();
            assert_eq!(norm(&Value::Object(changed)), norm(&expected["files"]), "{label}: files");
            assert_eq!(Value::Array(removed), expected["removed"], "{label}: removed");
            previous = current;
            checked += 1;
        }
    }
    assert!(checked > 150, "replayed {checked} ops");
}

#[test]
fn concurrent_updates_keep_every_change_and_leave_no_temp_files() {
    let golden = golden();
    let count = golden["concurrent"]["count"].as_u64().unwrap() as usize;
    let (_guard, root) = temp_root();
    let data_dir = root.to_string_lossy().into_owned();
    let op = |value: Value| op_js(&value);
    run(&data_dir, &op(json!({"op": "initSession", "init": {"originalGoal": "g", "maxIterations": 3, "startedAt": "s"}})), "now").unwrap();
    std::thread::scope(|scope| {
        for i in 1..=count {
            let data_dir = data_dir.clone();
            scope.spawn(move || {
                run(&data_dir, &op_js(&json!({"op": "upsertSubmitRecord", "submitIndex": i, "partial": {"status": "queued"}})), "now").unwrap();
                run(&data_dir, &op_js(&json!({"op": "appendProgressSection", "section": {"iteration": i, "signal": "RALPH_NEXT", "timestamp": "t", "body": format!("body {i}")}})), "now").unwrap();
            });
        }
    });
    let dir = PathBuf::from(session_paths(&data_dir, WS, SID).session_dir);
    let mut files: Vec<String> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    files.sort();
    assert_eq!(json!(files), golden["concurrent"]["files"]);
    let record: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("session.json")).unwrap()).unwrap();
    let survived = record["submits"].as_array().unwrap().len();
    // The TypeScript could lose a concurrent update; the port keeps them all.
    assert!(survived as u64 >= golden["concurrent"]["submitsSurvived"].as_u64().unwrap());
    assert_eq!(survived, count);
    let progress = fs::read_to_string(dir.join("progress.md")).unwrap();
    assert_eq!(
        progress.matches("\n## Iteration ").count() as u64,
        golden["concurrent"]["progressSections"].as_u64().unwrap()
    );
}

const HOLD: &str = "COC_TEST_HOLD_RALPH_LOCK";

/// Not a test of its own: the process that
/// `a_process_that_died_with_the_lock_blocks_nothing` starts and kills.
#[test]
fn holds_the_lock_until_killed() {
    let Ok(path) = std::env::var(HOLD) else { return };
    let file = fs::File::options().write(true).open(&path).unwrap();
    file.lock().unwrap();
    fs::write(format!("{path}.held"), "").unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

#[test]
fn a_process_that_died_with_the_lock_blocks_nothing() {
    let (_guard, root) = temp_root();
    let data_dir = root.to_string_lossy().into_owned();
    let init = json!({"op": "initSession", "init": {"originalGoal": "g", "maxIterations": 3}});
    run(&data_dir, &op_js(&init), "now").unwrap();
    let lock = root.join("repos").join(WS).join("ralph-sessions.lock");
    fs::write(&lock, "left behind").unwrap();

    let mut holder = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "holds_the_lock_until_killed"])
        .env(HOLD, &lock)
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let held = PathBuf::from(format!("{}.held", lock.display()));
    let started = Instant::now();
    while !held.exists() {
        assert!(started.elapsed() < Duration::from_secs(30), "the other process has no lock");
        std::thread::sleep(Duration::from_millis(10));
    }
    let (done, saved) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let most = json!({"op": "setMaxIterations", "value": 8});
        done.send(run(&data_dir, &op_js(&most), "now").unwrap().to_json()).unwrap();
    });
    // It waits while the other process lives, and saves once that is gone.
    assert!(saved.recv_timeout(Duration::from_millis(300)).is_err());
    holder.kill().unwrap();
    holder.wait().unwrap();
    let record = saved.recv_timeout(Duration::from_secs(30)).unwrap();
    assert!(record.contains(r#""maxIterations":8"#), "{record}");
}
