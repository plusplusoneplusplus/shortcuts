//! The queue tasks of a Ralph loop: an iteration, a final check and a PR
//! submit (was coc `server/ralph/enqueue-{iteration,final-check,submit}.ts`).
//! Inputs and tasks are [`Js`] trees in the TypeScript's key order.

use super::json::Js;
use super::prompts;
use super::session_store::session_paths;
use super::FromInputJson;
use crate::agent_rules::models::is_effort_tier;

/// `{ ...value }`.
pub(super) fn spread(value: &Js) -> Js {
    Js::Obj(value.spread_entries())
}

/// `Object.assign(target, source)`.
pub(super) fn assign(target: &mut Js, source: &Js) {
    for (key, value) in source.spread_entries() {
        target.set(&key, value);
    }
}

fn picked(input: &Js, keys: &[&str]) -> Js {
    Js::obj(keys.iter().map(|key| (*key, input.prop(key))).collect())
}

/// Whether the provider of a task with this payload context is picked by Auto.
pub fn auto_routing_requested(context: &Js) -> bool {
    matches!(context.prop("autoProviderRouting").prop("requested"), Js::Bool(true))
}

/// A completed task's execution config for the task that follows it. An
/// auto-routed task keeps its tier but drops the model and effort: they
/// belong to the provider picked for the completed task.
pub fn inherit_task_config(config: &Js, auto_routing: bool) -> Js {
    let mut inherited = spread(config);
    if auto_routing && is_effort_tier(&inherited.prop("afterEffortTier")) {
        inherited.remove("model");
        inherited.remove("reasoningEffort");
    }
    inherited
}

fn task_group(session: Js, role: &str, item_key: String, workspace: Js) -> Js {
    Js::obj(vec![
        ("groupId", session),
        ("groupType", Js::str("ralph")),
        ("role", Js::str(role)),
        ("itemKey", Js::str(item_key)),
        ("workspaceId", workspace),
    ])
}

/// The ralph context fields a caller may add to an iteration; the ones the
/// loop owns are dropped.
fn extra_ralph_context(value: &Js) -> Js {
    let mut rest = match value {
        Js::Obj(_) => value.clone(),
        _ => Js::Obj(Vec::new()),
    };
    for key in [
        "currentIteration",
        "finalCheck",
        "humanInput",
        "maxIterations",
        "originalGoal",
        "phase",
        "sessionId",
    ] {
        rest.remove(key);
    }
    rest
}

/// The task that runs one iteration. With `dataDir` and `workspaceId` the
/// prompt names the session's progress journal.
pub fn build_iteration_task(input: &Js) -> Result<Js, String> {
    let arg = |key: &str| input.prop(key);
    let workspace = arg("workspaceId");
    let session = arg("sessionId");
    let mut fields = picked(input, &["originalGoal", "maxIterations", "humanInput"]);
    fields.set("currentIteration", arg("iteration"));
    if arg("dataDir").truthy() && workspace.truthy() {
        let paths = session_paths(
            &arg("dataDir").js_string(),
            &workspace.js_string(),
            &session.js_string(),
        );
        fields.set("progressPath", Js::Str(paths.progress_path));
    }
    let prompt = prompts::build_ralph_iteration_prompt(&typed(&fields)?);
    let iteration = arg("iteration").js_string();
    let mut config = Js::Obj(Vec::new());
    for key in ["model", "reasoningEffort", "effortTier"] {
        if arg(key).truthy() {
            config.set(key, arg(key));
        }
    }

    let extra = arg("extraContext");
    let mut context = spread(&extra);
    if arg("autoProviderRouting").truthy() {
        context.set("autoProviderRouting", Js::obj(vec![("requested", Js::Bool(true))]));
    }
    let mut ralph = extra_ralph_context(&extra.prop("ralph"));
    ralph.set("phase", Js::str("executing"));
    ralph.set("sessionId", session.clone());
    ralph.set("originalGoal", arg("originalGoal"));
    ralph.set("currentIteration", arg("iteration"));
    ralph.set("maxIterations", arg("maxIterations"));
    if arg("humanInput").truthy() {
        ralph.set("humanInput", arg("humanInput"));
    }
    context.set("ralph", ralph);
    if workspace.truthy() {
        let group = task_group(session.clone(), "iteration", iteration.clone(), workspace.clone());
        context.set("taskGroup", group);
    }

    let display_name = match arg("displayName") {
        Js::Undef | Js::Null => {
            Js::Str(format!("Ralph iteration {iteration} ({})", session.js_string()))
        }
        own => own,
    };
    Ok(Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("repoId", workspace.clone()),
        ("folderPath", arg("folderPath")),
        ("continuationOfSessionId", arg("continuationOfSessionId")),
        ("displayName", display_name),
        ("config", config),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", Js::str("ralph")),
                ("prompt", Js::Str(prompt)),
                ("workspaceId", workspace),
                ("workingDirectory", arg("workingDirectory")),
                ("folderPath", arg("folderPath")),
                ("provider", arg("provider")),
                ("context", context),
            ]),
        ),
    ]))
}

/// The read-only task that checks the finished goal for gaps. It stays in
/// `ralph` mode; `context.ralph.finalCheck` routes its completion.
pub fn build_final_check_task(input: &Js) -> Result<Js, String> {
    let arg = |key: &str| input.prop(key);
    let session = arg("sessionId");
    let prompt = prompts::build_final_check_prompt(&typed(input)?);
    let check = arg("checkIndex").js_string();
    let mut context = spread(&arg("extraContext"));
    let mut final_check = Js::obj(vec![("kind", Js::str("goal-gap-check"))]);
    assign(&mut final_check, &picked(input, &["checkIndex", "sourceIteration", "loopIndex"]));
    context.set(
        "ralph",
        Js::obj(vec![
            ("phase", Js::str("executing")),
            ("sessionId", session.clone()),
            ("originalGoal", arg("originalGoal")),
            ("currentIteration", arg("sourceIteration")),
            ("maxIterations", arg("sourceIteration")),
            ("finalCheck", final_check),
        ]),
    );
    let group =
        task_group(session.clone(), "final-check", format!("check-{check}"), arg("workspaceId"));
    context.set("taskGroup", group);
    Ok(Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("repoId", arg("repoId")),
        ("folderPath", arg("folderPath")),
        ("continuationOfSessionId", session.clone()),
        ("displayName", Js::Str(format!("Ralph final check {check} ({})", session.js_string()))),
        ("config", spread(&arg("config"))),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", Js::str("ralph")),
                ("prompt", Js::Str(prompt)),
                ("workspaceId", arg("workspaceId")),
                ("workingDirectory", arg("workingDirectory")),
                ("folderPath", arg("folderPath")),
                ("provider", arg("provider")),
                ("context", context),
            ]),
        ),
    ]))
}

/// The task that publishes a session's commits as a pull request. It names
/// no provider or model: the workspace defaults apply.
pub fn build_submit_task(input: &Js) -> Result<Js, String> {
    let arg = |key: &str| input.prop(key);
    let session = arg("sessionId");
    let prompt = prompts::build_ralph_submit_prompt(&typed(input)?);
    let index = arg("submitIndex").js_string();
    let ralph = Js::obj(vec![
        ("phase", Js::str("executing")),
        ("sessionId", session.clone()),
        ("originalGoal", arg("originalGoal")),
        (
            "submit",
            Js::obj(vec![("kind", Js::str("submit-pr")), ("submitIndex", arg("submitIndex"))]),
        ),
    ]);
    let group =
        task_group(session.clone(), "submit-pr", format!("submit-{index}"), arg("workspaceId"));
    let context = Js::obj(vec![("ralph", ralph), ("taskGroup", group)]);
    Ok(Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", Js::str("normal")),
        ("repoId", Js::Undef),
        ("folderPath", arg("folderPath")),
        ("continuationOfSessionId", session.clone()),
        ("displayName", Js::Str(format!("Ralph PR submit {index} ({})", session.js_string()))),
        ("config", Js::Obj(Vec::new())),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", Js::str("ralph")),
                ("prompt", Js::Str(prompt)),
                ("workspaceId", arg("workspaceId")),
                ("workingDirectory", arg("workingDirectory")),
                ("folderPath", arg("folderPath")),
                ("context", context),
            ]),
        ),
    ]))
}

/// What a session's next PR submit looks like: the submit still queued or
/// running (it blocks another), the next index, the HEAD after the last
/// completed iteration, and the commits earlier submits already sent.
pub fn plan_submit(record: &Js) -> Js {
    let submits = items(&record.prop("submits"));
    let active = submits.iter().find(|submit| {
        matches!(submit.prop("status"), Js::Str(status) if status == "queued" || status == "running")
    });
    let mut last: Option<Js> = None;
    for iteration in items(&record.prop("iterations")) {
        let number = |item: &Js| item.prop("iteration").to_number();
        if iteration.prop("status").strict_eq(&Js::str("completed"))
            && last.as_ref().is_none_or(|last| number(&iteration) >= number(last))
        {
            last = Some(iteration);
        }
    }
    let mut sent: Vec<Js> = Vec::new();
    for sha in submits.iter().flat_map(|submit| items(&submit.prop("commitShas"))) {
        if sha.truthy() && !sent.iter().any(|seen| seen.strict_eq(&sha)) {
            sent.push(sha);
        }
    }
    Js::obj(vec![
        ("activeSubmit", active.cloned().unwrap_or(Js::Undef)),
        ("submitIndex", Js::Num(submits.len() as f64 + 1.0)),
        ("endSha", last.map_or(Js::Undef, |last| last.prop("headSha"))),
        ("excludeShas", Js::Arr(sent)),
    ])
}

/// `value ?? []`.
pub(super) fn items(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

/// `value` as a typed input, read from its `JSON.stringify` text.
pub(super) fn typed<T: FromInputJson>(value: &Js) -> Result<T, String> {
    T::from_input_json(&value.stringify().unwrap_or_default())
}
