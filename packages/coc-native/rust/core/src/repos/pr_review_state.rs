//! The pull request panel's review progress and "Recently opened" list (was
//! coc's `server/repos/review-progress-store.ts`, `recent-opened-pr-store.ts`
//! and the storage-scope helpers of `pr-origin-scope.ts`).
//!
//! Both are JSON records in the shared `documents` table:
//!
//! - `review-progress`: one record per (storage scope, PR). The stored
//!   `headSha` must match the reader's, otherwise the reader gets an empty
//!   record, so a new head commit never shows "phantom reviewed" files.
//! - `recent-opened-prs`: one record per (storage scope, PR number); each
//!   scope keeps its newest [`MAX_RECENT_OPENED_PULL_REQUESTS`].
//!
//! The storage scope is the canonical origin id when the caller resolved one
//! (records are then keyed by PR id alone and shared by every clone of the
//! origin), otherwise the workspace id with `[repoId, pr]` keys.
//!
//! Stored rows are handed back exactly as written (`JSON.parse` of the text),
//! including fields older versions wrote. Strings are measured in UTF-16 code
//! units and trimmed the way JavaScript's `trim` does.

use crate::schedules::{iso_from_ms, js_trim, INVALID_TIME};
use crate::sqlite::{self, Database, Parameters, Value};
use crate::transcripts::json::{write_js_number, Json};

/// Cap on the file paths kept per set.
pub const MAX_FILES_PER_SET: usize = 5000;
/// Longest file path kept, in UTF-16 code units.
pub const MAX_FILE_PATH_LENGTH: usize = 4096;
/// Entries each scope's "Recently opened" list keeps.
pub const MAX_RECENT_OPENED_PULL_REQUESTS: usize = 10;
/// Longest title accepted, in UTF-16 code units (after trimming).
pub const MAX_RECENT_PR_TITLE_LENGTH: usize = 500;
/// Longest web URL accepted, in UTF-16 code units (after trimming).
pub const MAX_RECENT_PR_WEB_URL_LENGTH: usize = 2048;

/// The `documents` collection of review progress records.
pub const REVIEW_PROGRESS_COLLECTION: &str = "review-progress";
/// The `documents` collection of "Recently opened" entries.
pub const RECENT_OPENED_COLLECTION: &str = "recent-opened-prs";

const BODY_NOT_OBJECT: &str = "body must be a JSON object";

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `String(value)` for a number.
fn js_number_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    let mut out = String::new();
    write_js_number(&mut out, value);
    out
}

/// `!input || typeof input !== 'object'`: arrays pass, as they did.
fn is_js_object(input: &Json) -> bool {
    matches!(input, Json::Obj(_) | Json::Arr(_))
}

// ── storage scope ───────────────────────────────────────────────────────────

/// What the caller passed as `PullRequestStorageScopeInput`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageScope<'a> {
    /// `undefined`.
    None,
    /// A bare origin id string.
    Text(&'a str),
    /// `{ storageOriginId }` (absent when the object has none).
    Origin(Option<&'a str>),
}

/// `resolvePullRequestStorageId`: the trimmed origin id, else the workspace id.
pub fn storage_id(workspace_id: &str, scope: StorageScope<'_>) -> String {
    let origin = match scope {
        StorageScope::None | StorageScope::Origin(None) => "",
        StorageScope::Text(text) | StorageScope::Origin(Some(text)) => js_trim(text),
    };
    if origin.is_empty() { workspace_id } else { origin }.to_owned()
}

/// `isPullRequestOriginScoped`: any non-empty string, or an object whose
/// origin id is not blank.
pub fn is_origin_scoped(scope: StorageScope<'_>) -> bool {
    match scope {
        StorageScope::None | StorageScope::Origin(None) => false,
        StorageScope::Text(text) => !text.is_empty(),
        StorageScope::Origin(Some(id)) => !js_trim(id).is_empty(),
    }
}

// ── review progress validation ──────────────────────────────────────────────

/// A validated review progress write.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReviewProgressInput {
    pub head_sha: String,
    pub reviewed_files: Vec<String>,
    pub visited_files: Vec<String>,
    pub last_selected_file: Option<String>,
}

/// Drop empty, over-long and repeated paths; keep at most [`MAX_FILES_PER_SET`].
pub fn dedupe_clamp_paths(paths: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for path in paths {
        let length = utf16_len(path);
        if length == 0 || length > MAX_FILE_PATH_LENGTH || !seen.insert(path.as_str()) {
            continue;
        }
        out.push(path.clone());
        if out.len() >= MAX_FILES_PER_SET {
            break;
        }
    }
    out
}

fn string_array(value: &Json) -> Option<Vec<String>> {
    value.as_array()?.iter().map(|item| item.as_str().map(str::to_owned)).collect()
}

/// `validateReviewProgressInput`: missing optionals become defaults; a
/// malformed body answers the message the route returns as a 400.
pub fn validate_review_progress_input(input: &Json) -> Result<ReviewProgressInput, String> {
    if !is_js_object(input) {
        return Err(BODY_NOT_OBJECT.into());
    }
    let head_sha = match input.get("headSha").and_then(Json::as_str) {
        Some(sha) if !js_trim(sha).is_empty() => js_trim(sha).to_owned(),
        _ => return Err("headSha must be a non-empty string".into()),
    };
    let files = |key: &str| -> Result<Vec<String>, String> {
        match input.get(key) {
            None => Ok(Vec::new()),
            Some(value) => {
                string_array(value).ok_or_else(|| format!("{key} must be an array of strings"))
            }
        }
    };
    let reviewed = files("reviewedFiles")?;
    let visited = files("visitedFiles")?;
    let last_selected_file = match input.get("lastSelectedFile") {
        None | Some(Json::Null) => None,
        Some(Json::Str(path)) => {
            let length = utf16_len(path);
            (length > 0 && length <= MAX_FILE_PATH_LENGTH).then(|| path.clone())
        }
        Some(_) => return Err("lastSelectedFile must be a string or null".into()),
    };
    Ok(ReviewProgressInput {
        head_sha,
        reviewed_files: dedupe_clamp_paths(&reviewed),
        visited_files: dedupe_clamp_paths(&visited),
        last_selected_file,
    })
}

impl ReviewProgressInput {
    /// The validation's `record` object.
    pub fn to_json(&self) -> Json {
        Json::Obj(vec![
            ("headSha".into(), Json::Str(self.head_sha.clone())),
            ("reviewedFiles".into(), strings(&self.reviewed_files)),
            ("visitedFiles".into(), strings(&self.visited_files)),
            ("lastSelectedFile".into(), optional(self.last_selected_file.as_deref())),
        ])
    }
}

fn strings(items: &[String]) -> Json {
    Json::Arr(items.iter().cloned().map(Json::Str).collect())
}

fn optional(value: Option<&str>) -> Json {
    value.map_or(Json::Null, |text| Json::Str(text.to_owned()))
}

/// `{ ok: true, record }` or `{ ok: false, error }`, as the TypeScript answered.
pub fn review_progress_validation_json(input: &Json) -> Json {
    match validate_review_progress_input(input) {
        Ok(record) => {
            Json::Obj(vec![("ok".into(), Json::Bool(true)), ("record".into(), record.to_json())])
        }
        Err(error) => failure(error),
    }
}

fn failure(error: String) -> Json {
    Json::Obj(vec![("ok".into(), Json::Bool(false)), ("error".into(), Json::Str(error))])
}

/// `emptyReviewProgress`: what a reader gets with nothing stored or a moved head.
pub fn empty_review_progress(repo_id: &str, pr_id: &str, head_sha: &str) -> Json {
    review_record(
        repo_id,
        pr_id,
        &ReviewProgressInput { head_sha: head_sha.to_owned(), ..Default::default() },
        "1970-01-01T00:00:00.000Z",
    )
}

fn review_record(
    repo_id: &str,
    pr_id: &str,
    input: &ReviewProgressInput,
    updated_at: &str,
) -> Json {
    Json::Obj(vec![
        ("repoId".into(), Json::Str(repo_id.to_owned())),
        ("prId".into(), Json::Str(pr_id.to_owned())),
        ("headSha".into(), Json::Str(input.head_sha.clone())),
        ("reviewedFiles".into(), strings(&input.reviewed_files)),
        ("visitedFiles".into(), strings(&input.visited_files)),
        ("lastSelectedFile".into(), optional(input.last_selected_file.as_deref())),
        ("updatedAt".into(), Json::Str(updated_at.to_owned())),
    ])
}

// ── recently opened validation ──────────────────────────────────────────────

/// A validated "Recently opened" entry.
#[derive(Clone, Debug, PartialEq)]
pub struct RecentOpenedInput {
    pub number: f64,
    pub title: String,
    pub web_url: Option<String>,
}

fn is_safe_integer(value: f64) -> bool {
    value.is_finite() && value.trunc() == value && value.abs() <= 9_007_199_254_740_991.0
}

/// The URL without query and fragment, for http(s) URLs without credentials.
fn sanitize_web_url(value: Option<&Json>) -> Result<Option<String>, String> {
    let text = match value {
        None | Some(Json::Null) => return Ok(None),
        Some(Json::Str(text)) => text,
        Some(_) => return Err("webUrl must be a string when provided".into()),
    };
    let trimmed = js_trim(text);
    if trimmed.is_empty() {
        return Ok(None);
    }
    if utf16_len(trimmed) > MAX_RECENT_PR_WEB_URL_LENGTH {
        return Err(format!("webUrl must be at most {MAX_RECENT_PR_WEB_URL_LENGTH} characters"));
    }
    let mut parsed =
        url::Url::parse(trimmed).map_err(|_| "webUrl must be a valid URL".to_owned())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("webUrl must use http or https".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("webUrl must not contain credentials".into());
    }
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(Some(parsed.to_string()))
}

/// `validateRecentOpenedPullRequestInput`.
pub fn validate_recent_opened_input(input: &Json) -> Result<RecentOpenedInput, String> {
    if !is_js_object(input) {
        return Err(BODY_NOT_OBJECT.into());
    }
    let number = match input.get("number") {
        Some(Json::Num(n)) if is_safe_integer(*n) && *n > 0.0 => *n,
        _ => return Err("number must be a positive integer".into()),
    };
    let title = match input.get("title").and_then(Json::as_str).map(js_trim) {
        Some(title) if !title.is_empty() => title,
        _ => return Err("title must be a non-empty string".into()),
    };
    if utf16_len(title) > MAX_RECENT_PR_TITLE_LENGTH {
        return Err(format!("title must be at most {MAX_RECENT_PR_TITLE_LENGTH} characters"));
    }
    let web_url = sanitize_web_url(input.get("webUrl"))?;
    Ok(RecentOpenedInput { number, title: title.to_owned(), web_url })
}

impl RecentOpenedInput {
    /// The validation's `entry` object (`webUrl` absent when there is none).
    pub fn to_json(&self) -> Json {
        let mut entries = vec![
            ("number".into(), Json::Num(self.number)),
            ("title".into(), Json::Str(self.title.clone())),
        ];
        if let Some(url) = &self.web_url {
            entries.push(("webUrl".into(), Json::Str(url.clone())));
        }
        Json::Obj(entries)
    }
}

/// `{ ok: true, entry }` or `{ ok: false, error }`.
pub fn recent_opened_validation_json(input: &Json) -> Json {
    match validate_recent_opened_input(input) {
        Ok(entry) => {
            Json::Obj(vec![("ok".into(), Json::Bool(true)), ("entry".into(), entry.to_json())])
        }
        Err(error) => failure(error),
    }
}

// ── Date.parse ──────────────────────────────────────────────────────────────

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// `Date.parse` for the date time string format `toISOString` writes (and
/// its shorter forms with `Z`, an offset, or a date alone); `NaN` for
/// anything else, including a local time without an offset.
pub fn date_parse(text: &str) -> f64 {
    parse_iso(text.as_bytes()).unwrap_or(f64::NAN)
}

fn parse_iso(b: &[u8]) -> Option<f64> {
    let mut i = 0;
    let digits = |i: &mut usize, count: usize| -> Option<i64> {
        let slice = b.get(*i..*i + count)?;
        if !slice.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *i += count;
        Some(slice.iter().fold(0, |acc, d| acc * 10 + i64::from(d - b'0')))
    };
    let year = match b.first()? {
        sign @ (b'+' | b'-') => {
            i = 1;
            let value = digits(&mut i, 6)?;
            if *sign == b'-' {
                if value == 0 {
                    return None;
                }
                -value
            } else {
                value
            }
        }
        _ => digits(&mut i, 4)?,
    };
    let (mut month, mut day) = (1, 1);
    if b.get(i) == Some(&b'-') {
        i += 1;
        month = digits(&mut i, 2)?;
        if b.get(i) == Some(&b'-') {
            i += 1;
            day = digits(&mut i, 2)?;
        }
    }
    if !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) {
        return None;
    }
    let mut time_ms = 0;
    let mut offset_ms = 0;
    if i < b.len() {
        if b[i] != b'T' {
            return None;
        }
        i += 1;
        let hour = digits(&mut i, 2)?;
        if b.get(i) != Some(&b':') {
            return None;
        }
        i += 1;
        let minute = digits(&mut i, 2)?;
        let (mut second, mut milli) = (0, 0);
        if b.get(i) == Some(&b':') {
            i += 1;
            second = digits(&mut i, 2)?;
            if b.get(i) == Some(&b'.') {
                i += 1;
                let start = i;
                while b.get(i).is_some_and(u8::is_ascii_digit) {
                    i += 1;
                }
                if i == start {
                    return None;
                }
                let fraction = &b[start..i];
                milli = (0..3).fold(0, |acc, k| {
                    acc * 10 + fraction.get(k).map_or(0, |d| i64::from(d - b'0'))
                });
            }
        }
        if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute | second | milli) != 0)
        {
            return None;
        }
        time_ms = ((hour * 60 + minute) * 60 + second) * 1000 + milli;
        match b.get(i) {
            Some(b'Z') => i += 1,
            Some(sign @ (b'+' | b'-')) => {
                let negative = *sign == b'-';
                i += 1;
                let oh = digits(&mut i, 2)?;
                if b.get(i) != Some(&b':') {
                    return None;
                }
                i += 1;
                let om = digits(&mut i, 2)?;
                if oh > 23 || om > 59 {
                    return None;
                }
                offset_ms = (oh * 60 + om) * 60_000 * if negative { -1 } else { 1 };
            }
            // A local time: its value depends on the machine's time zone.
            _ => return None,
        }
        if i != b.len() {
            return None;
        }
    }
    let ms = days_from_civil(year, month, day) as f64 * 86_400_000.0 + (time_ms - offset_ms) as f64;
    (ms.abs() <= 8.64e15).then_some(ms)
}

// ── the documents table ─────────────────────────────────────────────────────

const CREATE_DOCUMENTS: &str = "
    CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, workspace_id, id)
    )
";

/// A failure: SQLite's own, or a message the TypeScript threw.
#[derive(Debug)]
pub enum StateError {
    Sqlite(sqlite::Error),
    /// `new Date(ms).toISOString()` out of range ([`INVALID_TIME`]).
    InvalidTime,
    /// A stored row that is not JSON.
    InvalidRow(String),
}

impl std::fmt::Display for StateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StateError::Sqlite(error) => write!(f, "{error}"),
            StateError::InvalidTime => f.write_str(INVALID_TIME),
            StateError::InvalidRow(id) => write!(f, "documents row {id} is not valid JSON"),
        }
    }
}

impl From<sqlite::Error> for StateError {
    fn from(error: sqlite::Error) -> Self {
        StateError::Sqlite(error)
    }
}

pub type StateResult<T> = Result<T, StateError>;

fn iso(ms: f64) -> StateResult<String> {
    iso_from_ms(ms).map_err(|_| StateError::InvalidTime)
}

fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

/// `Date.now()` as the `updated_at` column holds it.
fn timestamp(now_ms: f64) -> Value {
    if now_ms.fract() == 0.0 && now_ms.abs() < 9.0e15 {
        Value::Integer(now_ms as i64)
    } else {
        Value::Real(now_ms)
    }
}

/// The two collections over one shared database.
#[derive(Clone)]
pub struct PrReviewState {
    db: Database,
}

struct Scope<'a> {
    storage_id: String,
    origin_scoped: bool,
    workspace_id: &'a str,
    repo_id: &'a str,
}

impl Scope<'_> {
    /// The record id of a PR (`String(pr)` or `JSON.stringify([repoId, pr])`).
    fn id(&self, pr: &Json) -> String {
        if self.origin_scoped {
            match pr {
                Json::Str(text) => text.clone(),
                Json::Num(n) => js_number_string(*n),
                other => other.stringify(),
            }
        } else {
            Json::Arr(vec![Json::Str(self.repo_id.to_owned()), pr.clone()]).stringify()
        }
    }

    fn includes(&self, entry: &Json) -> bool {
        self.origin_scoped
            || (entry.get("workspaceId").and_then(Json::as_str) == Some(self.workspace_id)
                && entry.get("repoId").and_then(Json::as_str) == Some(self.repo_id))
    }
}

fn opened_at(entry: &Json) -> &str {
    entry.get("openedAt").and_then(Json::as_str).unwrap_or("")
}

impl PrReviewState {
    /// Opens the collections, creating the `documents` table when missing.
    pub fn new(db: Database) -> sqlite::Result<Self> {
        db.exec(CREATE_DOCUMENTS)?;
        Ok(Self { db })
    }

    fn scope<'a>(workspace_id: &'a str, repo_id: &'a str, scope: StorageScope<'_>) -> Scope<'a> {
        Scope {
            storage_id: storage_id(workspace_id, scope),
            origin_scoped: is_origin_scoped(scope),
            workspace_id,
            repo_id,
        }
    }

    fn get(
        &self,
        collection: &str,
        workspace_id: &str,
        id: &str,
    ) -> sqlite::Result<Option<String>> {
        let row = self
            .db
            .prepare(
                "SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?",
            )
            .get(&Parameters::Positional(vec![text(collection), text(workspace_id), text(id)]))?;
        Ok(row.and_then(|row| match row.get("json") {
            Some(Value::Text(json)) => Some(json.clone()),
            _ => None,
        }))
    }

    fn list(&self, collection: &str, workspace_id: &str) -> sqlite::Result<Vec<(String, String)>> {
        let rows = self
            .db
            .prepare("SELECT id, json FROM documents WHERE collection = ? AND workspace_id = ? ORDER BY id")
            .all(&Parameters::Positional(vec![text(collection), text(workspace_id)]))?;
        Ok(rows
            .into_iter()
            .filter_map(|row| match (row.get("id"), row.get("json")) {
                (Some(Value::Text(id)), Some(Value::Text(json))) => {
                    Some((id.clone(), json.clone()))
                }
                _ => None,
            })
            .collect())
    }

    fn put(
        &self,
        collection: &str,
        workspace_id: &str,
        id: &str,
        json: &str,
        now_ms: f64,
    ) -> sqlite::Result<()> {
        self.db
            .prepare(
                "INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
            )
            .run(&Parameters::Positional(vec![
                text(collection),
                text(workspace_id),
                text(id),
                text(json),
                timestamp(now_ms),
            ]))?;
        Ok(())
    }

    fn delete(&self, collection: &str, workspace_id: &str, id: &str) -> sqlite::Result<()> {
        self.db
            .prepare("DELETE FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?")
            .run(&Parameters::Positional(vec![text(collection), text(workspace_id), text(id)]))?;
        Ok(())
    }

    // ── review progress ─────────────────────────────────────────────────────

    /// The stored record text when its `headSha` is `head_sha`, otherwise the
    /// empty record's.
    pub fn read_review_progress(
        &self,
        workspace_id: &str,
        repo_id: &str,
        pr_id: &str,
        head_sha: &str,
        scope: StorageScope<'_>,
    ) -> StateResult<String> {
        let s = Self::scope(workspace_id, repo_id, scope);
        let id = s.id(&Json::Str(pr_id.to_owned()));
        if let Some(json) = self.get(REVIEW_PROGRESS_COLLECTION, &s.storage_id, &id)? {
            let record = Json::parse(&json).ok_or_else(|| StateError::InvalidRow(id.clone()))?;
            if record.get("headSha").and_then(Json::as_str) == Some(head_sha) {
                return Ok(json);
            }
        }
        Ok(empty_review_progress(repo_id, pr_id, head_sha).stringify())
    }

    /// Store a PR's progress (paths deduplicated and capped again) and answer
    /// the stored record's text. `updated_at` defaults to `now_ms`.
    #[allow(clippy::too_many_arguments)]
    pub fn write_review_progress(
        &self,
        workspace_id: &str,
        repo_id: &str,
        pr_id: &str,
        record: &ReviewProgressInput,
        updated_at: Option<&str>,
        now_ms: f64,
        scope: StorageScope<'_>,
    ) -> StateResult<String> {
        let s = Self::scope(workspace_id, repo_id, scope);
        let id = s.id(&Json::Str(pr_id.to_owned()));
        let updated_at = match updated_at {
            Some(at) => at.to_owned(),
            None => iso(now_ms)?,
        };
        let stored = ReviewProgressInput {
            head_sha: record.head_sha.clone(),
            reviewed_files: dedupe_clamp_paths(&record.reviewed_files),
            visited_files: dedupe_clamp_paths(&record.visited_files),
            last_selected_file: record.last_selected_file.clone(),
        };
        let json = review_record(repo_id, pr_id, &stored, &updated_at).stringify();
        self.put(REVIEW_PROGRESS_COLLECTION, &s.storage_id, &id, &json, now_ms)?;
        Ok(json)
    }

    // ── recently opened ─────────────────────────────────────────────────────

    /// Entries visible in a scope, newest first (stored text and parsed value).
    fn entries(&self, s: &Scope<'_>) -> StateResult<Vec<(String, Json)>> {
        let mut entries = Vec::new();
        for (id, json) in self.list(RECENT_OPENED_COLLECTION, &s.storage_id)? {
            let entry = Json::parse(&json).ok_or(StateError::InvalidRow(id))?;
            if s.includes(&entry) {
                entries.push((json, entry));
            }
        }
        // `openedAt` strings share one format, so code unit order is
        // `localeCompare` order; the sort is stable, as JavaScript's is.
        entries
            .sort_by(|(_, a), (_, b)| opened_at(b).encode_utf16().cmp(opened_at(a).encode_utf16()));
        Ok(entries)
    }

    /// A scope's newest [`MAX_RECENT_OPENED_PULL_REQUESTS`] entries' text.
    pub fn list_recent_opened(
        &self,
        workspace_id: &str,
        repo_id: &str,
        scope: StorageScope<'_>,
    ) -> StateResult<Vec<String>> {
        let s = Self::scope(workspace_id, repo_id, scope);
        Ok(self
            .entries(&s)?
            .into_iter()
            .take(MAX_RECENT_OPENED_PULL_REQUESTS)
            .map(|(json, _)| json)
            .collect())
    }

    /// Record (or move to the top) a PR, drop entries past the cap, and
    /// answer what the scope lists. `opened_at` defaults to now, or 1 ms after
    /// the newest entry when the clock has not moved past it.
    #[allow(clippy::too_many_arguments)]
    pub fn record_recent_opened(
        &self,
        workspace_id: &str,
        repo_id: &str,
        entry: &RecentOpenedInput,
        opened_at: Option<&str>,
        now_ms: f64,
        scope: StorageScope<'_>,
    ) -> StateResult<Vec<String>> {
        let s = Self::scope(workspace_id, repo_id, scope);
        let outcome = self.db.transaction_with(|| -> StateResult<Vec<String>> {
            let opened_at = match opened_at {
                Some(at) => at.to_owned(),
                None => self.next_opened_at(&s, now_ms)?,
            };
            let mut fields = vec![
                ("workspaceId".into(), Json::Str(workspace_id.to_owned())),
                ("repoId".into(), Json::Str(repo_id.to_owned())),
                ("number".into(), Json::Num(entry.number)),
                ("title".into(), Json::Str(entry.title.clone())),
            ];
            if let Some(url) = entry.web_url.as_deref().filter(|url| !url.is_empty()) {
                fields.push(("webUrl".into(), Json::Str(url.to_owned())));
            }
            fields.push(("openedAt".into(), Json::Str(opened_at)));
            let json = Json::Obj(fields).stringify();
            self.put(
                RECENT_OPENED_COLLECTION,
                &s.storage_id,
                &s.id(&Json::Num(entry.number)),
                &json,
                now_ms,
            )?;
            self.trim(&s)
        })?;
        outcome
    }

    /// Remove a PR's entry and answer what the scope lists.
    pub fn remove_recent_opened(
        &self,
        workspace_id: &str,
        repo_id: &str,
        number: f64,
        scope: StorageScope<'_>,
    ) -> StateResult<Vec<String>> {
        let s = Self::scope(workspace_id, repo_id, scope);
        self.delete(RECENT_OPENED_COLLECTION, &s.storage_id, &s.id(&Json::Num(number)))?;
        self.list_recent_opened(workspace_id, repo_id, scope)
    }

    fn next_opened_at(&self, s: &Scope<'_>, now_ms: f64) -> StateResult<String> {
        let newest = self.entries(s)?.into_iter().next().map_or(f64::NAN, |(_, entry)| {
            entry.get("openedAt").and_then(Json::as_str).map_or(f64::NAN, date_parse)
        });
        iso(if newest.is_finite() && newest >= now_ms { newest + 1.0 } else { now_ms })
    }

    fn trim(&self, s: &Scope<'_>) -> StateResult<Vec<String>> {
        let all = self.entries(s)?;
        for (_, stale) in all.iter().skip(MAX_RECENT_OPENED_PULL_REQUESTS) {
            let number = stale.get("number").cloned();
            let id = match number {
                Some(number) => s.id(&number),
                // `String(undefined)` / `JSON.stringify([repoId, undefined])`.
                None if s.origin_scoped => "undefined".to_owned(),
                None => s.id(&Json::Null),
            };
            self.delete(RECENT_OPENED_COLLECTION, &s.storage_id, &id)?;
        }
        Ok(all.into_iter().take(MAX_RECENT_OPENED_PULL_REQUESTS).map(|(json, _)| json).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_rules() {
        assert_eq!(storage_id("ws", StorageScope::None), "ws");
        assert_eq!(storage_id("ws", StorageScope::Text(" o ")), "o");
        assert_eq!(storage_id("ws", StorageScope::Text("  ")), "ws");
        assert!(is_origin_scoped(StorageScope::Text("  ")));
        assert!(!is_origin_scoped(StorageScope::Text("")));
        assert!(!is_origin_scoped(StorageScope::Origin(Some(" "))));
        assert!(!is_origin_scoped(StorageScope::Origin(None)));
    }

    #[test]
    fn date_parse_reads_iso_forms() {
        assert_eq!(date_parse("1970-01-01T00:00:00.000Z"), 0.0);
        assert_eq!(date_parse("1970-01-02"), 86_400_000.0);
        assert_eq!(date_parse("1970-01-01T01:00+01:00"), 0.0);
        assert_eq!(date_parse("+275760-09-13T00:00:00.000Z"), 8.64e15);
        assert!(date_parse("+275760-09-13T00:00:00.001Z").is_nan());
        assert!(date_parse("1970-01-01T00:00:00").is_nan());
        assert!(date_parse("nope").is_nan());
        assert!(date_parse("-000000-01-01").is_nan());
    }
}
