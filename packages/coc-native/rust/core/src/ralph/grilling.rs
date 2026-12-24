//! The Ralph grilling state (was coc `server/ralph/grilling-state.ts`): the
//! interview's `grilling.json` beside the session record, the synthesized
//! `## Goal` artifact under the workspace's managed `notes/Plans`, and the
//! decisions around them:
//!
//! - `read` / `write` validate the state with the zod 4 schema the TypeScript
//!   used (unknown keys dropped, keys in schema order, zod's issue list as
//!   the error text);
//! - `validatedGoal` answers the goal text only while the file still holds
//!   the recorded revision (sha256 of the trimmed text);
//! - `admit` is the session half of the queue admission, `reconcile`
//!   persists a finished synthesis after a turn, `project` is the read-only
//!   metadata projection for a chat read.
//!
//! The JavaScript regexes run on `regress`, so `\b`, `\s`, `^`/`$` with the
//! `m` flag and `.` keep their JavaScript meaning. Operations on one session
//! hold the session store's per-session lock, and its file lock when they write.

use std::sync::LazyLock;
use std::{fmt, fs};

use regress::Regex;
use sha2::{Digest, Sha256};

use super::json::Js;
use super::session_store::{
    lock_sessions, mkdir_p, read_text, session_dir, session_lock, StoreError, StoreErrorKind,
};
use crate::forge_queue::to_queue_process_id;
use crate::forge_skills::node_path;
use crate::forge_utils::js_trim;

const GRILLING_FILE: &str = "grilling.json";
const ADMISSION_FILE: &str = "admission.json";
const INVALID_IDENTITY: &str = "Invalid Ralph session identity";
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// How a grilling operation failed.
#[derive(Clone, Debug, PartialEq)]
pub enum GrillingError {
    /// A store-style error (plain `Error` or Node `fs` error).
    Store(StoreError),
    /// `JSON.parse` threw on this file text; the host re-parses it for the
    /// engine's own `SyntaxError`.
    Json(String),
    /// zod rejected the state; the text is zod's `ZodError` message.
    Zod(String),
}

impl From<StoreError> for GrillingError {
    fn from(error: StoreError) -> Self {
        GrillingError::Store(error)
    }
}

impl fmt::Display for GrillingError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(match self {
            Self::Store(error) => &error.message,
            Self::Json(_) => "the file is not valid JSON",
            Self::Zod(issues) => issues,
        })
    }
}

pub type Result<T> = std::result::Result<T, GrillingError>;

fn plain(message: &str) -> GrillingError {
    GrillingError::Store(StoreError::plain(message))
}

fn fs_error(
    error: &std::io::Error,
    syscall: &str,
    path: &str,
    dest: Option<&str>,
) -> GrillingError {
    let message = crate::forge_skills::node_fs::node_error(error, syscall, Some(path), dest);
    let kind = match crate::forge_skills::node_fs::uv_code(error) {
        Some((code, _)) => StoreErrorKind::Fs(code.to_owned()),
        None => StoreErrorKind::Plain,
    };
    GrillingError::Store(StoreError { kind, message })
}

// ============================================================================
// Pure text rules
// ============================================================================

static GOAL_DOC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^## Goal\b[^\r\n]*\r?\n([\s\S]*)$").expect("valid goal pattern"));
static SECTION_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"^## ", "m").expect("valid section pattern"));
static FENCED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$", "i")
        .expect("valid fence pattern")
});
static GOAL_HEADING: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"^## Goal\b.*$", "m").expect("valid heading pattern"));

/// `isValidRalphGoal`: a `## Goal` heading line with a non-empty body
/// before the next `## ` section.
pub fn is_valid_goal(text: &str) -> bool {
    let trimmed = js_trim(text);
    let Some(m) = GOAL_DOC.find(trimmed) else {
        return false;
    };
    let body = m.group(1).map_or("", |r| &trimmed[r]);
    let first = match SECTION_START.find(body) {
        Some(section) => &body[..section.start()],
        None => body,
    };
    !js_trim(first).is_empty()
}

/// `goalRevision`: sha256 (hex) of the trimmed text.
pub fn goal_revision(text: &str) -> String {
    let digest = Sha256::digest(js_trim(text).as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// `extractGoalSpecFromGrillingResponse`: the last `## Goal` section of a
/// reply (fenced or bare), or `None` while it is still asking.
pub fn extract_goal_spec(response: Option<&str>) -> Option<String> {
    let raw = js_trim(response?);
    if raw.is_empty() {
        return None;
    }
    let body = match FENCED.find(raw) {
        Some(m) => js_trim(m.group(1).map_or("", |r| &raw[r])),
        None => raw,
    };
    let last = GOAL_HEADING.find_iter(body).last()?;
    let spec = js_trim(&body[last.start()..]);
    (spec.encode_utf16().count() > "## Goal".len()).then(|| spec.to_owned())
}

// ============================================================================
// Paths
// ============================================================================

fn is_session_id(sid: &str) -> bool {
    let bytes = sid.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 200
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
}

/// `^ralph-[a-zA-Z0-9-]+$`, the identity a new interview must carry.
fn is_ralph_session_id(sid: &str) -> bool {
    sid.strip_prefix("ralph-").is_some_and(|rest| {
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

/// The `grilling.json` path of a session.
pub fn grilling_path(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<String> {
    if !is_session_id(session_id) {
        return Err(plain(INVALID_IDENTITY));
    }
    Ok(node_path::join(&[&session_dir(data_dir, workspace_id, session_id), GRILLING_FILE]))
}

/// `goalPath`: `<dataDir>/repos/<ws>/notes/Plans/<sid>.goal.md`, resolved.
pub fn goal_path(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<String> {
    grilling_path(data_dir, workspace_id, session_id)?;
    let notes = node_path::join(&[data_dir, "repos", workspace_id, "notes"]);
    let joined = node_path::join(&[&notes, "Plans", &format!("{session_id}.goal.md")]);
    let cwd = std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(node_path::resolve(&cwd, &[&joined]))
}

// ============================================================================
// The zod 4 schema
// ============================================================================

enum Ty {
    Str,
    Int,
    Bool,
    Enum(&'static [&'static str]),
    Obj(&'static [(&'static str, Ty, bool)]),
}

const GOAL_SHAPE: &[(&str, Ty, bool)] =
    &[("path", Ty::Str, false), ("revision", Ty::Str, false), ("turnIndex", Ty::Int, false)];
const EXECUTION_SHAPE: &[(&str, Ty, bool)] = &[
    ("workspaceId", Ty::Str, false),
    ("sessionId", Ty::Str, false),
    ("processId", Ty::Str, false),
    ("remote", Ty::Bool, false),
];
const START_SHAPE: &[(&str, Ty, bool)] = &[
    ("taskId", Ty::Str, false),
    ("goalSpec", Ty::Str, false),
    ("status", Ty::Enum(&["admitting", "admitted", "rejected"]), false),
    ("targetKey", Ty::Str, true),
    ("execution", Ty::Obj(EXECUTION_SHAPE), true),
];
const STATE_SHAPE: &[(&str, Ty, bool)] = &[
    ("workspaceId", Ty::Str, false),
    ("sessionId", Ty::Str, false),
    ("processId", Ty::Str, false),
    ("goal", Ty::Obj(GOAL_SHAPE), true),
    ("synthesisTurnIndex", Ty::Int, true),
    ("start", Ty::Obj(START_SHAPE), true),
];

fn received(value: &Js) -> &'static str {
    match value {
        Js::Undef => "undefined",
        Js::Null => "null",
        Js::Bool(_) => "boolean",
        Js::Num(n) if n.is_nan() => "NaN",
        Js::Num(_) => "number",
        Js::Str(_) => "string",
        Js::Arr(_) => "array",
        Js::Obj(_) => "object",
    }
}

fn path_js(path: &[String]) -> Js {
    Js::Arr(path.iter().map(|seg| Js::str(seg.as_str())).collect())
}

fn invalid_type(expected: &str, value: &Js, path: &[String]) -> Js {
    Js::obj(vec![
        ("expected", Js::str(expected)),
        ("code", Js::str("invalid_type")),
        ("path", path_js(path)),
        (
            "message",
            Js::Str(format!("Invalid input: expected {expected}, received {}", received(value))),
        ),
    ])
}

fn check(value: &Js, ty: &Ty, path: &mut Vec<String>, issues: &mut Vec<Js>) -> Js {
    match ty {
        Ty::Str => {
            if !matches!(value, Js::Str(_)) {
                issues.push(invalid_type("string", value, path));
            }
        }
        Ty::Bool => {
            if !matches!(value, Js::Bool(_)) {
                issues.push(invalid_type("boolean", value, path));
            }
        }
        Ty::Int => match value {
            Js::Num(n) if n.is_finite() && n.fract() == 0.0 => {
                if *n > MAX_SAFE_INTEGER || *n < -MAX_SAFE_INTEGER {
                    let big = *n > 0.0;
                    issues.push(Js::obj(vec![
                        ("code", Js::str(if big { "too_big" } else { "too_small" })),
                        (
                            if big { "maximum" } else { "minimum" },
                            Js::Num(if big { MAX_SAFE_INTEGER } else { -MAX_SAFE_INTEGER }),
                        ),
                        ("note", Js::str("Integers must be within the safe integer range.")),
                        ("origin", Js::str("int")),
                        ("inclusive", Js::Bool(true)),
                        ("path", path_js(path)),
                        (
                            "message",
                            Js::Str(if big {
                                "Too big: expected int to be <=9007199254740991".into()
                            } else {
                                "Too small: expected int to be >=-9007199254740991".into()
                            }),
                        ),
                    ]));
                }
            }
            Js::Num(n) if !n.is_nan() => issues.push(Js::obj(vec![
                ("expected", Js::str("int")),
                ("format", Js::str("safeint")),
                ("code", Js::str("invalid_type")),
                ("path", path_js(path)),
                ("message", Js::str("Invalid input: expected int, received number")),
            ])),
            other => issues.push(invalid_type("number", other, path)),
        },
        Ty::Enum(values) => {
            if !matches!(value, Js::Str(s) if values.contains(&s.as_str())) {
                let options =
                    values.iter().map(|v| format!("\"{v}\"")).collect::<Vec<_>>().join("|");
                issues.push(Js::obj(vec![
                    ("code", Js::str("invalid_value")),
                    ("values", Js::Arr(values.iter().map(|v| Js::str(*v)).collect())),
                    ("path", path_js(path)),
                    ("message", Js::Str(format!("Invalid option: expected one of {options}"))),
                ]));
            }
        }
        Ty::Obj(shape) => {
            if !matches!(value, Js::Obj(_)) {
                issues.push(invalid_type("object", value, path));
                return Js::Undef;
            }
            let mut out = Vec::new();
            for (key, field_ty, optional) in shape.iter() {
                let field = value.prop(key);
                if *optional && matches!(field, Js::Undef) {
                    continue;
                }
                path.push((*key).to_owned());
                let checked = check(&field, field_ty, path, issues);
                path.pop();
                out.push(((*key).to_owned(), checked));
            }
            return Js::Obj(out);
        }
    }
    value.clone()
}

/// `stateSchema.parse(value)`: the parsed state, or zod's error text.
pub fn parse_state(value: &Js) -> Result<Js> {
    let mut issues = Vec::new();
    let parsed = check(value, &Ty::Obj(STATE_SHAPE), &mut Vec::new(), &mut issues);
    if issues.is_empty() {
        Ok(parsed)
    } else {
        Err(GrillingError::Zod(Js::Arr(issues).to_pretty_json().unwrap_or_default()))
    }
}

// ============================================================================
// Store
// ============================================================================

/// `fs.readFile(p, 'utf8')`, `None` for ENOENT.
fn read_file(path: &str) -> Result<Option<String>> {
    Ok(read_text(path)?)
}

/// `RalphGrillingStore.read`.
pub fn read(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<Js> {
    let file = grilling_path(data_dir, workspace_id, session_id)?;
    let Some(raw) = read_file(&file)? else {
        return Ok(Js::Undef);
    };
    let Some(value) = Js::parse(&raw) else {
        return Err(GrillingError::Json(raw));
    };
    let state = parse_state(&value)?;
    if !state.prop("workspaceId").strict_eq(&Js::str(workspace_id))
        || !state.prop("sessionId").strict_eq(&Js::str(session_id))
    {
        return Err(plain("Ralph grilling owner mismatch"));
    }
    Ok(state)
}

/// Writes `text` to `target` through `<target>.<uuid>.tmp` and a rename;
/// the temp file is always removed.
fn atomic_write(target: &str, text: &str) -> Result<()> {
    let temp = format!("{target}.{}.tmp", uuid::Uuid::new_v4());
    let outcome =
        fs::write(&temp, text).map_err(|e| fs_error(&e, "open", &temp, None)).and_then(|()| {
            fs::rename(&temp, target).map_err(|e| fs_error(&e, "rename", &temp, Some(target)))
        });
    let _ = fs::remove_file(&temp);
    outcome
}

fn dirname(path: &str) -> String {
    node_path::dirname(path)
}

/// `RalphGrillingStore.write`.
pub fn write(data_dir: &str, state: &Js) -> Result<()> {
    let file = grilling_path(
        data_dir,
        &state.prop("workspaceId").js_string(),
        &state.prop("sessionId").js_string(),
    )?;
    mkdir_p(&dirname(&file))?;
    let parsed = parse_state(state)?;
    atomic_write(&file, &parsed.to_json())
}

/// `RalphGrillingStore.validatedGoal`: the goal text while the recorded
/// artifact is intact, else `undefined`.
pub fn validated_goal(data_dir: &str, state: &Js) -> Result<Js> {
    let goal = state.prop("goal");
    if !goal.truthy() {
        return Ok(Js::Undef);
    }
    let expected = goal_path(
        data_dir,
        &state.prop("workspaceId").js_string(),
        &state.prop("sessionId").js_string(),
    )?;
    let Js::Str(path) = goal.prop("path") else {
        return Ok(Js::Undef);
    };
    if path != expected {
        return Ok(Js::Undef);
    }
    let Some(raw) = read_file(&path)? else {
        return Ok(Js::Undef);
    };
    let text = js_trim(&raw);
    if is_valid_goal(text) && goal.prop("revision").strict_eq(&Js::Str(goal_revision(text))) {
        Ok(Js::str(text))
    } else {
        Ok(Js::Undef)
    }
}

// ============================================================================
// Admission, reconcile, projection
// ============================================================================

/// The session half of `prepareRalphGrilling`: identity, ownership and
/// Start checks. `fresh` means the caller creates the session record and
/// the state; `directive` is the line the prompt must carry.
pub fn admit(data_dir: &str, workspace_id: &str, session_id: &str, process_id: &str) -> Result<Js> {
    if !is_ralph_session_id(session_id) {
        return Err(plain(INVALID_IDENTITY));
    }
    let prior = read(data_dir, workspace_id, session_id)?;
    if prior.truthy() && !prior.prop("processId").strict_eq(&Js::str(process_id)) {
        return Err(plain("Ralph session already belongs to another conversation"));
    }
    if prior.prop("start").truthy() {
        return Err(plain("Ralph interview already has a Start approval"));
    }
    let target = goal_path(data_dir, workspace_id, session_id)?.replace('\\', "/");
    Ok(Js::obj(vec![
        ("fresh", Js::Bool(!prior.truthy())),
        (
            "directive",
            Js::Str(format!(
                "Save the final synthesized ## Goal artifact to this exact path: {target}"
            )),
        ),
    ]))
}

fn turns(process: &Js) -> Vec<Js> {
    match process.prop("conversationTurns") {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

fn is_user(turn: &Js) -> bool {
    turn.prop("role").strict_eq(&Js::str("user")) && !turn.prop("displayOnly").truthy()
}

/// The reconcile half of `reconcileRalphGoal`, after the caller re-read the
/// process: `{ state, patch }`. `patch` (the metadata keys to set, or
/// `null` for no update) is spread by the caller over the process metadata.
pub fn reconcile(data_dir: &str, workspace_id: &str, session_id: &str, process: &Js) -> Result<Js> {
    let unchanged = |state: Js| Js::obj(vec![("state", state), ("patch", Js::Null)]);
    let mut state = read(data_dir, workspace_id, session_id)?;
    if !state.truthy()
        || !state.prop("processId").strict_eq(&process.prop("id"))
        || (state.prop("start").truthy()
            && !state.prop("start").prop("status").strict_eq(&Js::str("rejected")))
    {
        return Ok(unchanged(state));
    }
    let all = turns(process);
    let last_user = all.iter().rposition(is_user);
    let after = last_user.map_or(0, |i| i + 1);
    let final_turn = all[after.min(all.len())..]
        .iter()
        .rfind(|t| {
            t.prop("role").strict_eq(&Js::str("assistant"))
                && !t.prop("streaming").truthy()
                && !t.prop("displayOnly").truthy()
        })
        .cloned();
    let mut text: Option<String> = None;
    if let Some(turn) = final_turn.as_ref().filter(|_| {
        process.prop("status").strict_eq(&Js::str("completed"))
            && !process.prop("pendingAskUser").truthy()
    }) {
        let content = match turn.prop("content") {
            Js::Str(s) => Some(s),
            _ => None,
        };
        text = extract_goal_spec(content.as_deref());
        let target = goal_path(data_dir, workspace_id, session_id)?;
        if text.is_none()
            && content
                .as_deref()
                .is_some_and(|c| c.replace('\\', "/").contains(&target.replace('\\', "/")))
        {
            if let Some(raw) = read_file(&target)? {
                text = Some(js_trim(&raw).to_owned());
            }
        }
        if text.as_deref().is_some_and(|t| !is_valid_goal(t)) {
            text = None;
        }
    }
    let final_index = final_turn.as_ref().map_or(Js::Undef, |t| t.prop("turnIndex"));
    if text.is_some() && state.prop("synthesisTurnIndex").strict_eq(&final_index) {
        // Re-reading history must not silently restore an edited/stale artifact.
        if !validated_goal(data_dir, &state)?.truthy() {
            state.remove("goal");
        }
    } else if let Some(text) = text {
        let target = goal_path(data_dir, workspace_id, session_id)?;
        mkdir_p(&dirname(&target))?;
        atomic_write(&target, &text)?;
        state.set("synthesisTurnIndex", final_index.clone());
        state.set(
            "goal",
            Js::obj(vec![
                ("path", Js::Str(target)),
                ("revision", Js::Str(goal_revision(&text))),
                ("turnIndex", final_index),
            ]),
        );
    } else {
        state.remove("goal");
    }
    write(data_dir, &state)?;
    let goal = state.prop("goal");
    let mut patch = vec![("ralphGoal", if goal.is_nullish() { Js::Null } else { goal.clone() })];
    if goal.truthy() {
        patch.push(("goalFilePath", goal.prop("path")));
    }
    Ok(Js::obj(vec![("state", state), ("patch", Js::obj(patch))]))
}

/// `projectRalphGrillingMetadata`'s metadata keys, or `null` when the
/// process is left as it is.
pub fn project(data_dir: &str, workspace_id: &str, session_id: &str, process: &Js) -> Result<Js> {
    let state = read(data_dir, workspace_id, session_id)?;
    if !state.truthy() || !state.prop("processId").strict_eq(&process.prop("id")) {
        return Ok(Js::Null);
    }
    let goal = state.prop("goal");
    let last_user = turns(process).into_iter().rfind(is_user);
    let last_index = match last_user.map(|t| t.prop("turnIndex")) {
        Some(index) if !index.is_nullish() => index.to_number(),
        _ => -1.0,
    };
    let ready = process.prop("status").strict_eq(&Js::str("completed"))
        && !process.prop("pendingAskUser").truthy()
        && goal.truthy()
        && last_index < goal.prop("turnIndex").to_number()
        && validated_goal(data_dir, &state)?.truthy();
    let start = state.prop("start");
    let execution = if start.prop("status").strict_eq(&Js::str("admitted")) {
        match start.prop("execution") {
            Js::Undef | Js::Null => Some(Js::obj(vec![
                ("workspaceId", Js::str(workspace_id)),
                ("sessionId", Js::str(session_id)),
                ("processId", Js::Str(to_queue_process_id(&start.prop("taskId").js_string()))),
                ("remote", Js::Bool(false)),
            ])),
            other => Some(other),
        }
    } else {
        None
    };
    let mut patch = vec![("ralphGoal", if ready { goal.clone() } else { Js::Null })];
    if start.truthy() {
        patch.push(("ralphApprovedGoalSpec", start.prop("goalSpec")));
        patch.push(("ralphApprovedTargetKey", start.prop("targetKey")));
    }
    if ready {
        patch.push(("goalFilePath", goal.prop("path")));
    }
    if let Some(execution) = execution {
        let delivery = if execution.prop("remote").truthy() {
            Js::obj(vec![("status", Js::str("unavailable"))])
        } else {
            Js::Undef
        };
        patch.push((
            "ralphLaunchedSession",
            Js::obj(vec![
                ("workspaceId", execution.prop("workspaceId")),
                ("sessionId", execution.prop("sessionId")),
                ("executionProcessId", execution.prop("processId")),
                ("resultDelivery", delivery),
            ]),
        ));
    }
    Ok(Js::obj(patch))
}

/// Adds the user's Start approval to `seen`, the state it was given for.
/// Answers the new state, or `undefined` when the stored one is another by now.
pub fn start(data_dir: &str, seen: &Js, start: Js) -> Result<Js> {
    let text = |key: &str| seen.prop(key).js_string();
    if read(data_dir, &text("workspaceId"), &text("sessionId"))? != *seen {
        return Ok(Js::Undef);
    }
    let next = seen.spread(vec![("start", start)]);
    write(data_dir, &next)?;
    Ok(next)
}

/// The record of a launch that must happen only once: the goal, how it starts,
/// `admitting`, `admitted` or `rejected`, and the result.
fn admission_path(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<String> {
    let grilling = grilling_path(data_dir, workspace_id, session_id)?;
    Ok(node_path::join(&[&dirname(&grilling), ADMISSION_FILE]))
}

pub fn read_admission(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<Js> {
    let Some(raw) = read_file(&admission_path(data_dir, workspace_id, session_id)?)? else {
        return Ok(Js::Undef);
    };
    Js::parse(&raw).ok_or(GrillingError::Json(raw))
}

pub fn write_admission(
    data_dir: &str,
    workspace_id: &str,
    session_id: &str,
    admission: &Js,
) -> Result<()> {
    let file = admission_path(data_dir, workspace_id, session_id)?;
    mkdir_p(&dirname(&file))?;
    atomic_write(&file, &admission.stringify().unwrap_or_default())
}

/// `resolveRalphExecutionOwner` once the caller has a session and a data
/// dir: the admitted `start.execution` when there is one (`undefined` when
/// it runs remotely), else the child's own workspace and session.
pub fn execution_owner(data_dir: &str, workspace_id: &str, session_id: &str) -> Result<Js> {
    let execution = read(data_dir, workspace_id, session_id)?.prop("start").prop("execution");
    if execution.truthy() {
        return Ok(if execution.prop("remote").truthy() { Js::Undef } else { execution });
    }
    Ok(Js::obj(vec![("workspaceId", Js::str(workspace_id)), ("sessionId", Js::str(session_id))]))
}

// ============================================================================
// One operation per call
// ============================================================================

/// Runs one operation: `op` is `read`, `write`, `validatedGoal`, `admit`,
/// `reconcile`, `project`, `executionOwner` or `start`, with `ws`, `sid`, `state`,
/// `processId`, `process` and `start` as each needs. Holds the session's lock.
pub fn run(data_dir: &str, op: &Js) -> Result<Js> {
    let name = op.prop("op").js_string();
    let state = op.prop("state");
    let (ws, sid) = if state.is_nullish() {
        (op.prop("ws").js_string(), op.prop("sid").js_string())
    } else {
        (state.prop("workspaceId").js_string(), state.prop("sessionId").js_string())
    };
    let lock = session_lock(&session_dir(data_dir, &ws, &sid));
    let _held = lock.lock().unwrap_or_else(|p| p.into_inner());
    let writes = matches!(name.as_str(), "write" | "reconcile" | "start");
    let _file = if writes { lock_sessions(data_dir, &ws)? } else { None };
    match name.as_str() {
        "read" => read(data_dir, &ws, &sid),
        "write" => write(data_dir, &state).map(|()| Js::Undef),
        "validatedGoal" => validated_goal(data_dir, &state),
        "admit" => admit(data_dir, &ws, &sid, &op.prop("processId").js_string()),
        "reconcile" => reconcile(data_dir, &ws, &sid, &op.prop("process")),
        "project" => project(data_dir, &ws, &sid, &op.prop("process")),
        "start" => start(data_dir, &state, op.prop("start")),
        "executionOwner" => execution_owner(data_dir, &ws, &sid),
        other => Err(plain(&format!("unknown Ralph grilling operation: {other}"))),
    }
}
