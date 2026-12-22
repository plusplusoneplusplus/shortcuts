//! The `dreams` documents collection: each workspace's `cards` and `runs`
//! lists, one JSON record each in the shared `documents` table, and every
//! card and run transition (`DreamStore` in TypeScript).
//!
//! Each operation reads, changes and writes its list in one transaction on
//! the writer connection, so calls join an enclosing
//! `NativeDatabase.transaction` and never interleave. Lists are written as
//! `JSON.stringify` writes them, with stored records' key order and unknown
//! fields kept.

use std::cmp::Ordering;
use std::collections::HashSet;

use super::candidate::{
    is_dream_status, normalize_provided_fingerprint, normalize_source_ranges, prefilter_candidate,
    DREAM_CARD_STATUSES, DREAM_REVIEW_VISIBLE_STATUSES,
};
use super::{
    field, field_str, iso_from_millis, js_string, js_trim, now_millis, number, object, remove, set,
    strict_equal, string, truthy,
};
use crate::repo_files::locale_compare;
use crate::sqlite::{self, Database, Parameters, Value};
use crate::transcripts::json::Json;

/// The documents collection holding the dream lists.
pub const DREAMS_COLLECTION: &str = "dreams";

/// `CREATE TABLE` of the shared `documents` table, as coc's
/// `DocumentCollection` writes it.
const CREATE_DOCUMENTS_TABLE: &str = "
    CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (collection, workspace_id, id)
    )
";

const SELECT_DOCUMENT: &str =
    "SELECT json FROM documents WHERE collection = ? AND workspace_id = ? AND id = ?";
const UPSERT_DOCUMENT: &str = "
            INSERT INTO documents (collection, workspace_id, id, json, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (collection, workspace_id, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
        ";

/// A failed dream store operation.
#[derive(Debug)]
pub enum DreamError {
    /// A plain `Error` with this message.
    Message(String),
    /// `DreamCandidatePrefilterError` with these reasons.
    Prefilter(Vec<String>),
    Sqlite(sqlite::Error),
}

impl std::fmt::Display for DreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Message(message) => f.write_str(message),
            Self::Prefilter(reasons) => {
                f.write_str(&super::candidate::prefilter_error_message(reasons))
            }
            Self::Sqlite(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for DreamError {}

impl From<sqlite::Error> for DreamError {
    fn from(error: sqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

pub type DreamResult<T> = Result<T, DreamError>;

fn fail<T>(message: impl Into<String>) -> DreamResult<T> {
    Err(DreamError::Message(message.into()))
}

/// Time and id randomness, so tests can pin both.
pub trait DreamClock {
    /// `Date.now()`.
    fn now_ms(&mut self) -> i64;
    /// `Math.random().toString(36).slice(2, 8)`.
    fn random_suffix(&mut self) -> String;
}

/// The wall clock and a random id suffix.
#[derive(Default)]
pub struct SystemClock;

impl DreamClock for SystemClock {
    fn now_ms(&mut self) -> i64 {
        now_millis()
    }

    fn random_suffix(&mut self) -> String {
        let bytes = uuid::Uuid::new_v4().into_bytes();
        let mut n = u64::from_le_bytes(bytes[..8].try_into().expect("8 bytes"));
        let mut out = String::with_capacity(6);
        for _ in 0..6 {
            let digit = (n % 36) as u32;
            n /= 36;
            out.push(char::from_digit(digit, 36).expect("base 36 digit"));
        }
        out
    }
}

/// A fixed time and a scripted list of id suffixes (random once it runs out).
pub struct FixedClock {
    pub now_ms: i64,
    pub suffixes: std::collections::VecDeque<String>,
}

impl DreamClock for FixedClock {
    fn now_ms(&mut self) -> i64 {
        self.now_ms
    }

    fn random_suffix(&mut self) -> String {
        self.suffixes.pop_front().unwrap_or_else(|| SystemClock.random_suffix())
    }
}

/// `/^[A-Za-z0-9._-]+$/`.
fn is_valid_card_id(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn assert_card_id(id: &str) -> DreamResult<()> {
    if is_valid_card_id(id) {
        Ok(())
    } else {
        fail(format!("Invalid dream card ID: {id}"))
    }
}

/// `list.findIndex(item => item.id === assertCardId(id))`: the id is only
/// checked when the list has an item to compare against.
fn find_index(items: &[Json], id: &str) -> DreamResult<Option<usize>> {
    if items.is_empty() {
        return Ok(None);
    }
    assert_card_id(id)?;
    Ok(items.iter().position(|item| field_str(Some(item), "id") == Some(id)))
}

fn status_of(item: &Json) -> Option<&str> {
    field_str(Some(item), "status")
}

/// `dedupeSourceRanges`: first of each `processId:start:end`, ordered by
/// process id (`localeCompare`), then start, then end.
pub fn dedupe_source_ranges(ranges: Vec<Json>) -> Vec<Json> {
    let mut seen = HashSet::new();
    let mut deduped: Vec<Json> = Vec::new();
    for range in ranges {
        let r = Some(&range);
        let key = format!(
            "{}:{}:{}",
            js_string(field(r, "processId")),
            js_string(field(r, "startTurnIndex")),
            js_string(field(r, "endTurnIndex"))
        );
        if seen.insert(key) {
            deduped.push(range);
        }
    }
    let num = |range: &Json, key: &str| number(range.get(key)).unwrap_or(f64::NAN);
    deduped.sort_by(|a, b| {
        let by_process =
            locale_compare(&js_string(a.get("processId")), &js_string(b.get("processId")));
        if by_process != Ordering::Equal {
            return by_process;
        }
        let by_start = num(a, "startTurnIndex") - num(b, "startTurnIndex");
        let by_end = num(a, "endTurnIndex") - num(b, "endTurnIndex");
        // `x || y` on numbers: a zero or NaN difference falls through.
        for diff in [by_start, by_end] {
            if diff != 0.0 && !diff.is_nan() {
                return if diff < 0.0 { Ordering::Less } else { Ordering::Greater };
            }
        }
        Ordering::Equal
    });
    deduped
}

fn sort_cards(mut cards: Vec<Json>) -> Vec<Json> {
    cards.sort_by(|a, b| {
        let key = |item: &Json, k: &str| js_string(item.get(k));
        locale_compare(&key(b, "updatedAt"), &key(a, "updatedAt"))
            .then_with(|| locale_compare(&key(b, "createdAt"), &key(a, "createdAt")))
    });
    cards
}

fn run_source_ranges(value: Option<&Json>) -> DreamResult<Vec<Json>> {
    let mut reasons = Vec::new();
    let ranges = normalize_source_ranges(value, &mut reasons, "sourceRanges", true);
    if !reasons.is_empty() {
        return fail(format!("Invalid dream run source ranges: {}", reasons.join("; ")));
    }
    Ok(ranges)
}

fn candidate_card_ids(value: Option<&Json>) -> DreamResult<Vec<Json>> {
    let items = match value {
        None => return Ok(Vec::new()),
        Some(Json::Arr(items)) => items,
        Some(_) => return fail("candidateCardIds must be an array"),
    };
    let mut ids: Vec<String> = Vec::new();
    for raw in items {
        let id = raw.as_str().map(js_trim).unwrap_or("");
        if id.is_empty() {
            return fail("candidateCardIds entries must be non-empty strings");
        }
        assert_card_id(id)?;
        if !ids.iter().any(|existing| existing == id) {
            ids.push(id.to_owned());
        }
    }
    Ok(ids.into_iter().map(Json::Str).collect())
}

/// `normalizeOptionalProcessId` and the run's optional text fields.
fn optional_text(
    value: Option<&Json>,
    missing_type: String,
    empty: String,
) -> DreamResult<Option<String>> {
    match value {
        None => Ok(None),
        Some(Json::Str(text)) => {
            let trimmed = js_trim(text);
            if trimmed.is_empty() {
                fail(empty)
            } else {
                Ok(Some(trimmed.to_owned()))
            }
        }
        Some(_) => fail(missing_type),
    }
}

fn process_id(value: Option<&Json>, name: &str) -> DreamResult<Option<String>> {
    optional_text(value, format!("{name} must be a string"), format!("{name} must be non-empty"))
}

fn one_of(value: Option<&Json>, allowed: &[&str], message: &str) -> DreamResult<Option<String>> {
    match value {
        None => Ok(None),
        Some(Json::Str(s)) if allowed.contains(&s.as_str()) => Ok(Some(s.clone())),
        Some(_) => fail(message),
    }
}

/// The dream lists on one shared database.
#[derive(Clone)]
pub struct DreamStore {
    database: Database,
}

impl DreamStore {
    /// Creates the `documents` table when it is missing.
    pub fn new(database: Database) -> DreamResult<Self> {
        database.exec(CREATE_DOCUMENTS_TABLE)?;
        Ok(Self { database })
    }

    fn read_list(&self, workspace_id: &str, id: &str) -> DreamResult<Vec<Json>> {
        let row = self.database.prepare(SELECT_DOCUMENT).get(&Parameters::Positional(vec![
            Value::Text(DREAMS_COLLECTION.into()),
            Value::Text(workspace_id.into()),
            Value::Text(id.into()),
        ]))?;
        let Some(Value::Text(json)) = row.as_ref().and_then(|r| r.get("json")) else {
            return Ok(Vec::new());
        };
        match Json::parse(json) {
            Some(Json::Arr(items)) => Ok(items),
            Some(Json::Null) => Ok(Vec::new()),
            Some(_) => {
                fail(format!("Dream {id} record for workspace '{workspace_id}' is not a list"))
            }
            None => {
                fail(format!("Dream {id} record for workspace '{workspace_id}' is not valid JSON"))
            }
        }
    }

    fn write_list(
        &self,
        workspace_id: &str,
        id: &str,
        items: Vec<Json>,
        now_ms: i64,
    ) -> DreamResult<()> {
        self.database.prepare(UPSERT_DOCUMENT).run(&Parameters::Positional(vec![
            Value::Text(DREAMS_COLLECTION.into()),
            Value::Text(workspace_id.into()),
            Value::Text(id.into()),
            Value::Text(Json::Arr(items).stringify()),
            Value::Integer(now_ms),
        ]))?;
        Ok(())
    }

    fn atomically<T>(&self, operation: impl FnOnce() -> DreamResult<T>) -> DreamResult<T> {
        self.database.transaction_with(operation)?
    }

    fn mint_id(clock: &mut dyn DreamClock, prefix: &str, items: &[Json]) -> String {
        loop {
            let id = format!("{prefix}-{}-{}", clock.now_ms(), clock.random_suffix());
            if !items.iter().any(|item| field_str(Some(item), "id") == Some(id.as_str())) {
                return id;
            }
        }
    }

    /// `createRun`: a new running run.
    pub fn create_run(&self, input: &Json, clock: &mut dyn DreamClock) -> DreamResult<Json> {
        let raw = Some(input);
        let workspace_id = js_trim(field_str(raw, "workspaceId").unwrap_or("")).to_owned();
        if workspace_id.is_empty() {
            return fail("workspaceId is required");
        }
        let trigger = match field_str(raw, "trigger") {
            Some(t @ ("manual" | "idle")) => t.to_owned(),
            _ => return fail("Dream run trigger must be manual or idle"),
        };
        let provider = one_of(
            field(raw, "provider"),
            &["copilot", "codex", "claude", "freehand"],
            "Dream run provider must be copilot, codex, claude, or freehand",
        )?;
        let model = optional_text(
            field(raw, "model"),
            "Dream run model must be a string".into(),
            "Dream run model must be non-empty".into(),
        )?;
        let reasoning_effort = one_of(
            field(raw, "reasoningEffort"),
            &["low", "medium", "high", "xhigh"],
            "Dream run reasoningEffort must be low, medium, high, or xhigh",
        )?;
        let timeout_ms = match field(raw, "timeoutMs") {
            None => None,
            Some(Json::Num(n)) if n.is_finite() && *n > 0.0 => Some(n.trunc()),
            Some(_) => return fail("Dream run timeoutMs must be a positive number"),
        };

        self.atomically(|| {
            let mut runs = self.read_list(&workspace_id, "runs")?;
            let id = Self::mint_id(clock, "dream-run", &runs);
            let now_ms = clock.now_ms();
            let mut entries = vec![
                ("id", Json::Str(id)),
                ("workspaceId", string(&workspace_id)),
                ("trigger", Json::Str(trigger)),
                ("status", string("running")),
            ];
            if let Some(provider) = provider.filter(|p| !p.is_empty()) {
                entries.push(("provider", Json::Str(provider)));
            }
            if let Some(model) = model {
                entries.push(("model", Json::Str(model)));
            }
            if let Some(effort) = reasoning_effort.filter(|e| !e.is_empty()) {
                entries.push(("reasoningEffort", Json::Str(effort)));
            }
            if let Some(timeout) = timeout_ms {
                entries.push(("timeoutMs", Json::Num(timeout)));
            }
            entries.extend([
                ("sourceRanges", Json::Arr(Vec::new())),
                ("candidateCardIds", Json::Arr(Vec::new())),
                ("startedAt", Json::Str(iso_from_millis(now_ms))),
            ]);
            let run = object(entries);
            runs.push(run.clone());
            self.write_list(&workspace_id, "runs", runs, now_ms)?;
            Ok(run)
        })
    }

    /// `listRuns`: newest `startedAt` first.
    pub fn list_runs(&self, workspace_id: &str) -> DreamResult<Vec<Json>> {
        let mut runs = self.read_list(workspace_id, "runs")?;
        runs.sort_by(|a, b| {
            locale_compare(&js_string(b.get("startedAt")), &js_string(a.get("startedAt")))
        });
        Ok(runs)
    }

    /// `getRun`.
    pub fn get_run(&self, workspace_id: &str, run_id: &str) -> DreamResult<Option<Json>> {
        assert_card_id(run_id)?;
        let runs = self.read_list(workspace_id, "runs")?;
        Ok(runs.into_iter().find(|run| field_str(Some(run), "id") == Some(run_id)))
    }

    /// `completeRun`.
    pub fn complete_run(
        &self,
        workspace_id: &str,
        run_id: &str,
        input: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let raw = Some(input);
        let source_ranges = run_source_ranges(field(raw, "sourceRanges"))?;
        let card_ids = candidate_card_ids(field(raw, "candidateCardIds"))?;
        let analyzer = process_id(field(raw, "analyzerProcessId"), "analyzerProcessId")?;
        let critic = process_id(field(raw, "criticProcessId"), "criticProcessId")?;
        self.transition_run(workspace_id, run_id, "completed", clock, |run, now| {
            set(run, "status", string("completed"));
            set(run, "sourceRanges", Json::Arr(dedupe_source_ranges(source_ranges)));
            set(run, "candidateCardIds", Json::Arr(card_ids));
            if let Some(id) = analyzer {
                set(run, "analyzerProcessId", Json::Str(id));
            }
            if let Some(id) = critic {
                set(run, "criticProcessId", Json::Str(id));
            }
            set(run, "completedAt", Json::Str(now));
        })
    }

    /// `failRun`.
    pub fn fail_run(
        &self,
        workspace_id: &str,
        run_id: &str,
        input: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let raw = Some(input);
        let error = js_trim(field_str(raw, "error").unwrap_or("")).to_owned();
        if error.is_empty() {
            return fail("error is required");
        }
        let source_ranges = if truthy(field(raw, "sourceRanges")) {
            run_source_ranges(field(raw, "sourceRanges"))?
        } else {
            Vec::new()
        };
        let card_ids = candidate_card_ids(field(raw, "candidateCardIds"))?;
        let analyzer = process_id(field(raw, "analyzerProcessId"), "analyzerProcessId")?;
        let critic = process_id(field(raw, "criticProcessId"), "criticProcessId")?;
        self.transition_run(workspace_id, run_id, "failed", clock, |run, now| {
            set(run, "status", string("failed"));
            set(run, "sourceRanges", Json::Arr(dedupe_source_ranges(source_ranges)));
            set(run, "candidateCardIds", Json::Arr(card_ids));
            if let Some(id) = analyzer {
                set(run, "analyzerProcessId", Json::Str(id));
            }
            if let Some(id) = critic {
                set(run, "criticProcessId", Json::Str(id));
            }
            set(run, "failedAt", Json::Str(now));
            set(run, "error", Json::Str(error));
        })
    }

    fn transition_run(
        &self,
        workspace_id: &str,
        run_id: &str,
        next_status: &str,
        clock: &mut dyn DreamClock,
        build_next: impl FnOnce(&mut Json, String),
    ) -> DreamResult<Json> {
        self.atomically(|| {
            let mut runs = self.read_list(workspace_id, "runs")?;
            let Some(index) = find_index(&runs, run_id)? else {
                return fail(format!("Dream run not found: {run_id}"));
            };
            let current = &runs[index];
            if status_of(current) != Some("running") {
                return fail(format!(
                    "Dream run '{run_id}' is {}; only running dream runs can become {next_status}",
                    js_string(current.get("status"))
                ));
            }
            let now_ms = clock.now_ms();
            let mut next = current.clone();
            build_next(&mut next, iso_from_millis(now_ms));
            runs[index] = next.clone();
            self.write_list(workspace_id, "runs", runs, now_ms)?;
            Ok(next)
        })
    }

    /// `listCoveredSourceRanges`: the ranges of completed runs and of every
    /// card, deduplicated.
    pub fn list_covered_source_ranges(&self, workspace_id: &str) -> DreamResult<Vec<Json>> {
        let runs = self.read_list(workspace_id, "runs")?;
        let cards = self.read_list(workspace_id, "cards")?;
        let mut ranges = Vec::new();
        for run in runs.iter().filter(|run| status_of(run) == Some("completed")) {
            ranges.extend(spread_ranges(run.get("sourceRanges")));
        }
        for card in &cards {
            ranges.extend(spread_ranges(card.get("sourceRanges")));
        }
        Ok(dedupe_source_ranges(ranges))
    }

    /// `createCandidate`.
    pub fn create_candidate(&self, input: &Json, clock: &mut dyn DreamClock) -> DreamResult<Json> {
        let candidate = prefilter_candidate(input).map_err(DreamError::Prefilter)?;
        let c = Some(&candidate);
        let workspace_id = field_str(c, "workspaceId").unwrap_or("").to_owned();
        self.atomically(|| {
            let mut cards = self.read_list(&workspace_id, "cards")?;
            let id = Self::mint_id(clock, "dream", &cards);
            let now_ms = clock.now_ms();
            let now = iso_from_millis(now_ms);
            let copy = |key: &str| field(c, key).cloned().unwrap_or(Json::Null);
            let mut entries = vec![("id", Json::Str(id)), ("workspaceId", string(&workspace_id))];
            if let Some(run_id) = field(c, "runId") {
                entries.push(("runId", run_id.clone()));
            }
            entries.push(("category", copy("category")));
            entries.push(("status", string("candidate")));
            for key in [
                "sourceRanges",
                "observedPattern",
                "whyItMatters",
                "recommendation",
                "expectedImpact",
                "confidence",
                "dedupFingerprint",
                "notAlreadyCoveredRationale",
            ] {
                entries.push((key, copy(key)));
            }
            for key in ["criticRationale", "dedupRationale"] {
                if let Some(value) = field(c, key) {
                    entries.push((key, value.clone()));
                }
            }
            entries.push(("createdAt", Json::Str(now.clone())));
            entries.push(("updatedAt", Json::Str(now)));
            let card = object(entries);
            cards.push(card.clone());
            self.write_list(&workspace_id, "cards", cards, now_ms)?;
            Ok(card)
        })
    }

    /// `listCards`: the review-visible cards, every card with
    /// `include_hidden`, or the given statuses; newest update first.
    pub fn list_cards(
        &self,
        workspace_id: &str,
        include_hidden: bool,
        statuses: Option<&Json>,
    ) -> DreamResult<Vec<Json>> {
        let wanted: Vec<String> = match statuses {
            value if !truthy(value) => {
                if include_hidden {
                    DREAM_CARD_STATUSES.iter().map(|s| (*s).to_owned()).collect()
                } else {
                    DREAM_REVIEW_VISIBLE_STATUSES.iter().map(|s| (*s).to_owned()).collect()
                }
            }
            Some(Json::Arr(list)) => check_statuses(list)?,
            Some(single) => check_statuses(std::slice::from_ref(single))?,
            None => unreachable!("an absent value is not truthy"),
        };
        let cards = self.read_list(workspace_id, "cards")?;
        Ok(sort_cards(
            cards
                .into_iter()
                .filter(|card| status_of(card).is_some_and(|s| wanted.iter().any(|w| w == s)))
                .collect(),
        ))
    }

    /// `getCard`.
    pub fn get_card(&self, workspace_id: &str, card_id: &str) -> DreamResult<Option<Json>> {
        assert_card_id(card_id)?;
        let cards = self.read_list(workspace_id, "cards")?;
        Ok(cards.into_iter().find(|card| field_str(Some(card), "id") == Some(card_id)))
    }

    /// `findCardsByFingerprint`.
    pub fn find_cards_by_fingerprint(
        &self,
        workspace_id: &str,
        fingerprint: &Json,
    ) -> DreamResult<Vec<Json>> {
        let Some(normalized) = normalize_provided_fingerprint(Some(fingerprint), &mut Vec::new())
        else {
            return Ok(Vec::new());
        };
        let cards = self.read_list(workspace_id, "cards")?;
        Ok(sort_cards(
            cards
                .into_iter()
                .filter(|card| {
                    field_str(Some(card), "dedupFingerprint") == Some(normalized.as_str())
                })
                .collect(),
        ))
    }

    /// `promoteCandidate`: visible, or superseded by an earlier reviewed card
    /// with the same fingerprint.
    pub fn promote_candidate(
        &self,
        workspace_id: &str,
        card_id: &str,
        options: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let o = Some(options);
        self.atomically(|| {
            let mut cards = self.read_list(workspace_id, "cards")?;
            let Some(index) = find_index(&cards, card_id)? else {
                return fail(format!("Dream card not found: {card_id}"));
            };
            let current = &cards[index];
            if status_of(current) != Some("candidate") {
                return fail(format!(
                    "Dream card '{card_id}' is {}; only candidate cards can become visible",
                    js_string(current.get("status"))
                ));
            }
            let now_ms = clock.now_ms();
            let now = Json::Str(iso_from_millis(now_ms));
            let current_id = current.get("id");
            let duplicate = cards.iter().find(|card| {
                !strict_equal(card.get("id"), current_id)
                    && strict_equal(card.get("dedupFingerprint"), current.get("dedupFingerprint"))
                    && status_of(card) != Some("candidate")
            });
            let mut next = current.clone();
            if let Some(duplicate) = duplicate {
                let duplicate_id = duplicate.get("id").cloned().unwrap_or(Json::Null);
                set(&mut next, "status", string("superseded"));
                set(&mut next, "supersededAt", now.clone());
                let rationale = match field(o, "dedupRationale") {
                    None | Some(Json::Null) => Json::Str(format!(
                        "Duplicate of prior dream card {}",
                        js_string(duplicate.get("id"))
                    )),
                    Some(value) => value.clone(),
                };
                set(&mut next, "supersededByCardId", duplicate_id);
                set(&mut next, "dedupRationale", rationale);
                if truthy(field(o, "criticRationale")) {
                    set(
                        &mut next,
                        "criticRationale",
                        field(o, "criticRationale").cloned().unwrap_or(Json::Null),
                    );
                }
            } else {
                set(&mut next, "status", string("visible"));
                set(&mut next, "visibleAt", now.clone());
                for key in ["criticRationale", "dedupRationale"] {
                    if truthy(field(o, key)) {
                        set(&mut next, key, field(o, key).cloned().unwrap_or(Json::Null));
                    }
                }
            }
            set(&mut next, "updatedAt", now);
            cards[index] = next.clone();
            self.write_list(workspace_id, "cards", cards, now_ms)?;
            Ok(next)
        })
    }

    /// `approveCard`.
    pub fn approve_card(
        &self,
        workspace_id: &str,
        card_id: &str,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        self.transition_visible_card(workspace_id, card_id, "approved", clock, |card, now| {
            set(card, "status", string("approved"));
            set(card, "approvedAt", now.clone());
            set(card, "updatedAt", now);
        })
    }

    /// `dismissCard`.
    pub fn dismiss_card(
        &self,
        workspace_id: &str,
        card_id: &str,
        options: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let rationale = field(Some(options), "dedupRationale").filter(|v| truthy(Some(v))).cloned();
        self.transition_visible_card(workspace_id, card_id, "dismissed", clock, |card, now| {
            set(card, "status", string("dismissed"));
            set(card, "dismissedAt", now.clone());
            if let Some(rationale) = rationale {
                set(card, "dedupRationale", rationale);
            }
            set(card, "updatedAt", now);
        })
    }

    fn transition_visible_card(
        &self,
        workspace_id: &str,
        card_id: &str,
        next_status: &str,
        clock: &mut dyn DreamClock,
        build_next: impl FnOnce(&mut Json, Json),
    ) -> DreamResult<Json> {
        self.atomically(|| {
            let mut cards = self.read_list(workspace_id, "cards")?;
            let Some(index) = find_index(&cards, card_id)? else {
                return fail(format!("Dream card not found: {card_id}"));
            };
            let current = &cards[index];
            if status_of(current) != Some("visible") {
                return fail(format!(
                    "Dream card '{card_id}' is {}; only visible cards can be marked {next_status}",
                    js_string(current.get("status"))
                ));
            }
            let now_ms = clock.now_ms();
            let mut next = current.clone();
            build_next(&mut next, Json::Str(iso_from_millis(now_ms)));
            cards[index] = next.clone();
            self.write_list(workspace_id, "cards", cards, now_ms)?;
            Ok(next)
        })
    }

    /// `convertCard`: links a visible or approved card to the artifact made
    /// from it.
    pub fn convert_card(
        &self,
        workspace_id: &str,
        card_id: &str,
        conversion: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let artifact_id =
            js_trim(field_str(Some(conversion), "artifactId").unwrap_or("")).to_owned();
        if artifact_id.is_empty() {
            return fail("conversion.artifactId is required");
        }
        let artifact_url =
            field_str(Some(conversion), "artifactUrl").map(js_trim).filter(|u| !u.is_empty());
        self.atomically(|| {
            let mut cards = self.read_list(workspace_id, "cards")?;
            let Some(index) = find_index(&cards, card_id)? else {
                return fail(format!("Dream card not found: {card_id}"));
            };
            let current = &cards[index];
            if !matches!(status_of(current), Some("visible" | "approved")) {
                return fail(format!(
                    "Dream card '{card_id}' is {}; only visible or approved cards can be converted",
                    js_string(current.get("status"))
                ));
            }
            let now_ms = clock.now_ms();
            let now = Json::Str(iso_from_millis(now_ms));
            let mut link = match conversion {
                Json::Obj(_) => conversion.clone(),
                _ => Json::Obj(Vec::new()),
            };
            set(&mut link, "artifactId", Json::Str(artifact_id));
            match artifact_url {
                Some(url) => set(&mut link, "artifactUrl", string(url)),
                // `artifactUrl: undefined`, which `JSON.stringify` leaves out.
                None => remove(&mut link, "artifactUrl"),
            }
            set(&mut link, "createdAt", now.clone());
            let mut next = current.clone();
            set(&mut next, "status", string("converted"));
            set(&mut next, "conversion", link);
            set(&mut next, "convertedAt", now.clone());
            set(&mut next, "updatedAt", now);
            cards[index] = next.clone();
            self.write_list(workspace_id, "cards", cards, now_ms)?;
            Ok(next)
        })
    }

    /// `markSuperseded`.
    pub fn mark_superseded(
        &self,
        workspace_id: &str,
        card_id: &str,
        options: &Json,
        clock: &mut dyn DreamClock,
    ) -> DreamResult<Json> {
        let o = Some(options);
        let by = field(o, "supersededByCardId").filter(|v| truthy(Some(v))).cloned();
        if by.as_ref().and_then(Json::as_str) == Some(card_id) {
            return fail("A dream card cannot supersede itself");
        }
        let rationale = js_trim(field_str(o, "dedupRationale").unwrap_or("")).to_owned();
        if rationale.is_empty() {
            return fail("dedupRationale is required");
        }
        self.atomically(|| {
            let mut cards = self.read_list(workspace_id, "cards")?;
            let Some(index) = find_index(&cards, card_id)? else {
                return fail(format!("Dream card not found: {card_id}"));
            };
            let current = &cards[index];
            if !matches!(status_of(current), Some("candidate" | "visible")) {
                return fail(format!(
                    "Dream card '{card_id}' is {}; only candidate or visible cards can be superseded",
                    js_string(current.get("status"))
                ));
            }
            let now_ms = clock.now_ms();
            let now = Json::Str(iso_from_millis(now_ms));
            let mut next = current.clone();
            set(&mut next, "status", string("superseded"));
            set(&mut next, "supersededAt", now.clone());
            if let Some(by) = by {
                set(&mut next, "supersededByCardId", by);
            }
            set(&mut next, "dedupRationale", Json::Str(rationale));
            set(&mut next, "updatedAt", now);
            cards[index] = next.clone();
            self.write_list(workspace_id, "cards", cards, now_ms)?;
            Ok(next)
        })
    }
}

/// A record's `sourceRanges` list (none when it holds no list).
fn spread_ranges(value: Option<&Json>) -> Vec<Json> {
    match value {
        Some(Json::Arr(items)) => items.clone(),
        _ => Vec::new(),
    }
}

fn check_statuses(list: &[Json]) -> DreamResult<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for status in list {
        match status.as_str() {
            Some(s) if is_dream_status(s) => {
                if !out.iter().any(|o| o == s) {
                    out.push(s.to_owned());
                }
            }
            _ => return fail(format!("Invalid dream card status: {}", js_string(Some(status)))),
        }
    }
    Ok(out)
}
