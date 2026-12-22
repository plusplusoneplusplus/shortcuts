//! Replays `fixtures/terminal_sessions/golden.json` (what coc's pre-port
//! TypeScript terminal session manager and persistence answered) against
//! `terminal_sessions`, plus the destroyed-session exit fix.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use coc_native_core::terminal_sessions::{
    restart_separator, InputCheck, LoadedTerminalSession, PersistedTerminalMeta, RestartRefusal,
    Scrollback, SessionStatus, TerminalPersistence, TerminalRegistry, SCROLLBACK_MAX_BYTES,
};
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/terminal_sessions/golden.json")).unwrap()
}

/// Numbers as `f64`, so `2` and `2.0` compare equal (JSON has one number type).
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn unb64(text: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(text).unwrap()
}

/// The generator's `textSummary`.
fn summary(bytes: &[u8]) -> Value {
    if bytes.len() <= 256 {
        json!({ "base64": b64(bytes) })
    } else {
        json!({
            "length": bytes.len(),
            "head": b64(&bytes[..64]),
            "tail": b64(&bytes[bytes.len() - 64..]),
        })
    }
}

/// The generator's `chunkText`.
fn chunk_text(spec: &Value) -> String {
    match spec {
        Value::String(s) => s.clone(),
        Value::Object(o) => {
            let unit = o["repeat"].as_str().unwrap();
            let count = o["count"].as_u64().unwrap() as usize;
            let tail = o.get("tail").and_then(Value::as_str).unwrap_or("");
            format!("{}{}", unit.repeat(count), tail)
        }
        other => panic!("bad chunk spec {other}"),
    }
}

fn js_string(value: &Value) -> String {
    value.as_str().unwrap().to_owned()
}

#[test]
fn scrollback_cap_matches() {
    let g = golden();
    assert_eq!(g["scrollbackMaxBytes"].as_u64().unwrap() as usize, SCROLLBACK_MAX_BYTES);
    for case in g["scrollback"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let mut sb = Scrollback::new();
        for spec in case["chunks"].as_array().unwrap() {
            sb.append(&chunk_text(spec));
        }
        let lengths: Vec<Value> = sb.chunk_lengths().into_iter().map(|l| json!(l)).collect();
        assert_eq!(
            norm(&Value::Array(lengths)),
            norm(&case["chunkLengths"]),
            "{name}: chunk lengths"
        );
        assert_eq!(json!(sb.bytes() as f64), norm(&case["bytes"]), "{name}: bytes");
        assert_eq!(json!(sb.truncated()), case["truncated"], "{name}: truncated");
        assert_eq!(norm(&summary(&sb.concat())), norm(&case["content"]), "{name}: content");
        assert_eq!(norm(&summary(sb.text().as_bytes())), norm(&case["text"]), "{name}: text");
    }
}

#[test]
fn restart_separator_matches() {
    for case in golden()["separator"].as_array().unwrap() {
        let ms = case["ms"].as_f64().unwrap();
        assert_eq!(restart_separator(ms), js_string(&case["text"]), "{ms}");
    }
}

fn meta_from(v: &Value) -> PersistedTerminalMeta {
    PersistedTerminalMeta {
        id: js_string(&v["id"]),
        workspace_id: js_string(&v["workspaceId"]),
        shell: js_string(&v["shell"]),
        cwd: js_string(&v["cwd"]),
        title: js_string(&v["title"]),
        created_at: v["createdAt"].as_f64().unwrap(),
        last_activity: v["lastActivity"].as_f64().unwrap(),
        status: if v["status"] == "running" {
            SessionStatus::Running
        } else {
            SessionStatus::Exited
        },
        exited_at: v.get("exitedAt").and_then(Value::as_f64),
        exit_code: v.get("exitCode").and_then(Value::as_f64),
        truncated: v["truncated"].as_bool().unwrap(),
    }
}

fn meta_value(m: &PersistedTerminalMeta) -> Value {
    let mut o = Map::new();
    o.insert("id".into(), json!(m.id));
    o.insert("workspaceId".into(), json!(m.workspace_id));
    o.insert("shell".into(), json!(m.shell));
    o.insert("cwd".into(), json!(m.cwd));
    o.insert("title".into(), json!(m.title));
    o.insert("createdAt".into(), json!(m.created_at));
    o.insert("lastActivity".into(), json!(m.last_activity));
    o.insert("status".into(), json!(m.status.as_str()));
    if let Some(v) = m.exited_at {
        o.insert("exitedAt".into(), json!(v));
    }
    if let Some(v) = m.exit_code {
        o.insert("exitCode".into(), json!(v));
    }
    o.insert("truncated".into(), json!(m.truncated));
    Value::Object(o)
}

fn temp_root(tag: &str) -> PathBuf {
    let dir =
        tempfile::Builder::new().prefix(&format!("coc-terminal-{tag}-")).tempdir().unwrap().keep();
    let canonical = fs::canonicalize(&dir).unwrap();
    let text = canonical.to_string_lossy().trim_start_matches(r"\\?\").to_owned();
    PathBuf::from(text)
}

#[test]
fn meta_json_matches() {
    let root = temp_root("meta");
    let persistence = TerminalPersistence::new(root.to_string_lossy());
    for case in golden()["metaJson"].as_array().unwrap() {
        let meta = meta_from(&case["meta"]);
        assert_eq!(meta.to_json(), js_string(&case["json"]), "{}", meta.id);
        persistence.save(&meta, b"log").unwrap();
        let written =
            fs::read_to_string(persistence.meta_path(&meta.workspace_id, &meta.id)).unwrap();
        assert_eq!(written, js_string(&case["json"]));
    }
    fs::remove_dir_all(root).unwrap();
}

fn write_files(dir: &Path, files: &Map<String, Value>) {
    fs::create_dir_all(dir).unwrap();
    for (name, content) in files {
        let file = dir.join(name);
        match content {
            Value::Null => fs::create_dir(&file).unwrap(),
            Value::String(text) => fs::write(&file, text).unwrap(),
            Value::Object(o) => fs::write(&file, unb64(o["base64"].as_str().unwrap())).unwrap(),
            other => panic!("bad file content {other}"),
        }
    }
}

#[test]
fn load_matches() {
    let root = temp_root("load");
    let persistence = TerminalPersistence::new(root.to_string_lossy());
    for (index, case) in golden()["load"].as_array().unwrap().iter().enumerate() {
        let name = case["name"].as_str().unwrap();
        let ws = if let Some(files) = case["files"].as_object() {
            let ws = format!("load-{index}");
            write_files(Path::new(&persistence.dir_for(&ws)), files);
            ws
        } else {
            "never-used".to_owned()
        };
        let loaded: Vec<Value> = persistence
            .load(&ws)
            .iter()
            .map(|LoadedTerminalSession { meta, scrollback }| {
                json!({ "meta": meta_value(meta), "scrollback": b64(scrollback) })
            })
            .collect();
        assert_eq!(norm(&Value::Array(loaded)), norm(&case["result"]), "{name}");
    }
    fs::remove_dir_all(root).unwrap();
}

// ── Manager scenarios ────────────────────────────────────────────────────────

/// Drives the registry the way coc-native's TypeScript manager does, with
/// the generator's fixed clock and labels.
struct Driver {
    root: String,
    data_dir: String,
    options: Value,
    registry: TerminalRegistry,
    clock: f64,
    labels: HashMap<String, String>,
    ids: HashMap<String, String>,
}

impl Driver {
    fn registry(data_dir: &str, options: &Value) -> TerminalRegistry {
        let dir = (!options["noDataDir"].as_bool().unwrap_or(false)).then(|| data_dir.to_owned());
        let max_closed = options["maxClosedSessions"].as_u64().map(|n| n as u32);
        TerminalRegistry::new(dir, None, max_closed)
    }

    fn label(&mut self, id: &str) -> String {
        if let Some(label) = self.labels.get(id) {
            return label.clone();
        }
        let label = format!("s{}", self.labels.len());
        self.labels.insert(id.to_owned(), label.clone());
        self.ids.insert(label.clone(), id.to_owned());
        label
    }

    fn id(&self, label: &str) -> String {
        self.ids.get(label).cloned().unwrap_or_else(|| label.to_owned())
    }

    fn sub(&self, s: &str) -> String {
        s.replace("<ROOT>", &self.root)
    }

    fn unsub(&self, s: &str) -> String {
        let escaped = serde_json::to_string(&self.root).unwrap();
        s.replace(&escaped[1..escaped.len() - 1], "<ROOT>").replace(&self.root, "<ROOT>")
    }

    fn relabel(&self, s: &str) -> String {
        let mut out = s.to_owned();
        for (id, label) in &self.labels {
            out = out.replace(id, label);
        }
        out
    }

    fn files(&self) -> Value {
        let mut out = Map::new();
        let repos = Path::new(&self.data_dir).join("repos");
        let Ok(workspaces) = fs::read_dir(&repos) else {
            return Value::Object(out);
        };
        for ws in workspaces {
            let ws = ws.unwrap().file_name().to_string_lossy().into_owned();
            let dir = repos.join(&ws).join("terminals");
            let Ok(entries) = fs::read_dir(&dir) else { continue };
            for entry in entries {
                let name = entry.unwrap().file_name().to_string_lossy().into_owned();
                let content = fs::read(dir.join(&name)).unwrap();
                let value = if name.ends_with(".json") {
                    json!(self.unsub(&self.relabel(&String::from_utf8(content).unwrap())))
                } else {
                    summary(&content)
                };
                out.insert(format!("{ws}/{}", self.relabel(&name)), value);
            }
        }
        Value::Object(out)
    }

    fn state(&mut self) -> Value {
        let mut sessions = Vec::new();
        for id in self.registry.ids() {
            let label = self.label(&id);
            let s = self.registry.get(&id).unwrap();
            sessions.push(json!({
                "id": label, "workspaceId": s.workspace_id, "cols": s.cols, "rows": s.rows,
                "shell": s.shell, "cwd": self.unsub(&s.cwd), "title": s.title,
                "createdAt": s.created_at, "lastActivity": s.last_activity, "status": s.status.as_str(),
                "exitedAt": s.exited_at, "exitCode": s.exit_code,
                "bufferBytes": s.scrollback.bytes(), "truncated": s.scrollback.truncated(),
                "live": s.status == SessionStatus::Running,
            }));
        }
        sessions.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
        json!({
            "sessions": sessions,
            "size": self.registry.len(),
            "liveSize": self.registry.live_count(),
            "files": self.files(),
        })
    }

    fn create(&mut self, ws: &str, cwd: &str, cols: u32, rows: u32) -> Result<Value, String> {
        if let Some(error) = self.registry.capacity_error() {
            return Err(error);
        }
        let id = self.registry.create(ws, "/bin/bash", cwd, cols, rows, self.clock).id.clone();
        Ok(json!(self.label(&id)))
    }

    fn live(&mut self, label: &str) -> Result<(), String> {
        let id = self.id(label);
        match self.registry.touch_live(&id, self.clock) {
            InputCheck::Live => Ok(()),
            InputCheck::NotFound => Err(format!("Terminal session not found: {id}")),
            InputCheck::Exited => Err(format!("Terminal session has exited: {id}")),
        }
    }

    fn step(&mut self, op: &[Value]) -> Result<Value, String> {
        let arg = |i: usize| op.get(i).cloned().unwrap_or(Value::Null);
        let text = |i: usize| op[i].as_str().unwrap().to_owned();
        match op[0].as_str().unwrap() {
            "create" => {
                let cols = arg(3).as_u64().unwrap_or(80) as u32;
                let rows = arg(4).as_u64().unwrap_or(24) as u32;
                self.create(&text(1), &self.sub(&text(2)), cols, rows)
            }
            "data" => {
                let id = self.id(&text(1));
                self.registry.record_output(&id, &chunk_text(&op[2]), self.clock);
                Ok(Value::Null)
            }
            "exit" => {
                let id = self.id(&text(1));
                self.registry.record_exit(&id, op[2].as_f64().unwrap(), self.clock);
                Ok(Value::Null)
            }
            "destroy" => Ok(json!(self.registry.destroy(&self.id(&text(1))))),
            "destroyAll" => {
                self.registry.destroy_all(self.clock);
                Ok(Value::Null)
            }
            "restart" => {
                let old = self.id(&text(1));
                let plan =
                    self.registry.plan_restart(&old, &self.sub(&text(2))).map_err(|r| match r {
                        RestartRefusal::NotFound => format!("Terminal session not found: {old}"),
                        RestartRefusal::Running => {
                            format!("Terminal session is still running: {old}")
                        }
                    })?;
                let label = self.create(&plan.workspace_id, &plan.cwd, 80, 24)?;
                let new = self.id(label.as_str().unwrap());
                assert!(self.registry.finish_restart(&old, &new, self.clock));
                Ok(json!({ "session": label, "cwdFallback": plan.cwd_fallback }))
            }
            "flush" => {
                self.registry.flush(&self.id(&text(1)));
                Ok(Value::Null)
            }
            "title" => {
                self.registry.set_title(&self.id(&text(1)), &text(2));
                Ok(Value::Null)
            }
            "input" => self.live(&text(1)).map(|()| Value::Null),
            "resize" => {
                self.live(&text(1))?;
                let id = self.id(&text(1));
                self.registry.set_size(
                    &id,
                    op[2].as_u64().unwrap() as u32,
                    op[3].as_u64().unwrap() as u32,
                );
                Ok(Value::Null)
            }
            "tick" => {
                self.clock += op[1].as_f64().unwrap();
                Ok(Value::Null)
            }
            "reopen" => {
                let mut options = self.options.clone();
                if let Some(extra) = arg(1).as_object() {
                    for (k, v) in extra {
                        options[k] = v.clone();
                    }
                }
                self.registry = Self::registry(&self.data_dir, &options);
                Ok(Value::Null)
            }
            "hydrate" => {
                self.registry.hydrate(&text(1));
                Ok(Value::Null)
            }
            "list" => {
                let ids: Vec<String> =
                    self.registry.by_workspace(&text(1)).iter().map(|s| s.id.clone()).collect();
                let mut labels: Vec<String> = ids.iter().map(|id| self.label(id)).collect();
                labels.sort();
                Ok(json!(labels))
            }
            "scrollback" => Ok(match self.registry.scrollback(&self.id(&text(1))) {
                Some((data, truncated)) => {
                    json!({ "data": summary(data.as_bytes()), "truncated": truncated })
                }
                None => Value::Null,
            }),
            "state" => Ok(self.state()),
            other => panic!("unknown op {other}"),
        }
    }
}

#[test]
fn manager_scenarios_match() {
    for scenario in golden()["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let root = temp_root("scenario");
        let root_text = root.to_string_lossy().into_owned();
        let data_dir = root.join("data").to_string_lossy().into_owned();
        let options = scenario["options"].clone();
        let mut driver = Driver {
            registry: Driver::registry(&data_dir, &options),
            root: root_text,
            data_dir,
            options,
            clock: 1_700_000_000_000.0,
            labels: HashMap::new(),
            ids: HashMap::new(),
        };
        for step in scenario["steps"].as_array().unwrap() {
            let op = step["op"].as_array().unwrap();
            match driver.step(op) {
                Ok(result) => {
                    assert!(step.get("error").is_none(), "{name}: {op:?} should fail");
                    assert_eq!(norm(&result), norm(&step["result"]), "{name}: {op:?}");
                }
                Err(message) => {
                    let message = driver.relabel(&message);
                    assert_eq!(json!(message), step["error"], "{name}: {op:?}");
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }
}

// ── Destroyed sessions ignore later exits ────────────────────────────────────

#[test]
fn exit_after_destroy_does_not_recreate_files() {
    let root = temp_root("destroy");
    let mut registry = TerminalRegistry::new(Some(root.to_string_lossy().into_owned()), None, None);
    let id = registry.create("ws-a", "/bin/bash", "/tmp", 80, 24, 1.0).id.clone();
    registry.record_output(&id, "secret\n", 2.0);
    let persistence = registry.persistence().unwrap().clone();
    assert!(Path::new(&persistence.meta_path("ws-a", &id)).exists());

    assert!(registry.destroy(&id));
    assert!(!Path::new(&persistence.meta_path("ws-a", &id)).exists());

    // The PTY's exit arrives after the kill.
    assert!(!registry.record_exit(&id, 0.0, 3.0));
    assert!(!registry.record_output(&id, "late", 3.0));
    registry.flush(&id);
    assert!(!Path::new(&persistence.meta_path("ws-a", &id)).exists());
    assert!(!Path::new(&persistence.log_path("ws-a", &id)).exists());
    assert!(registry.is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn exit_after_shutdown_keeps_the_shutdown_record() {
    let root = temp_root("shutdown");
    let mut registry = TerminalRegistry::new(Some(root.to_string_lossy().into_owned()), None, None);
    let id = registry.create("ws-a", "/bin/bash", "/tmp", 80, 24, 1.0).id.clone();
    assert_eq!(registry.destroy_all(5.0), vec![id.clone()]);
    let meta_path = registry.persistence().unwrap().meta_path("ws-a", &id);
    let before = fs::read_to_string(&meta_path).unwrap();
    assert!(before.contains("\"exitCode\": -2"));

    assert!(!registry.record_exit(&id, 0.0, 9.0));
    assert_eq!(fs::read_to_string(&meta_path).unwrap(), before);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn a_second_exit_is_ignored() {
    let mut registry = TerminalRegistry::new(None, None, None);
    let id = registry.create("ws-a", "/bin/bash", "/tmp", 80, 24, 1.0).id.clone();
    assert!(registry.record_exit(&id, 3.0, 2.0));
    assert!(!registry.record_exit(&id, 4.0, 5.0));
    let session = registry.get(&id).unwrap();
    assert_eq!((session.exit_code, session.exited_at), (Some(3.0), Some(2.0)));
}

#[test]
fn tombstone_without_exited_at_is_evicted_first() {
    let root = temp_root("legacy");
    let persistence = TerminalPersistence::new(root.to_string_lossy());
    // `load` always fills exitedAt, so a missing one only exists in memory;
    // an `exitedAt` of 0 stands in for it and sorts the same.
    for (id, exited_at) in [("old", 0.0), ("new", 50.0)] {
        let meta = PersistedTerminalMeta {
            id: id.into(),
            workspace_id: "ws".into(),
            shell: "/bin/sh".into(),
            cwd: "/".into(),
            title: String::new(),
            created_at: 1.0,
            last_activity: 1.0,
            status: SessionStatus::Exited,
            exited_at: Some(exited_at),
            exit_code: None,
            truncated: false,
        };
        persistence.save(&meta, b"").unwrap();
    }
    let mut registry =
        TerminalRegistry::new(Some(root.to_string_lossy().into_owned()), None, Some(1));
    registry.hydrate("ws");
    assert_eq!(registry.ids(), vec!["new".to_owned()]);
    assert_eq!(registry.get("new").unwrap().title, "sh");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn session_ids_are_twelve_lowercase_alphanumerics() {
    let mut registry = TerminalRegistry::new(None, Some(1000), None);
    for _ in 0..200 {
        let id = registry.create("ws", "/bin/bash", "/", 80, 24, 0.0).id.clone();
        assert_eq!(id.len(), 12);
        assert!(id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()), "{id}");
    }
    assert_eq!(registry.len(), 200);
}

#[test]
fn capacity_counts_only_live_sessions() {
    let mut registry = TerminalRegistry::new(None, Some(2), None);
    let first = registry.create("ws", "/bin/bash", "/", 80, 24, 0.0).id.clone();
    registry.create("ws", "/bin/bash", "/", 80, 24, 0.0);
    assert_eq!(
        registry.capacity_error().as_deref(),
        Some("Maximum terminal sessions (2) reached. Close a terminal before opening a new one.")
    );
    registry.record_exit(&first, 0.0, 1.0);
    assert_eq!(registry.capacity_error(), None);
}

#[test]
fn scrollback_decodes_a_character_split_across_chunks() {
    // "é" is 0xC3 0xA9; a PTY read can end between the two bytes.
    let mut sb = Scrollback::new();
    sb.rebuild(vec![vec![0xC3], vec![0xA9]]);
    assert_eq!(sb.text(), "é");
    assert_eq!(sb.chunk_lengths(), vec![1, 1]);
}
