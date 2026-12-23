//! N-API bindings for coc's dreams (`core::dreams`): the `dreams` documents
//! collection with its card and run transitions, a whole dream run, the
//! candidate prefilter and the idle check. Values cross as JSON text so stored key order survives;
//! store and parse failures come back as `{ "error", "reasons"? }` envelopes
//! that `src/dreams.ts` throws as the old errors. `src/dreams.ts` wraps them.

use std::sync::{Arc, Mutex};

use coc_native_core::dreams::run::{self, DreamAsk, DreamHost, HostError, RunError};
use coc_native_core::dreams::store::{DreamClock, DreamError, DreamStore, FixedClock, SystemClock};
use coc_native_core::dreams::{candidate, idle};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Env, Function, Promise, PromiseRaw};
use napi::threadsafe_function::ThreadsafeFunction;
use napi::tokio::runtime::Handle;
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

/// Time and id suffixes pinned for tests; the wall clock when unset.
type TestClock = Arc<Mutex<Option<FixedClock>>>;

fn with_clock<T>(clock: &TestClock, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T {
    let mut pinned = clock.lock().unwrap_or_else(|e| e.into_inner());
    match pinned.as_mut() {
        Some(clock) => operation(clock),
        None => operation(&mut SystemClock),
    }
}

type HostCall = ThreadsafeFunction<String, Promise<String>, String, Status, false>;

/// Asks the caller of a run, from the run's worker thread.
struct Host {
    runtime: Handle,
    ask: HostCall,
    clock: TestClock,
}

impl DreamHost for Host {
    fn ask(&mut self, ask: DreamAsk) -> std::result::Result<Json, HostError> {
        let (kind, value) = match ask {
            DreamAsk::Changed(run) => ("changed", run.clone()),
            DreamAsk::Chats(query) => ("chats", query),
            DreamAsk::Turns(id) => ("turns", Json::Str(id.to_owned())),
            DreamAsk::Step(request) => ("step", request.clone()),
        };
        let request = object(vec![("kind", Json::Str(kind.to_owned())), ("value", value)]);
        let answer = async { self.ask.call_async(request.stringify()).await?.await };
        let answer = self.runtime.block_on(answer).map_err(|e| HostError {
            id: None,
            message: e.reason.to_string(),
            process_id: None,
        })?;
        let answer = Json::parse(&answer).unwrap_or(Json::Null);
        let text = |key: &str| answer.get(key).and_then(Json::as_str).map(str::to_owned);
        match answer.get("thrown") {
            Some(Json::Num(id)) => Err(HostError {
                id: Some(*id as u32),
                message: text("message").unwrap_or_default(),
                process_id: text("processId"),
            }),
            _ => Ok(answer.get("ok").cloned().unwrap_or(Json::Null)),
        }
    }

    fn store<T>(&mut self, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T {
        with_clock(&self.clock, operation)
    }
}

/// The dream lists over one shared `NativeDatabaseHandle`.
#[napi]
pub struct NativeDreamStoreHandle {
    store: DreamStore,
    test_clock: TestClock,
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
        Ok(Self { store, test_clock: TestClock::default() })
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

    /// One dream run (see `core::dreams::run::run`) on a worker thread, as an
    /// envelope of the queue task's result, or `{ thrown }` with the number of
    /// the error `ask` answered. `ask` gets `{ kind, value }` JSON text and
    /// answers `{ ok }` or `{ thrown, message, processId? }`.
    #[napi(
        ts_args_type = "jobJson: string, ask: (request: string) => Promise<string>",
        ts_return_type = "Promise<string>"
    )]
    pub fn run<'env>(
        &self,
        env: &'env Env,
        job_json: String,
        ask: Function<'_, String, Promise<String>>,
    ) -> Result<PromiseRaw<'env, String>> {
        let job = parse(&job_json)?;
        let ask = ask.build_threadsafe_function().callee_handled::<false>().build()?;
        let (store, clock) = (self.store.clone(), self.test_clock.clone());
        env.spawn_future(async move {
            let mut host = Host { runtime: Handle::current(), ask, clock };
            napi::tokio::task::spawn_blocking(move || match run::run(&mut host, &store, &job) {
                Ok(result) => envelope(Ok(result)),
                Err(RunError::Dream(error)) => envelope(Err(error)),
                Err(RunError::Host(HostError { id: Some(id), .. })) => {
                    Ok(object(vec![("thrown", Json::Num(id.into()))]).stringify())
                }
                Err(RunError::Host(error)) => envelope(Err(DreamError::Message(error.message))),
            })
            .await
            .map_err(|e| Error::from_reason(e.to_string()))?
        })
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
        let result =
            with_clock(&self.test_clock, |clock| -> std::result::Result<Json, DreamError> {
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
                        store
                            .find_cards_by_fingerprint(s(0), args.get(1).unwrap_or(&Json::Null))?,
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
