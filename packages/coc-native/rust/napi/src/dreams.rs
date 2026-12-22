//! N-API bindings for coc's dreams (`core::dreams`): the `dreams` documents
//! collection with its card and run transitions, the candidate prefilter, the
//! analyzer and critic prompts and answers, the conversation selection and
//! the idle check. Values cross as JSON text so stored key order survives;
//! store and parse failures come back as `{ "error", "reasons"? }` envelopes
//! that `src/dreams.ts` throws as the old errors. `src/dreams.ts` wraps them.

use std::sync::Mutex;

use coc_native_core::dreams::store::{DreamClock, DreamError, DreamStore, FixedClock, SystemClock};
use coc_native_core::dreams::{analysis, candidate, idle, selection};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn parse(text: &str) -> Result<Json> {
    Json::parse(text)
        .ok_or_else(|| Error::new(Status::InvalidArg, "dreams: argument is not valid JSON"))
}

fn object(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// `{ ok }`, or `{ error, reasons? }` for a failure the caller throws.
fn envelope(result: std::result::Result<Json, DreamError>) -> Result<String> {
    Ok(match result {
        Ok(value) => object(vec![("ok", value)]).stringify(),
        Err(DreamError::Sqlite(error)) => return Err(to_napi_error(error)),
        Err(error @ DreamError::Message(_)) => {
            object(vec![("error", Json::Str(error.to_string()))]).stringify()
        }
        Err(DreamError::Prefilter(reasons)) => object(vec![
            ("error", Json::Str(candidate::prefilter_error_message(&reasons))),
            ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
        ])
        .stringify(),
    })
}

fn message_envelope(result: std::result::Result<Json, String>) -> Result<String> {
    envelope(result.map_err(DreamError::Message))
}

/// The dream lists over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeDreamStoreHandle {
    store: DreamStore,
    test_clock: Mutex<Option<FixedClock>>,
}

#[napi]
impl NativeDreamStoreHandle {
    /// Creates the `documents` table when it is missing.
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let store = DreamStore::new(database.database.clone()).map_err(|error| match error {
            DreamError::Sqlite(error) => to_napi_error(error),
            other => Error::new(Status::GenericFailure, other.to_string()),
        })?;
        Ok(Self { store, test_clock: Mutex::new(None) })
    }

    /// Pins `Date.now()` and the id suffixes of the next operations (golden
    /// replays); `null` returns to the wall clock.
    #[napi]
    pub fn set_clock_for_testing(&self, now_ms: Option<f64>, suffixes: Option<Vec<String>>) {
        let mut clock = self.test_clock.lock().unwrap_or_else(|e| e.into_inner());
        *clock = now_ms.map(|now| FixedClock {
            now_ms: now as i64,
            suffixes: suffixes.unwrap_or_default().into(),
        });
    }

    fn with_clock<T>(&self, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T {
        let mut pinned = self.test_clock.lock().unwrap_or_else(|e| e.into_inner());
        match pinned.as_mut() {
            Some(clock) => operation(clock),
            None => operation(&mut SystemClock),
        }
    }

    /// The JSON of one operation's arguments, answered as an envelope.
    /// `op` is the TypeScript method name; `args` its arguments as a JSON
    /// array.
    #[napi]
    pub fn call_json(&self, op: String, args_json: String) -> Result<String> {
        let args = parse(&args_json)?;
        let args = args.as_array().unwrap_or(&[]);
        let empty = Json::Obj(Vec::new());
        let arg = |i: usize| args.get(i).unwrap_or(&empty);
        let s = |i: usize| args.get(i).and_then(Json::as_str).unwrap_or("");
        let opt = |value: Option<Json>| value.unwrap_or(Json::Null);
        let list = |items: Vec<Json>| Json::Arr(items);
        let store = &self.store;
        let result = self.with_clock(|clock| -> std::result::Result<Json, DreamError> {
            Ok(match op.as_str() {
                "createRun" => store.create_run(arg(0), clock)?,
                "listRuns" => list(store.list_runs(s(0))?),
                "getRun" => opt(store.get_run(s(0), s(1))?),
                "completeRun" => store.complete_run(s(0), s(1), arg(2), clock)?,
                "failRun" => store.fail_run(s(0), s(1), arg(2), clock)?,
                "listCoveredSourceRanges" => list(store.list_covered_source_ranges(s(0))?),
                "createCandidate" => store.create_candidate(arg(0), clock)?,
                "listCards" => {
                    let options = arg(1);
                    let include_hidden =
                        matches!(options.get("includeHidden"), Some(Json::Bool(true)));
                    list(store.list_cards(s(0), include_hidden, options.get("statuses"))?)
                }
                "getCard" => opt(store.get_card(s(0), s(1))?),
                "findCardsByFingerprint" => list(
                    store.find_cards_by_fingerprint(s(0), args.get(1).unwrap_or(&Json::Null))?,
                ),
                "promoteCandidate" => store.promote_candidate(s(0), s(1), arg(2), clock)?,
                "approveCard" => store.approve_card(s(0), s(1), clock)?,
                "dismissCard" => store.dismiss_card(s(0), s(1), arg(2), clock)?,
                "convertCard" => store.convert_card(s(0), s(1), arg(2), clock)?,
                "markSuperseded" => store.mark_superseded(s(0), s(1), arg(2), clock)?,
                other => {
                    return Err(DreamError::Message(format!(
                        "Unknown dream store operation: {other}"
                    )))
                }
            })
        });
        envelope(result)
    }
}

/// `prefilterDreamCandidate` as JSON: `{ accepted, candidate | reasons }`.
#[napi]
pub fn dreams_prefilter_candidate(input_json: String) -> Result<String> {
    let input = parse(&input_json)?;
    Ok(match candidate::prefilter_candidate(&input) {
        Ok(candidate) => object(vec![("accepted", Json::Bool(true)), ("candidate", candidate)]),
        Err(reasons) => object(vec![
            ("accepted", Json::Bool(false)),
            ("reasons", Json::Arr(reasons.into_iter().map(Json::Str).collect())),
        ]),
    }
    .stringify())
}

/// `buildDreamDedupFingerprint`.
#[napi]
pub fn dreams_build_dedup_fingerprint(
    category: String,
    observed_pattern: String,
    recommendation: String,
) -> String {
    candidate::build_dedup_fingerprint(&category, &observed_pattern, &recommendation)
}

/// `buildDreamAnalysisPrompt` over its options' JSON.
#[napi]
pub fn dreams_build_analysis_prompt(options_json: String) -> Result<String> {
    Ok(analysis::build_analysis_prompt(&parse(&options_json)?))
}

/// `buildDreamCriticPrompt` over its options' JSON.
#[napi]
pub fn dreams_build_critic_prompt(options_json: String) -> Result<String> {
    Ok(analysis::build_critic_prompt(&parse(&options_json)?))
}

/// `normalizeDreamAnalysisCandidates`, as an envelope.
#[napi]
pub fn dreams_normalize_analysis_candidates(raw: String, options_json: String) -> Result<String> {
    message_envelope(analysis::normalize_analysis_candidates(&raw, &parse(&options_json)?))
}

/// `parseDreamCriticResponse`, as an envelope.
#[napi]
pub fn dreams_parse_critic_response(raw: String) -> Result<String> {
    message_envelope(analysis::parse_critic_response(&raw).map(Json::Arr))
}

/// The critic's answer applied to the normalized candidates, as an
/// envelope of `{ accepted, rejected }`.
#[napi]
pub fn dreams_apply_critic_response(candidates_json: String, raw: String) -> Result<String> {
    let candidates = parse(&candidates_json)?;
    message_envelope(analysis::apply_critic_response(candidates.as_array().unwrap_or(&[]), &raw))
}

/// The selection plan, as an envelope.
#[napi]
pub fn dreams_plan_selection(options_json: String) -> Result<String> {
    message_envelope(selection::plan_selection(&parse(&options_json)?))
}

/// Why an entry is skipped before its turns are read, or `null`.
#[napi]
pub fn dreams_screen_entry(workspace_id: String, entry_json: String) -> Result<Option<String>> {
    Ok(selection::screen_entry(&workspace_id, &parse(&entry_json)?).map(str::to_owned))
}

/// One entry's eligible conversation or skip reason, as an envelope.
#[napi]
pub fn dreams_build_conversation(
    workspace_id: String,
    entry_json: String,
    turns_json: String,
    covered_json: String,
) -> Result<String> {
    let entry = parse(&entry_json)?;
    let turns = parse(&turns_json)?;
    let covered = parse(&covered_json)?;
    message_envelope(selection::build_conversation(
        &workspace_id,
        &entry,
        turns.as_array().unwrap_or(&[]),
        covered.as_array().unwrap_or(&[]),
    ))
}

/// The idle check's decision from what the caller read.
#[napi]
pub fn dreams_check_idle_readiness(input_json: String) -> Result<String> {
    Ok(idle::check_idle_readiness(&parse(&input_json)?).stringify())
}

/// The run and scheduler limits.
#[napi]
pub fn dreams_resolve_limits(input_json: String) -> Result<String> {
    Ok(idle::resolve_limits(&parse(&input_json)?).stringify())
}
