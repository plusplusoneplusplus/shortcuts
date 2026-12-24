//! The Ralph session store (was coc `server/ralph/ralph-session-store.ts`
//! and the session-record update of `record-iteration.ts`): the file-backed
//! journal of one Ralph session under
//! `<dataDir>/repos/<workspaceId>/ralph-sessions/<sessionId>/`:
//!
//! - `progress.md`: append-only Markdown journal, capped at 10 MB (then cut
//!   to its last 500 KB under a banner);
//! - `context.md`: the agent's living context map (read only here);
//! - `session.json`: the session record, written as
//!   `JSON.stringify(record, null, 2)` through a temp file and a rename.
//!
//! Records are kept as [`Js`] trees so unknown fields, key order and the odd
//! values old files hold survive a rewrite byte for byte, and the record
//! updates follow the JavaScript the TypeScript ran (`{ ...rec }`, `+`,
//! `Math.max`, truthiness). Every operation runs through [`run`], one op per
//! call, with the clock passed in. Operations on one session hold a
//! per-session lock, so concurrent updates in this process never lose one; the
//! ones that write also hold the repo's `ralph-sessions.lock`, because Node and
//! `coc-server` are two processes.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use super::json::Js;
use super::progress::{format_human_input_section, format_progress_section, HumanInput};
use super::text::js_trim;
use crate::devtunnel::js::is_integer;
use crate::forge_skills::node_fs::{node_error, uv_code};
use crate::forge_skills::node_path;
use crate::storage_snapshot::fs::lock_file;

const SESSIONS_DIR: &str = "ralph-sessions";
const PROGRESS_FILE: &str = "progress.md";
const CONTEXT_FILE: &str = "context.md";
const RECORD_FILE: &str = "session.json";

pub const PROGRESS_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const PROGRESS_TRUNCATE_KEEP_BYTES: u64 = 500 * 1024;
/// How much of the journal's tail the idempotent markers look at.
const MARKER_TAIL_BYTES: u64 = 1024;

/// How a store operation failed; the binding tags the message with it so
/// the wrapper rethrows the error the TypeScript threw.
#[derive(Clone, Debug, PartialEq)]
pub enum StoreErrorKind {
    /// A plain `Error`.
    Plain,
    /// A `TypeError` the TypeScript hit on an odd record.
    Type,
    /// An `Error` with `statusCode` (404 / 409).
    Status(u16),
    /// A Node `fs` error with its `code` (`EISDIR`, `EACCES`, ...).
    Fs(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct StoreError {
    pub kind: StoreErrorKind,
    pub message: String,
}

impl StoreError {
    pub(crate) fn plain(message: impl Into<String>) -> Self {
        StoreError { kind: StoreErrorKind::Plain, message: message.into() }
    }

    fn type_error(message: impl Into<String>) -> Self {
        StoreError { kind: StoreErrorKind::Type, message: message.into() }
    }

    fn status(code: u16, message: impl Into<String>) -> Self {
        StoreError { kind: StoreErrorKind::Status(code), message: message.into() }
    }

    fn fs(error: &io::Error, syscall: &str, path: Option<&str>) -> Self {
        let message = node_error(error, syscall, path, None);
        let kind = match uv_code(error) {
            Some((code, _)) => StoreErrorKind::Fs(code.to_owned()),
            None => StoreErrorKind::Plain,
        };
        StoreError { kind, message }
    }

    /// Reading a directory: Node reports `EISDIR` from `read` on every OS.
    fn is_dir() -> Self {
        StoreError {
            kind: StoreErrorKind::Fs("EISDIR".into()),
            message: "EISDIR: illegal operation on a directory, read".into(),
        }
    }
}

type Result<T> = std::result::Result<T, StoreError>;

fn not_found(workspace_id: &str, session_id: &str) -> String {
    format!("Ralph session {session_id} not found in workspace {workspace_id}")
}

// ============================================================================
// Paths
// ============================================================================

/// The four paths of one session, as `path.join` builds them on this host.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionPaths {
    pub session_dir: String,
    pub progress_path: String,
    pub context_path: String,
    pub record_path: String,
}

/// `getRepoDataPath(dataDir, workspaceId, path.join('ralph-sessions', sessionId))`.
pub fn session_dir(data_dir: &str, workspace_id: &str, session_id: &str) -> String {
    let inner = node_path::join(&[SESSIONS_DIR, session_id]);
    node_path::join(&[data_dir, "repos", workspace_id, &inner])
}

pub fn session_paths(data_dir: &str, workspace_id: &str, session_id: &str) -> SessionPaths {
    let dir = session_dir(data_dir, workspace_id, session_id);
    SessionPaths {
        progress_path: node_path::join(&[&dir, PROGRESS_FILE]),
        context_path: node_path::join(&[&dir, CONTEXT_FILE]),
        record_path: node_path::join(&[&dir, RECORD_FILE]),
        session_dir: dir,
    }
}

fn sessions_root(data_dir: &str, workspace_id: &str) -> String {
    node_path::join(&[data_dir, "repos", workspace_id, SESSIONS_DIR])
}

// ============================================================================
// File helpers with Node's semantics
// ============================================================================

pub(crate) fn mkdir_p(dir: &str) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| StoreError::fs(&e, "mkdir", Some(dir)))
}

/// `fs.access(p, F_OK)`: links followed.
fn path_exists(path: &str) -> bool {
    fs::metadata(path).is_ok()
}

/// `fs.readFile(p, 'utf-8')` (lossy decoding); `None` for ENOENT.
pub(crate) fn read_text(path: &str) -> Result<Option<String>> {
    let mut file = match File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            if Path::new(path).is_dir() {
                return Err(StoreError::is_dir());
            }
            return Err(StoreError::fs(&e, "open", Some(path)));
        }
    };
    let mut bytes = Vec::new();
    if let Err(e) = file.read_to_end(&mut bytes) {
        if Path::new(path).is_dir() {
            return Err(StoreError::is_dir());
        }
        return Err(StoreError::fs(&e, "read", None));
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn append_text(path: &str, text: &str) -> Result<()> {
    let mut file = OpenOptions::new()
        .append(true)
        .create(true)
        .open(path)
        .map_err(|e| StoreError::fs(&e, "open", Some(path)))?;
    file.write_all(text.as_bytes()).map_err(|e| StoreError::fs(&e, "write", None))
}

fn write_text(path: &str, text: &str) -> Result<()> {
    fs::write(path, text).map_err(|e| StoreError::fs(&e, "open", Some(path)))
}

/// The last `max` bytes of `path`, decoded lossily.
fn read_tail(path: &str, max: u64) -> io::Result<(u64, String)> {
    let size = fs::metadata(path)?.len();
    let take = size.min(max);
    if take == 0 {
        return Ok((size, String::new()));
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(size - take))?;
    let mut bytes = vec![0u8; take as usize];
    let mut filled = 0;
    while filled < bytes.len() {
        let n = file.read(&mut bytes[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    bytes.truncate(filled);
    Ok((size, String::from_utf8_lossy(&bytes).into_owned()))
}

/// Appends `marker` unless the journal's last 1 KB already holds `needle`.
fn append_unless_tail_has(path: &str, needle: &str, marker: &str) -> Result<()> {
    if let Ok((_, tail)) = read_tail(path, MARKER_TAIL_BYTES) {
        if tail.contains(needle) {
            return Ok(());
        }
    }
    append_text(path, marker)
}

/// A temp-name suffix like `Math.random().toString(36).slice(2, 8)`.
fn random_suffix() -> String {
    use std::hash::{BuildHasher, Hasher};
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let mut n = hasher.finish();
    let mut out = String::new();
    for _ in 0..6 {
        out.push(char::from_digit((n % 36) as u32, 36).unwrap_or('0'));
        n /= 36;
    }
    out
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// Write-temp + rename, the temp file removed if the rename fails.
fn atomic_write_json(path: &str, value: &Js) -> Result<()> {
    let Some(json) = value.to_pretty_json() else {
        return Err(StoreError::type_error(
            "The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined",
        ));
    };
    if let Some(dir) = Path::new(path).parent().and_then(Path::to_str) {
        mkdir_p(dir)?;
    }
    let tmp = format!("{path}.tmp-{}-{}-{}", std::process::id(), now_ms(), random_suffix());
    write_text(&tmp, &json)?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(StoreError::fs(&e, "rename", Some(&tmp)));
    }
    Ok(())
}

/// If `progress.md` grew past 10 MB, keep its last 500 KB under a banner.
fn enforce_size_cap(path: &str) -> Result<()> {
    let Ok(meta) = fs::metadata(path) else {
        return Ok(());
    };
    if meta.len() <= PROGRESS_MAX_BYTES {
        return Ok(());
    }
    let (size, tail) = read_tail(path, PROGRESS_TRUNCATE_KEEP_BYTES)
        .map_err(|e| StoreError::fs(&e, "read", None))?;
    let banner = format!(
        "# Ralph Session (truncated)\n[earlier content removed; original size {size} bytes]\n\n"
    );
    write_text(path, &(banner + &tail))
}

/// `text.slice(0, units)` in UTF-16 units; a cut pair becomes U+FFFD, the
/// byte sequence Node writes for the lone surrogate.
fn utf16_prefix(text: &str, units: usize) -> String {
    let cut: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&cut)
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The first line of `text` (split on `\r?\n`), cut to 240 UTF-16 units.
fn single_line(text: &str) -> String {
    let first = match text.find('\n') {
        Some(i) => text[..i].strip_suffix('\r').unwrap_or(&text[..i]),
        None => text,
    };
    if utf16_len(first) > 240 {
        format!("{}...", utf16_prefix(first, 237))
    } else {
        first.to_owned()
    }
}

// ============================================================================
// Records
// ============================================================================

/// The read-time migration: iterations without `loopIndex` belong to loop 1.
/// `None` where the TypeScript threw (a `null` iteration), which reads as a
/// missing record.
pub fn normalise_session_record(value: Js) -> Option<Js> {
    let Js::Obj(mut entries) = value else {
        return Some(value);
    };
    if let Some((_, Js::Arr(items))) = entries.iter_mut().find(|(k, _)| k == "iterations") {
        for item in items.iter_mut() {
            if item.prop("loopIndex").is_nullish() {
                if item.is_nullish() {
                    return None;
                }
                let mut next = Js::Obj(item.spread_entries());
                next.set("loopIndex", Js::Num(1.0));
                *item = next;
            }
        }
    }
    Some(Js::Obj(entries))
}

/// `readSessionRecord`: the normalised record, or `null` when the file is
/// missing, unparseable or fails normalisation. Any other read error throws.
pub fn read_session_record(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<Js> {
    let path = session_paths(data_dir, workspace_id, session_id).record_path;
    let Some(raw) = read_text(&path)? else {
        return Ok(Js::Null);
    };
    Ok(Js::parse(&raw).and_then(normalise_session_record).unwrap_or(Js::Null))
}

fn write_record(data_dir: &str, workspace_id: &str, session_id: &str, record: &Js) -> Result<()> {
    atomic_write_json(&session_paths(data_dir, workspace_id, session_id).record_path, record)
}

/// `{ ...base }` as an object.
fn spread(base: &Js) -> Js {
    Js::Obj(base.spread_entries())
}

/// `[...value]` for an array literal spread.
fn iterate(value: &Js, what: &str) -> Result<Vec<Js>> {
    match value {
        Js::Arr(items) => Ok(items.clone()),
        Js::Str(s) => Ok(s.chars().map(|c| Js::Str(c.into())).collect()),
        _ => Err(StoreError::type_error(format!("{what} is not iterable"))),
    }
}

/// The record a session-less upsert starts from.
fn blank_record(workspace_id: &str, session_id: &str, now: &str) -> Js {
    Js::obj(vec![
        ("sessionId", Js::str(session_id)),
        ("workspaceId", Js::str(workspace_id)),
        ("originalGoal", Js::str("")),
        ("maxIterations", Js::Num(0.0)),
        ("currentIteration", Js::Num(0.0)),
        ("phase", Js::str("complete")),
        ("startedAt", Js::str(now)),
        ("iterations", Js::Arr(Vec::new())),
    ])
}

/// `existing.findIndex(item => item[key] === index)`.
fn find_index(list: &[Js], key: &str, index: &Js) -> Result<Option<usize>> {
    for (i, item) in list.iter().enumerate() {
        if item.is_nullish() {
            return Err(StoreError::type_error(format!(
                "Cannot read properties of {} (reading '{key}')",
                item.js_string()
            )));
        }
        if item.prop(key).strict_eq(index) {
            return Ok(Some(i));
        }
    }
    Ok(None)
}

/// `base.<key> ?? []` as a list the upserts can index.
fn list_or_empty(base: &Js, key: &str) -> Result<Vec<Js>> {
    match base.prop(key) {
        Js::Undef | Js::Null => Ok(Vec::new()),
        Js::Arr(items) => Ok(items),
        _ => Err(StoreError::type_error("existing.findIndex is not a function")),
    }
}

fn patch(target: &mut Js, entries: &[(String, Js)]) {
    for (key, value) in entries {
        target.set(key, value.clone());
    }
}

// ============================================================================
// Operations
// ============================================================================

/// One store operation, in the TypeScript method's name, with its arguments
/// as an object (`ws`, `sid` and the method's named parameters). `now` is the
/// caller's `new Date().toISOString()` for arguments left out. Returns the
/// method's result (`undefined` for the void ones).
pub fn run(data_dir: &str, op: &Js, now: &str) -> Result<Js> {
    let name = op.prop("op").js_string();
    let ws_value = op.prop("ws");
    let sid_value = op.prop("sid");
    let ws = ws_value.js_string();
    let sid = sid_value.js_string();
    let arg = |key: &str| op.prop(key);
    let str_or_now = |key: &str| match op.prop(key) {
        Js::Undef | Js::Null => now.to_owned(),
        other => other.js_string(),
    };
    let paths = session_paths(data_dir, &ws, &sid);
    let lock = session_lock(&paths.session_dir);
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let reads = ["read", "list", "progressMtimeAfter"].iter().any(|read| name.starts_with(read));
    let _file = if reads { None } else { lock_sessions(data_dir, &ws)? };
    match name.as_str() {
        "initSession" => init_session(data_dir, &ws, &sid, &arg("init"), now),
        "appendProgressSection" => {
            let section = arg("section");
            mkdir_p(&paths.session_dir)?;
            let timestamp = match section.prop("timestamp") {
                Js::Undef | Js::Null => now.to_owned(),
                other => other.js_string(),
            };
            let body = section.prop("body");
            let block = format!(
                "\n{}",
                format_progress_section(
                    section.prop("iteration").to_number(),
                    &section.prop("signal").js_string(),
                    &timestamp,
                    (!body.is_nullish()).then(|| body.js_string()).as_deref(),
                )
            );
            append_text(&paths.progress_path, &block)?;
            enforce_size_cap(&paths.progress_path)?;
            Ok(Js::Undef)
        }
        "readProgress" => Ok(Js::Str(read_text(&paths.progress_path)?.unwrap_or_default())),
        "readContext" => Ok(Js::Str(read_text(&paths.context_path)?.unwrap_or_default())),
        "readSessionFiles" => read_session_files(&paths.session_dir),
        "listSessionIds" => list_session_ids(&sessions_root(data_dir, &ws)),
        "readSessionRecord" => {
            if arg("ensureDir").truthy() {
                mkdir_p(&paths.session_dir)?;
            }
            read_session_record(data_dir, &ws, &sid)
        }
        "writeSessionRecord" => {
            write_record(data_dir, &ws, &sid, &arg("record"))?;
            Ok(Js::Undef)
        }
        "patchSessionRecord" => {
            let next = read_session_record(data_dir, &ws, &sid)?;
            if !next.truthy() {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            let mut next = spread(&next);
            patch(&mut next, &arg("fields").spread_entries());
            write_record(data_dir, &ws, &sid, &next)?;
            Ok(next)
        }
        "recordCompletion" => {
            mkdir_p(&paths.session_dir)?;
            let rec = read_session_record(data_dir, &ws, &sid)?;
            if !rec.truthy()
                || !rec.prop("workspaceId").strict_eq(&ws_value)
                || !rec.prop("sessionId").strict_eq(&sid_value)
            {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            let next = if rec.prop("completion").truthy() {
                rec
            } else {
                let mut next = spread(&rec);
                next.set("completion", arg("completion"));
                next
            };
            write_record(data_dir, &ws, &sid, &next)?;
            Ok(next)
        }
        "clearCompletion" => {
            let mut next = read_session_record(data_dir, &ws, &sid)?;
            if !next.truthy() {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            next.remove("completion");
            write_record(data_dir, &ws, &sid, &next)?;
            Ok(next)
        }
        "progressMtimeAfter" => {
            let threshold = arg("thresholdMs").to_number();
            let mtime =
                fs::metadata(&paths.progress_path).and_then(|m| m.modified()).ok().map(|t| match t
                    .duration_since(UNIX_EPOCH)
                {
                    Ok(d) => d.as_secs() as f64 * 1e3 + f64::from(d.subsec_nanos()) / 1e6,
                    Err(e) => -(e.duration().as_secs_f64() * 1e3),
                });
            Ok(Js::Bool(mtime.is_some_and(|m| m > threshold)))
        }
        "setPendingInput" => {
            let existing = read_session_record(data_dir, &ws, &sid)?;
            if !existing.truthy() {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            let mut next = spread(&existing);
            next.set("phase", Js::str("awaiting-input"));
            next.set("pendingInput", arg("pending"));
            for key in ["completedAt", "terminalReason", "completion"] {
                next.remove(key);
            }
            update(data_dir, &ws, &sid, next)
        }
        "resolvePendingInput" => {
            let existing = read_session_record(data_dir, &ws, &sid)?;
            if !existing.truthy() || !existing.prop("phase").strict_eq(&Js::str("awaiting-input")) {
                return Ok(Js::Null);
            }
            let max = existing
                .prop("maxIterations")
                .math_max(&existing.prop("currentIteration").add(&Js::Num(1.0)));
            let prior = match existing.prop("humanInputs") {
                Js::Undef | Js::Null => Vec::new(),
                other => iterate(&other, "base.humanInputs ?? []")?,
            };
            let mut inputs = prior;
            inputs.push(arg("input"));
            let mut next = spread(&existing);
            next.set("phase", Js::str("executing"));
            next.set("maxIterations", max);
            next.set("humanInputs", Js::Arr(inputs));
            next.remove("pendingInput");
            update(data_dir, &ws, &sid, next)
        }
        "stopAwaitingSession" => {
            let existing = read_session_record(data_dir, &ws, &sid)?;
            if !existing.truthy() || !existing.prop("phase").strict_eq(&Js::str("awaiting-input")) {
                return Ok(Js::Null);
            }
            let completed_at = str_or_now("nowIso");
            let loops = match existing.prop("loops") {
                Js::Undef | Js::Null => None,
                Js::Arr(items) => {
                    let last = items.len().saturating_sub(1);
                    let mut out = Vec::with_capacity(items.len());
                    for (i, item) in items.iter().enumerate() {
                        if i == last && item.is_nullish() {
                            return Err(StoreError::type_error(format!(
                                "Cannot read properties of {} (reading 'completedAt')",
                                item.js_string()
                            )));
                        }
                        if i == last && !item.prop("completedAt").truthy() {
                            let mut closed = spread(item);
                            closed.set("endIteration", existing.prop("currentIteration"));
                            closed.set("terminalReason", Js::str("USER_STOPPED"));
                            closed.set("completedAt", Js::str(&completed_at));
                            out.push(closed);
                        } else {
                            out.push(item.clone());
                        }
                    }
                    Some(out)
                }
                _ => return Err(StoreError::type_error("base.loops?.map is not a function")),
            };
            let mut next = spread(&existing);
            next.set("phase", Js::str("complete"));
            next.set("terminalReason", Js::str("USER_STOPPED"));
            next.set("completedAt", Js::str(&completed_at));
            if let Some(loops) = loops {
                next.set("loops", Js::Arr(loops));
            }
            next.remove("pendingInput");
            update(data_dir, &ws, &sid, next)
        }
        "appendHumanInputSection" => {
            mkdir_p(&paths.session_dir)?;
            let input_json = arg("input").to_pretty_json().unwrap_or_else(|| "null".into());
            let input: HumanInput = serde_json::from_str(&input_json)
                .map_err(|e| StoreError::type_error(format!("invalid human input: {e}")))?;
            let request = arg("request");
            let context = request.prop("context");
            let context = (!context.is_nullish()).then(|| context.js_string());
            let section = format_human_input_section(&input, context.as_deref());
            append_text(&paths.progress_path, &format!("\n{section}"))?;
            Ok(Js::Undef)
        }
        "setMaxIterations" => {
            let value = arg("value");
            let n = match value {
                Js::Num(n) => n,
                _ => f64::NAN,
            };
            if !is_integer(n) || n <= 0.0 {
                return Err(StoreError::plain(format!(
                    "setMaxIterations: value must be a positive integer, got {}",
                    value.js_string()
                )));
            }
            let existing = read_session_record(data_dir, &ws, &sid)?;
            if !existing.truthy() {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            let mut next = spread(&existing);
            next.set("maxIterations", Js::Num(n));
            update(data_dir, &ws, &sid, next)
        }
        "appendMaxIterationsMarker" => {
            mkdir_p(&paths.session_dir)?;
            let marker = format!(
                "\n_Max iterations changed at {} — {} -> {}_\n",
                str_or_now("nowIso"),
                arg("previousMax").js_string(),
                arg("newMax").js_string()
            );
            append_text(&paths.progress_path, &marker)?;
            Ok(Js::Undef)
        }
        "extendSession" => {
            let add_by = arg("addBy");
            let n = match add_by {
                Js::Num(n) => n,
                _ => f64::NAN,
            };
            if !is_integer(n) || n <= 0.0 {
                return Err(StoreError::plain(format!(
                    "extendSession: addBy must be a positive integer, got {}",
                    add_by.js_string()
                )));
            }
            let existing = read_session_record(data_dir, &ws, &sid)?;
            if !existing.truthy() {
                return Err(StoreError::plain(not_found(&ws, &sid)));
            }
            let mut next = spread(&existing);
            next.set("maxIterations", existing.prop("maxIterations").add(&Js::Num(n)));
            next.set("phase", Js::str("executing"));
            for key in ["completedAt", "terminalReason", "completion"] {
                next.remove(key);
            }
            update(data_dir, &ws, &sid, next)
        }
        "startNewLoop" => start_new_loop(data_dir, &ws, &sid, op, now),
        "appendContinuationMarker" => {
            mkdir_p(&paths.session_dir)?;
            let needle = format!(
                "## Loop continued at {} — extending to {}",
                str_or_now("nowIso"),
                arg("newMax").js_string()
            );
            append_unless_tail_has(&paths.progress_path, &needle, &format!("\n---\n{needle}\n"))?;
            Ok(Js::Undef)
        }
        "appendResumeMarker" => {
            mkdir_p(&paths.session_dir)?;
            let needle = format!(
                "## Session resumed at {} — picking up from iteration {}",
                str_or_now("nowIso"),
                arg("lastIteration").js_string()
            );
            append_unless_tail_has(&paths.progress_path, &needle, &format!("\n---\n{needle}\n"))?;
            Ok(Js::Undef)
        }
        "appendFinalCheckSection" => {
            mkdir_p(&paths.session_dir)?;
            let block = format!("\n{}\n", js_trim(&arg("content").js_string()));
            append_text(&paths.progress_path, &block)?;
            enforce_size_cap(&paths.progress_path)?;
            Ok(Js::Undef)
        }
        "upsertFinalCheckRecord" => {
            mkdir_p(&paths.session_dir)?;
            let rec = read_session_record(data_dir, &ws, &sid)?;
            let base = if rec.is_nullish() { blank_record(&ws, &sid, now) } else { rec };
            let mut list = list_or_empty(&base, "finalChecks")?;
            let check_index = arg("checkIndex");
            let partial = arg("partial");
            let idx = find_index(&list, "checkIndex", &check_index)?;
            let or = |key: &str, fallback: Js| match partial.prop(key) {
                Js::Undef | Js::Null => fallback,
                other => other,
            };
            let mut updated = Js::obj(vec![
                ("checkIndex", check_index.clone()),
                ("loopIndex", or("loopIndex", Js::Num(1.0))),
                ("sourceIteration", or("sourceIteration", Js::Num(0.0))),
                ("startedAt", or("startedAt", Js::str(now))),
            ]);
            patch(&mut updated, &partial.spread_entries());
            match idx {
                Some(i) => {
                    let mut merged = spread(&list[i]);
                    patch(&mut merged, &updated.spread_entries());
                    list[i] = merged;
                }
                None => list.push(updated),
            }
            let mut next = spread(&base);
            next.set("finalChecks", Js::Arr(list));
            update(data_dir, &ws, &sid, next)
        }
        "upsertSubmitRecord" => {
            mkdir_p(&paths.session_dir)?;
            let rec = read_session_record(data_dir, &ws, &sid)?;
            let base = if rec.is_nullish() { blank_record(&ws, &sid, now) } else { rec };
            let mut list = list_or_empty(&base, "submits")?;
            let submit_index = arg("submitIndex");
            let partial = arg("partial");
            match find_index(&list, "submitIndex", &submit_index)? {
                Some(i) => {
                    let mut merged = spread(&list[i]);
                    patch(&mut merged, &partial.spread_entries());
                    merged.set("submitIndex", submit_index);
                    list[i] = merged;
                }
                None => {
                    let mut created = Js::obj(vec![("startedAt", Js::str(now))]);
                    patch(&mut created, &partial.spread_entries());
                    created.set("submitIndex", submit_index);
                    list.push(created);
                }
            }
            let mut next = spread(&base);
            next.set("submits", Js::Arr(list));
            update(data_dir, &ws, &sid, next)
        }
        "recordIterationOutcome" => {
            record_iteration_outcome(data_dir, &ws, &sid, &arg("input"), now)
        }
        other => Err(StoreError::plain(format!("unknown Ralph session store operation {other}"))),
    }
}

/// `updateSessionRecord` with a computed record: make the directory, write.
fn update(data_dir: &str, workspace_id: &str, session_id: &str, next: Js) -> Result<Js> {
    mkdir_p(&session_dir(data_dir, workspace_id, session_id))?;
    write_record(data_dir, workspace_id, session_id, &next)?;
    Ok(next)
}

fn init_session(data_dir: &str, ws: &str, sid: &str, init: &Js, now: &str) -> Result<Js> {
    let paths = session_paths(data_dir, ws, sid);
    mkdir_p(&paths.session_dir)?;
    let started_at = match init.prop("startedAt") {
        Js::Undef | Js::Null => Js::str(now),
        other => other,
    };
    let mut created = Js::Null;
    if !path_exists(&paths.record_path) {
        let phase = match init.prop("phase") {
            Js::Undef | Js::Null => Js::str("executing"),
            other => other,
        };
        let mut entries = vec![
            ("sessionId", Js::str(sid)),
            ("workspaceId", Js::str(ws)),
            ("originalGoal", init.prop("originalGoal")),
            ("maxIterations", init.prop("maxIterations")),
            ("currentIteration", Js::Num(0.0)),
            ("phase", phase),
        ];
        let baseline = init.prop("baselineSha");
        if baseline.truthy() {
            entries.push(("baselineSha", baseline));
        }
        entries.push(("startedAt", started_at.clone()));
        entries.push(("iterations", Js::Arr(Vec::new())));
        let record = Js::obj(entries);
        atomic_write_json(&paths.record_path, &record)?;
        created = record;
    }
    if !path_exists(&paths.progress_path) {
        let header = format!(
            "# Ralph Session: {sid}\nGoal: {}\nStarted: {}\n",
            single_line(&init.prop("originalGoal").js_string()),
            started_at.js_string()
        );
        write_text(&paths.progress_path, &header)?;
    }
    Ok(created)
}

fn start_new_loop(data_dir: &str, ws: &str, sid: &str, op: &Js, now: &str) -> Result<Js> {
    let existing = read_session_record(data_dir, ws, sid)?;
    if !existing.truthy() {
        return Err(StoreError::status(404, not_found(ws, sid)));
    }
    let phase = existing.prop("phase");
    let terminal = existing.prop("terminalReason");
    if !phase.strict_eq(&Js::str("complete")) || !terminal.strict_eq(&Js::str("RALPH_COMPLETE")) {
        let reason = if !phase.strict_eq(&Js::str("complete")) {
            format!("Session phase is \"{}\"; new-loop requires phase=complete", phase.js_string())
        } else {
            format!(
                "Session terminalReason is \"{}\"; new-loop requires RALPH_COMPLETE",
                terminal.js_string()
            )
        };
        return Err(StoreError::status(409, reason));
    }
    let ts = match op.prop("nowIso") {
        Js::Undef | Js::Null => now.to_owned(),
        other => other.js_string(),
    };
    let goal = op.prop("goal");
    let current_loops = match existing.prop("loops") {
        Js::Undef | Js::Null => Js::Arr(vec![Js::obj(vec![
            ("loopIndex", Js::Num(1.0)),
            ("goal", existing.prop("originalGoal")),
            ("startIteration", Js::Num(1.0)),
            ("endIteration", existing.prop("currentIteration")),
            ("terminalReason", existing.prop("terminalReason")),
            ("startedAt", existing.prop("startedAt")),
            ("completedAt", existing.prop("completedAt")),
        ])]),
        other => other,
    };
    let new_loop_index = current_loops.prop("length").add(&Js::Num(1.0));
    let new_loop = Js::obj(vec![
        ("loopIndex", new_loop_index.clone()),
        ("goal", goal.clone()),
        ("startIteration", existing.prop("currentIteration").add(&Js::Num(1.0))),
        ("startedAt", Js::str(&ts)),
    ]);
    let mut loops = iterate(&current_loops, "currentLoops")?;
    loops.push(new_loop);

    let mut next = spread(&existing);
    next.set("phase", Js::str("executing"));
    next.set("maxIterations", existing.prop("maxIterations").add(&op.prop("additionalIterations")));
    for key in ["completedAt", "terminalReason", "completion"] {
        next.remove(key);
    }
    next.set("loops", Js::Arr(loops));
    let updated = update(data_dir, ws, sid, next)?;

    // The banner is cosmetic: a failure never fails the new loop.
    let paths = session_paths(data_dir, ws, sid);
    if mkdir_p(&paths.session_dir).is_ok() {
        let goal = goal.js_string();
        let preview =
            if utf16_len(&goal) > 200 { format!("{}…", utf16_prefix(&goal, 200)) } else { goal };
        let needle = format!("## Loop {} — {ts}", new_loop_index.js_string());
        let marker = format!("\n---\n{needle}\nGoal: {preview}\n");
        let _ = append_unless_tail_has(&paths.progress_path, &needle, &marker);
    }
    Ok(updated)
}

/// The session-record half of `recordRalphIteration`: the phase and terminal
/// reason after an iteration, and its `iterations[]` entry.
fn record_iteration_outcome(
    data_dir: &str,
    ws: &str,
    sid: &str,
    input: &Js,
    fallback_now: &str,
) -> Result<Js> {
    let now = match input.prop("nowIso") {
        Js::Undef | Js::Null => fallback_now.to_owned(),
        other => other.js_string(),
    };
    let signal = input.prop("signal");
    let should_continue = input.prop("shouldContinue").truthy();
    let awaiting_input = signal.strict_eq(&Js::str("RALPH_NEEDS_INPUT"));
    let phase = if should_continue {
        "executing"
    } else if awaiting_input {
        "awaiting-input"
    } else {
        "complete"
    };
    let terminal_reason = if should_continue || awaiting_input {
        None
    } else if input.prop("terminalReason").truthy() {
        Some(input.prop("terminalReason"))
    } else if signal.strict_eq(&Js::str("RALPH_COMPLETE")) {
        Some(Js::str("RALPH_COMPLETE"))
    } else if signal.strict_eq(&Js::str("NONE")) {
        Some(Js::str("NO_SIGNAL"))
    } else {
        Some(Js::str("CAP_REACHED"))
    };

    mkdir_p(&session_dir(data_dir, ws, sid))?;
    let rec = read_session_record(data_dir, ws, sid)?;
    let mut next = if rec.is_nullish() {
        let goal = match input.prop("originalGoal") {
            Js::Undef | Js::Null => Js::str(""),
            other => other,
        };
        Js::obj(vec![
            ("sessionId", Js::str(sid)),
            ("workspaceId", Js::str(ws)),
            ("originalGoal", goal),
            ("maxIterations", input.prop("maxIterations")),
            ("currentIteration", Js::Num(0.0)),
            ("phase", Js::str(phase)),
            ("startedAt", Js::str(&now)),
            ("iterations", Js::Arr(Vec::new())),
        ])
    } else {
        rec
    };
    if !matches!(next, Js::Obj(_)) {
        return Err(StoreError::type_error(format!(
            "Cannot create property 'currentIteration' on {} '{}'",
            match next {
                Js::Num(_) => "number",
                Js::Str(_) => "string",
                Js::Bool(_) => "boolean",
                _ => "object",
            },
            next.js_string()
        )));
    }
    let iteration = input.prop("iteration");
    next.set("currentIteration", iteration.clone());
    next.set("phase", Js::str(phase));
    if let Some(reason) = terminal_reason.filter(Js::truthy) {
        next.set("completedAt", Js::str(&now));
        next.set("terminalReason", reason);
    }
    let mut iterations = match next.prop("iterations") {
        Js::Arr(items) => items,
        other @ (Js::Undef | Js::Null) => {
            return Err(StoreError::type_error(format!(
                "Cannot read properties of {} (reading 'find')",
                other.js_string()
            )))
        }
        _ => return Err(StoreError::type_error("next.iterations.find is not a function")),
    };
    let existing = find_index(&iterations, "iteration", &iteration)?;
    let current_loop_index = match next.prop("loops") {
        Js::Arr(loops) if !loops.is_empty() => loops[loops.len() - 1].prop("loopIndex"),
        _ => Js::Num(1.0),
    };
    let prior = existing.map(|i| iterations[i].clone());
    let prior_or = |key: &str, fallback: Js| match prior.as_ref().map(|p| p.prop(key)) {
        Some(value) if !value.is_nullish() => value,
        _ => fallback,
    };
    let mut entry = vec![
        ("iteration", iteration.clone()),
        ("loopIndex", prior_or("loopIndex", current_loop_index)),
        ("taskId", input.prop("taskId")),
        ("processId", input.prop("processId")),
        ("startedAt", prior_or("startedAt", Js::str(&now))),
        ("endedAt", Js::str(&now)),
        ("status", Js::str("completed")),
        ("exitSignal", signal),
    ];
    let head = input.prop("headSha");
    if head.truthy() {
        entry.push(("headSha", head));
    }
    let entry = Js::obj(entry);
    match existing {
        Some(i) => patch(&mut iterations[i], &entry.spread_entries()),
        None => iterations.push(entry),
    }
    next.set("iterations", Js::Arr(iterations));
    write_record(data_dir, ws, sid, &next)?;
    Ok(next)
}

fn read_dir_entries(dir: &str) -> Result<Option<Vec<(String, fs::FileType)>>> {
    let reader = match fs::read_dir(dir) {
        Ok(reader) => reader,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(StoreError::fs(&e, "scandir", Some(dir))),
    };
    let mut out = Vec::new();
    for entry in reader {
        let entry = entry.map_err(|e| StoreError::fs(&e, "scandir", Some(dir)))?;
        let kind = entry.file_type().map_err(|e| StoreError::fs(&e, "scandir", Some(dir)))?;
        out.push((entry.file_name().to_string_lossy().into_owned(), kind));
    }
    // `Array.prototype.sort`: UTF-16 code unit order.
    out.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(Some(out))
}

fn read_session_files(dir: &str) -> Result<Js> {
    let Some(entries) = read_dir_entries(dir)? else {
        return Ok(Js::Arr(Vec::new()));
    };
    let mut files = Vec::new();
    for (name, kind) in entries {
        if !kind.is_file() {
            continue;
        }
        let path = node_path::join(&[dir, &name]);
        let content = read_text(&path)?.ok_or_else(|| {
            StoreError::fs(&io::Error::from(ErrorKind::NotFound), "open", Some(&path))
        })?;
        files.push(Js::obj(vec![("name", Js::Str(name)), ("content", Js::Str(content))]));
    }
    Ok(Js::Arr(files))
}

fn list_session_ids(dir: &str) -> Result<Js> {
    let Some(entries) = read_dir_entries(dir)? else {
        return Ok(Js::Arr(Vec::new()));
    };
    Ok(Js::Arr(
        entries
            .into_iter()
            .filter(|(_, kind)| kind.is_dir())
            .map(|(name, _)| Js::Str(name))
            .collect(),
    ))
}

// ============================================================================
// Per-session lock
// ============================================================================

static LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The lock every operation on one session directory holds.
pub(crate) fn session_lock(dir: &str) -> Arc<Mutex<()>> {
    let mut locks = LOCKS.lock().unwrap_or_else(|p| p.into_inner());
    locks.entry(dir.to_owned()).or_default().clone()
}

/// Keeps other processes from writing any session of the workspace. Without a
/// sessions folder there is nothing to lose, and nothing is made.
pub(crate) fn lock_sessions(data_dir: &str, workspace_id: &str) -> Result<Option<File>> {
    let root = sessions_root(data_dir, workspace_id);
    if !Path::new(&root).is_dir() {
        return Ok(None);
    }
    lock_file(&format!("{root}.lock")).map(Some).map_err(StoreError::plain)
}
