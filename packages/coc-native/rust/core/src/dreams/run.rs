//! One dream run: pick the chats it may read, ask the analyzer step for
//! candidates and the critic step for a verdict on each, turn the accepted
//! ones into visible cards, and record the outcome. The caller reads the
//! chats and runs the AI steps ([`DreamHost`]).

use super::store::{DreamClock, DreamError, DreamResult, DreamStore};
use super::{analysis, field, field_str, idle, number, object, selection, set, string, truthy};
use crate::transcripts::json::Json;

/// How long an analyzer or critic step may take by default: an hour.
pub const DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS: f64 = 3_600_000.0;

/// What a run asks its caller.
pub enum DreamAsk<'a> {
    /// The run record was written.
    Changed(&'a Json),
    /// The newest completed chats: `{ workspaceId, status, limit }` to index
    /// entries.
    Chats(Json),
    /// A chat's turns, or `null` when it is gone.
    Turns(&'a str),
    /// Run the `analyzer` or `critic` step: its request to
    /// `{ processId, response }`.
    Step(&'a Json),
}

/// The caller could not answer.
#[derive(Debug)]
pub struct HostError {
    /// Which of the caller's errors this is, when it threw one.
    pub id: Option<u32>,
    pub message: String,
    /// The process of a step that failed after it started.
    pub process_id: Option<String>,
}

pub trait DreamHost {
    fn ask(&mut self, ask: DreamAsk) -> Result<Json, HostError>;
    /// One store operation at the host's clock.
    fn store<T>(&mut self, operation: impl FnOnce(&mut dyn DreamClock) -> T) -> T;
}

#[derive(Debug)]
pub enum RunError {
    Dream(DreamError),
    Host(HostError),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Dream(error) => error.fmt(f),
            Self::Host(error) => f.write_str(&error.message),
        }
    }
}

impl From<DreamError> for RunError {
    fn from(error: DreamError) -> Self {
        Self::Dream(error)
    }
}

impl From<String> for RunError {
    fn from(message: String) -> Self {
        Self::Dream(DreamError::Message(message))
    }
}

impl From<HostError> for RunError {
    fn from(error: HostError) -> Self {
        Self::Host(error)
    }
}

fn list<'a>(value: &'a Json, key: &str) -> &'a [Json] {
    value.get(key).and_then(Json::as_array).unwrap_or(&[])
}

fn count(n: usize) -> Json {
    Json::Num(n as f64)
}

/// The set (truthy) `keys` of `from`.
fn given<'k>(from: &Json, keys: &[&'k str]) -> Vec<(&'k str, Json)> {
    keys.iter()
        .filter_map(|key| from.get(key).filter(|v| truthy(Some(v))).map(|v| (*key, v.clone())))
        .collect()
}

fn source_ranges(selection: &Json) -> Vec<Json> {
    list(selection, "conversations")
        .iter()
        .flat_map(|conversation| list(conversation, "sourceRanges").iter().cloned())
        .collect()
}

/// The finished chats of a workspace with turns outside `coveredRanges`:
/// `{ workspaceId, limit?, coveredRanges? }` to `{ workspaceId,
/// conversations, scannedProcessCount, skipped }`.
pub fn select(host: &mut impl DreamHost, options: &Json) -> Result<Json, RunError> {
    let plan = selection::plan_selection(options)?;
    let workspace_id = field_str(Some(&plan), "workspaceId").unwrap_or_default();
    let limit = number(plan.get("limit")).unwrap_or_default();
    let entries = host.ask(DreamAsk::Chats(object(vec![
        ("workspaceId", string(workspace_id)),
        ("status", string("completed")),
        ("limit", Json::Num(number(plan.get("fetchLimit")).unwrap_or_default())),
    ])))?;
    let entries = entries.as_array().unwrap_or(&[]);

    let mut skipped = [
        ("wrongWorkspace", 0),
        ("nonCompleted", 0),
        ("archived", 0),
        ("missingProcess", 0),
        ("noVisibleTurns", 0),
        ("fullyCovered", 0),
    ];
    let mut skip = |reason: &str| {
        if let Some((_, n)) = skipped.iter_mut().find(|(key, _)| *key == reason) {
            *n += 1;
        }
    };
    let mut conversations = Vec::new();
    for entry in entries {
        if let Some(reason) = selection::screen_entry(workspace_id, entry) {
            skip(reason);
            continue;
        }
        let id = field_str(Some(entry), "id").unwrap_or_default();
        let turns = host.ask(DreamAsk::Turns(id))?;
        let Some(turns) = turns.as_array() else {
            skip("missingProcess");
            continue;
        };
        let covered = list(&plan, "coveredRanges")
            .iter()
            .filter_map(Json::as_array)
            .find(|pair| pair[0].as_str() == Some(id))
            .and_then(|pair| pair[1].as_array())
            .unwrap_or(&[]);
        let outcome = selection::build_conversation(workspace_id, entry, turns, covered)?;
        if let Some(reason) = field_str(Some(&outcome), "skip") {
            skip(reason);
            continue;
        }
        conversations.extend(outcome.get("conversation").cloned());
        if conversations.len() as f64 >= limit {
            break;
        }
    }
    Ok(object(vec![
        ("workspaceId", string(workspace_id)),
        ("conversations", Json::Arr(conversations)),
        ("scannedProcessCount", count(entries.len())),
        ("skipped", object(skipped.into_iter().map(|(key, n)| (key, count(n))).collect())),
    ]))
}

/// The processes of a run's AI steps, known as soon as a step has started.
#[derive(Default)]
pub struct StepProcesses {
    analyzer: Option<String>,
    critic: Option<String>,
}

impl StepProcesses {
    fn fields(&self) -> Vec<(&'static str, Json)> {
        [("analyzerProcessId", &self.analyzer), ("criticProcessId", &self.critic)]
            .into_iter()
            .filter_map(|(key, id)| {
                id.as_deref().filter(|id| !id.is_empty()).map(|id| (key, string(id)))
            })
            .collect()
    }
}

/// Run one AI step; its process lands in `process` even when it fails.
fn step(
    host: &mut impl DreamHost,
    request: &Json,
    process: &mut Option<String>,
) -> Result<String, HostError> {
    match host.ask(DreamAsk::Step(request)) {
        Ok(answer) => {
            *process = field_str(Some(&answer), "processId").map(str::to_owned);
            Ok(field_str(Some(&answer), "response").unwrap_or_default().to_owned())
        }
        Err(error) => {
            process.clone_from(&error.process_id);
            Err(error)
        }
    }
}

/// The analyzer step over a selection, then the critic step over the
/// candidates that pass the prefilter. `options` holds `workspaceId`,
/// `selection`, and optionally `runId`, `existingCards`, `relatedRecords`,
/// the policy (`confidenceThreshold`, `maxCandidates`) and what the steps run
/// with (`timeoutMs`, `parentProcessId`, `provider`, `model`,
/// `reasoningEffort`).
pub fn analyze(
    host: &mut impl DreamHost,
    options: &Json,
    processes: &mut StepProcesses,
) -> Result<Json, RunError> {
    let workspace_id = super::js_trim(field_str(Some(options), "workspaceId").unwrap_or_default());
    if workspace_id.is_empty() {
        return Err("workspaceId is required".to_owned().into());
    }
    let selection = options.get("selection").unwrap_or(&Json::Null);
    let selected = field_str(Some(selection), "workspaceId").unwrap_or_default();
    if selected != workspace_id {
        return Err(format!(
            "Dream selection workspace '{selected}' does not match '{workspace_id}'"
        )
        .into());
    }

    let ranges = source_ranges(selection);
    let result = |processes: &StepProcesses, accepted, rejected, raw: Json, deterministic| {
        let mut entries = processes.fields();
        entries.extend([
            ("candidates", accepted),
            ("rejected", rejected),
            ("rawCandidateCount", raw),
            ("deterministicCandidateCount", count(deterministic)),
            ("sourceRanges", Json::Arr(ranges.clone())),
        ]);
        object(entries)
    };
    if ranges.is_empty() {
        return Ok(result(processes, Json::Arr(vec![]), Json::Arr(vec![]), count(0), 0));
    }

    let copy = |keys: &[&'static str]| -> Vec<(&'static str, Json)> {
        keys.iter().filter_map(|key| options.get(key).map(|v| (*key, v.clone()))).collect()
    };
    let policy = copy(&["confidenceThreshold", "maxCandidates"]);
    let mut request = vec![
        ("purpose", string("analyzer")),
        ("workspaceId", string(workspace_id)),
        ("runId", options.get("runId").cloned().unwrap_or_else(|| string("dream-run"))),
    ];
    let mut prompt = vec![("workspaceId", string(workspace_id))];
    prompt.extend(copy(&["runId", "selection"]));
    prompt.push(("policy", object(policy.clone())));
    request.push(("prompt", Json::Str(analysis::build_analysis_prompt(&object(prompt)))));
    let timeout = number(options.get("timeoutMs")).unwrap_or(DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS);
    request.push(("timeoutMs", Json::Num(timeout)));
    request.extend(given(options, &["parentProcessId", "provider", "model", "reasoningEffort"]));
    let mut request = object(request);
    let answer = step(host, &request, &mut processes.analyzer)?;

    let mut normalize = vec![("workspaceId", string(workspace_id))];
    normalize.extend(given(options, &["runId"]));
    normalize.push(("allowedSourceRanges", Json::Arr(ranges.clone())));
    normalize.extend(policy);
    let normalized = analysis::normalize_analysis_candidates(&answer, &object(normalize))?;
    let candidates = list(&normalized, "candidates");
    let mut rejected = list(&normalized, "rejected").to_vec();
    let raw = normalized.get("rawCandidateCount").cloned().unwrap_or(Json::Null);
    if candidates.is_empty() {
        return Ok(result(processes, Json::Arr(vec![]), Json::Arr(rejected), raw, 0));
    }

    let mut prompt = vec![("candidates", Json::Arr(candidates.to_vec()))];
    prompt.extend(copy(&["existingCards", "relatedRecords"]));
    set(&mut request, "purpose", string("critic"));
    set(&mut request, "prompt", Json::Str(analysis::build_critic_prompt(&object(prompt))));
    if let Some(analyzer) = &processes.analyzer {
        set(&mut request, "analyzerProcessId", string(analyzer));
    }
    let answer = step(host, &request, &mut processes.critic)?;
    let critic = analysis::apply_critic_response(candidates, &answer)?;
    rejected.extend(list(&critic, "rejected").iter().cloned());
    let accepted = critic.get("accepted").cloned().unwrap_or(Json::Null);
    Ok(result(processes, accepted, Json::Arr(rejected), raw, candidates.len()))
}

fn changed(host: &mut impl DreamHost, run: DreamResult<Json>) -> Result<Json, RunError> {
    let run = run?;
    host.ask(DreamAsk::Changed(&run))?;
    Ok(run)
}

/// Run a dream over a workspace. `job` is `{ workspaceId, trigger, provider?,
/// model?, reasoningEffort?, timeoutMs?, conversationLimit?,
/// confidenceThreshold?, maxCandidates?, parentProcessId? }`; answers the
/// queue task's result. A failure is recorded on the run before it is
/// returned.
pub fn run(host: &mut impl DreamHost, store: &DreamStore, job: &Json) -> Result<Json, RunError> {
    let workspace_id = field_str(Some(job), "workspaceId").unwrap_or_default();
    let mut job = job.clone();
    if job.get("timeoutMs").is_none() {
        set(&mut job, "timeoutMs", Json::Num(DEFAULT_DREAM_ANALYSIS_TIMEOUT_MS));
    }
    let mut input = vec![("workspaceId", string(workspace_id))];
    input.extend(field(Some(&job), "trigger").map(|trigger| ("trigger", trigger.clone())));
    input.extend(given(&job, &["provider", "model", "reasoningEffort"]));
    input.extend(job.get("timeoutMs").map(|timeout| ("timeoutMs", timeout.clone())));
    let input = object(input);
    let created = host.store(|clock| store.create_run(&input, clock));
    let created = changed(host, created)?;
    let run_id = field_str(Some(&created), "id").unwrap_or_default();

    let mut progress = Progress::default();
    let error = match dream(host, store, &job, run_id, &mut progress) {
        Ok(result) => return Ok(result),
        Err(error) => error,
    };
    let mut failure =
        vec![("error", string(&error.to_string())), ("sourceRanges", Json::Arr(progress.ranges))];
    failure.push(("candidateCardIds", Json::Arr(progress.card_ids)));
    failure.extend(progress.processes.fields());
    let failure = object(failure);
    let failed = host.store(|clock| store.fail_run(workspace_id, run_id, &failure, clock));
    match changed(host, failed) {
        Ok(_) => Err(error),
        Err(unsaved) => Err(format!(
            "Dream run failed: {error}; additionally failed to persist failure: {unsaved}"
        )
        .into()),
    }
}

/// How far a run got, for its record when it fails.
#[derive(Default)]
struct Progress {
    ranges: Vec<Json>,
    card_ids: Vec<Json>,
    processes: StepProcesses,
}

fn dream(
    host: &mut impl DreamHost,
    store: &DreamStore,
    job: &Json,
    run_id: &str,
    progress: &mut Progress,
) -> Result<Json, RunError> {
    let workspace_id = field_str(Some(job), "workspaceId").unwrap_or_default();
    let limits = idle::resolve_limits(job);
    let selection = select(
        host,
        &object(vec![
            ("workspaceId", string(workspace_id)),
            ("coveredRanges", Json::Arr(store.list_covered_source_ranges(workspace_id)?)),
            ("limit", limits.get("conversationLimit").cloned().unwrap_or(Json::Null)),
        ]),
    )?;
    progress.ranges = source_ranges(&selection);

    let mut options = job.clone();
    set(&mut options, "runId", string(run_id));
    set(&mut options, "existingCards", Json::Arr(store.list_cards(workspace_id, true, None)?));
    set(&mut options, "selection", selection);
    let analysis = analyze(host, &options, &mut progress.processes)?;

    let accepted = list(&analysis, "candidates");
    for validated in accepted {
        let candidate = validated.get("candidate").unwrap_or(&Json::Null);
        let card = host.store(|clock| store.create_candidate(candidate, clock))?;
        let card_id = field_str(Some(&card), "id").unwrap_or_default();
        progress.card_ids.push(string(card_id));
        let mut rationale = Vec::new();
        rationale.extend(validated.get("criticRationale").map(|v| ("criticRationale", v.clone())));
        rationale.extend(given(validated, &["dedupRationale"]));
        let rationale = object(rationale);
        host.store(|clock| store.promote_candidate(workspace_id, card_id, &rationale, clock))?;
    }

    let card_ids = Json::Arr(progress.card_ids.clone());
    let mut completion = vec![
        ("sourceRanges", Json::Arr(progress.ranges.clone())),
        ("candidateCardIds", card_ids.clone()),
    ];
    completion.extend(progress.processes.fields());
    let completion = object(completion);
    let run = host.store(|clock| store.complete_run(workspace_id, run_id, &completion, clock));
    let run = changed(host, run)?;

    let selection = options.get("selection").unwrap_or(&Json::Null);
    let conversations = list(selection, "conversations").len();
    let rejected = list(&analysis, "rejected").len();
    let response = format!(
        "Dream run {run_id} completed. Trigger: {}. Sources: {conversations}. Accepted: {}. Rejected: {rejected}.",
        field_str(Some(&run), "trigger").unwrap_or_default(),
        accepted.len(),
    );
    let copy = |from: &Json, key: &str| from.get(key).cloned().unwrap_or(Json::Null);
    let processes = given(&run, &["analyzerProcessId", "criticProcessId"]);
    Ok(object(vec![
        ("response", Json::Str(response)),
        ("run", run),
        ("processes", object(processes)),
        ("cardCount", count(progress.card_ids.len())),
        ("cardIds", card_ids),
        (
            "selection",
            object(vec![
                ("workspaceId", copy(selection, "workspaceId")),
                ("conversationCount", count(conversations)),
                ("scannedProcessCount", copy(selection, "scannedProcessCount")),
                ("skipped", copy(selection, "skipped")),
            ]),
        ),
        (
            "analysis",
            object(vec![
                ("sourceRanges", copy(&analysis, "sourceRanges")),
                ("rawCandidateCount", copy(&analysis, "rawCandidateCount")),
                ("deterministicCandidateCount", copy(&analysis, "deterministicCandidateCount")),
                ("acceptedCandidateCount", count(accepted.len())),
                ("rejectedCandidateCount", count(rejected)),
            ]),
        ),
    ]))
}
