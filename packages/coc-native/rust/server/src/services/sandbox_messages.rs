//! `coc.v1` sandbox messages from the JSON records and rows of the sandbox
//! rules, as coc's `server/sandboxes/sandbox-messages.ts` makes them.

use coc_api::v1::{RunLocation, RunLocationKind, SandboxSetupFailure, SandboxState, SandboxThread, SandboxThreadReport,
    GetSandboxCapacityResponse, Sandbox, SandboxArtifact, SandboxCachedRepo, SandboxChat,
    SandboxCloseCheck, SandboxDiskUsage, SandboxFirstChatStatus, SandboxHostLoad,
    SandboxHostSignIn, SandboxOrigin, SandboxPullRequest, SandboxRepo, SandboxRepoCloseState,
    SandboxRepoSpec, SandboxRepoUsage, SandboxSetup, SandboxStartup, SandboxStartupStep,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::shared_git::pull_requests::parse_url;
use prost_types::Timestamp;

/// `sandboxMessage` of a full record; `Err` names what is not as Node wrote it.
pub fn sandbox_message(record: &Js) -> Result<Sandbox, String> {
    sandbox_message_with_origin_instructions(record, true)
}

/// A `ListSandboxes` row does not need the requesting project's instructions.
pub fn sandbox_list_message(record: &Js) -> Result<Sandbox, String> {
    sandbox_message_with_origin_instructions(record, false)
}

fn sandbox_message_with_origin_instructions(
    record: &Js,
    include_origin_instructions: bool,
) -> Result<Sandbox, String> {
    let id = text(&record.prop("id"));
    let (repos, available) = (record.prop("repos"), record.prop("available"));
    let (repos, available) = (items(&repos), items(&available));
    let names = |repos: &[Js]| repos.iter().map(|repo| text(&repo.prop("name"))).collect();
    let origin = record.prop("origin");
    let first_chat = record.prop("firstChat");
    Ok(Sandbox {
        id: id.clone(),
        title: text(&record.prop("title")),
        state: state(&record.prop("status")),
        branch: text(&record.prop("branch")),
        repos: names(repos),
        available_repos: names(available),
        local: is_true(&record.prop("local")),
        server_id: text(&origin.prop("server")),
        project_id: text(&origin.prop("project")),
        chats: items(&record.prop("chats")).iter().map(chat_message).collect(),
        pull_requests: repos.iter().filter_map(pull_request).collect(),
        size_bytes: bytes(&record.prop("sizeBytes")).ok_or_else(|| format!("the size of {id}"))?,
        created_at: time(&record.prop("createdAt")),
        activity_at: time(&record.prop("updatedAt")),
        parked_at: time(&record.prop("parkedAt")),
        error: text(&record.prop("error")),
        workspace_id: text(&record.prop("workspaceId")),
        root_path: text(&record.prop("rootPath")),
        repo_details: repos.iter().map(repo_message).collect(),
        available_repo_details: available
            .iter()
            .map(|repo| SandboxRepoSpec {
                url: text(&repo.prop("url")),
                base_ref: text(&repo.prop("baseRef")),
                read_only: is_true(&repo.prop("readOnly")),
                setup_command: text(&repo.prop("setupCommand")),
                name: text(&repo.prop("name")),
            })
            .collect(),
        origin: origin.truthy().then(|| SandboxOrigin {
            server: text(&origin.prop("server")),
            project: text(&origin.prop("project")),
            instructions: if include_origin_instructions {
                text(&origin.prop("instructions"))
            } else {
                String::new()
            },
            label: text(&origin.prop("label")),
        }),
        updated_at: time(&record.prop("updatedAt")),
        request_id: text(&record.prop("requestId")),
        first_chat: first_chat.truthy().then(|| SandboxFirstChatStatus {
            state: one_of(&first_chat.prop("state"), &["pending", "started", "failed"]),
            chat_id: text(&first_chat.prop("processId")),
            error: text(&first_chat.prop("error")),
            queued_at: time(&first_chat.prop("queuedAt")),
        }),
        environment_id: text(&record.prop("environmentId")),
        startup: startup(&record.prop("startup")).map_err(|what| format!("{what} of {id}"))?,
        unpushed_commits: count(&record.prop("unpushedCommits")),
        ..Default::default()
    })
}

const PULL_REQUEST_STATES: [&str; 4] = ["open", "draft", "merged", "closed"];

fn repo_message(repo: &Js) -> SandboxRepo {
    let setup = repo.prop("setup");
    SandboxRepo {
        url: text(&repo.prop("url")),
        name: text(&repo.prop("name")),
        path: text(&repo.prop("path")),
        read_only: is_true(&repo.prop("readOnly")),
        base_ref: text(&repo.prop("baseRef")),
        base_sha: text(&repo.prop("baseSha")),
        copied: items(&repo.prop("copied")).iter().map(text).collect(),
        setup: setup.truthy().then(|| SandboxSetup {
            command: text(&setup.prop("command")),
            ok: is_true(&setup.prop("ok")),
            output: text(&setup.prop("output")),
        }),
        pull_request: pull_request(repo),
    }
}

/// `pullRequestMessage` of the repo's pull request, if it has one.
fn pull_request(repo: &Js) -> Option<SandboxPullRequest> {
    let pr = repo.prop("pullRequest");
    pr.truthy().then(|| SandboxPullRequest {
        repo: text(&repo.prop("name")),
        url: text(&pr.prop("url")),
        number: number(&pr.prop("id")) as i64,
        state: one_of(&pr.prop("state"), &PULL_REQUEST_STATES),
        state_at: time(&pr.prop("stateAt")),
    })
}

/// `closeCheckMessage`.
pub fn close_check_message(check: &Js) -> SandboxCloseCheck {
    let row = |chat: &Js| SandboxChat {
        chat_id: text(&chat.prop("processId")),
        title: text(&chat.prop("title")),
        ..Default::default()
    };
    let running = check.prop("running");
    let waiting = check.prop("waiting");
    SandboxCloseCheck {
        running: items(&running)
            .iter()
            .map(|chat| SandboxChat { status: text(&chat.prop("status")), ..row(chat) })
            .collect(),
        waiting: items(&waiting)
            .iter()
            .map(|chat| SandboxChat {
                status: "waiting".into(),
                waiting_on_you: true,
                pending_questions: count(&chat.prop("questions")),
                ..row(chat)
            })
            .collect(),
        repos: items(&check.prop("repos"))
            .iter()
            .map(|repo| SandboxRepoCloseState {
                name: text(&repo.prop("name")),
                uncommitted: is_true(&repo.prop("uncommitted")),
                unpushed_commits: count(&repo.prop("unpushedCommits")),
                unreadable: is_true(&repo.prop("unreadable")),
            })
            .collect(),
    }
}

/// `capacityMessage` of the engine's status and Node's disk warnings.
pub fn capacity_message(
    status: &Js,
    warnings: &Js,
) -> Result<GetSandboxCapacityResponse, &'static str> {
    let (capacity, per_repo) = (status.prop("capacity"), status.prop("perRepo"));
    let (disk, load) = (status.prop("disk"), status.prop("host"));
    let size = |value: Js| bytes(&value).ok_or("a size that is not a number");
    Ok(GetSandboxCapacityResponse {
        state: one_of(&status.prop("state"), &["ok", "full", "low-disk", "hosting-off"]),
        max: count(&capacity.prop("max")),
        active: count(&capacity.prop("active")),
        preparing: count(&capacity.prop("preparing")),
        parked: count(&capacity.prop("parked")),
        max_per_repo: count(&per_repo.prop("default")),
        location: text(&disk.prop("location")),
        free_bytes: size(disk.prop("freeBytes"))?,
        free_bytes_known: !disk.prop("freeBytes").is_nullish(),
        min_free_bytes: size(disk.prop("minFreeBytes"))?,
        enabled: is_true(&status.prop("enabled")),
        repo_usage: items(&per_repo.prop("usage"))
            .iter()
            .map(|usage| SandboxRepoUsage {
                repo: text(&usage.prop("repo")),
                active: count(&usage.prop("active")),
                limit: count(&usage.prop("limit")),
            })
            .collect(),
        cache_bytes: size(disk.prop("cacheBytes"))?,
        cached_repos: items(&status.prop("cachedRepos"))
            .iter()
            .map(|cached| SandboxCachedRepo {
                repo: text(&cached.prop("repo")),
                last_fetch_at: time(&cached.prop("lastFetchAt")),
            })
            .collect(),
        sign_ins: items(&status.prop("auth"))
            .iter()
            .map(|auth| SandboxHostSignIn {
                host: text(&auth.prop("host")),
                ok: is_true(&auth.prop("ok")),
                how: text(&auth.prop("how")),
            })
            .collect(),
        host_load: load
            .truthy()
            .then(|| {
                Ok::<_, &'static str>(SandboxHostLoad {
                    cpus: count(&load.prop("cpus")),
                    load_avg_1m: number(&load.prop("loadAvg1m")),
                    total_memory_bytes: size(load.prop("totalMemBytes"))?,
                    available_memory_bytes: size(load.prop("availableMemBytes"))?,
                    busy_sandboxes: count(&load.prop("busySandboxes")),
                    max_busy: count(&load.prop("maxBusy")),
                    min_available_memory_bytes: size(load.prop("minAvailableMemBytes"))?,
                })
            })
            .transpose()?,
        disk_warnings_enabled: is_true(&warnings.prop("enabled")),
        disk_warning_host_name: text(&warnings.prop("hostName")),
        disk_warning_min_free_bytes: number(&warnings.prop("minFreeBytes")) as i64,
        disk_warning_max_sandbox_bytes: number(&warnings.prop("maxSandboxBytes")) as i64,
        disk_warning_low_free: is_true(&warnings.prop("lowFree")),
        largest_sandboxes: items(&warnings.prop("largest"))
            .iter()
            .map(|largest| SandboxDiskUsage {
                id: text(&largest.prop("id")),
                title: text(&largest.prop("title")),
                measured_size_bytes: number(&largest.prop("sizeBytes")) as i64,
                measured_at: time(&largest.prop("measuredAt")),
                chat_id: text(&largest.prop("processId")),
            })
            .collect(),
    })
}

/// The value of an enum whose names, from 1 on, are `names`; 0 for any other.
pub fn one_of(value: &Js, names: &[&str]) -> i32 {
    let at = names.iter().position(|name| *value == Js::str(*name));
    at.map_or(0, |at| at as i32 + 1)
}

fn is_true(value: &Js) -> bool {
    *value == Js::Bool(true)
}

/// A number field (`n ?? 0`).
fn number(value: &Js) -> f64 {
    match value {
        Js::Num(n) => *n,
        _ => 0.0,
    }
}

/// `STATE[status]`: removed and unknown states are unspecified.
pub fn state(status: &Js) -> i32 {
    match status {
        Js::Str(status) => match status.as_str() {
            "preparing" => 1,
            "ready" => 2,
            "failed" => 3,
            "parked" => 4,
            _ => 0,
        },
        _ => 0,
    }
}

/// `sandboxChatMessage`.
pub fn chat_message(chat: &Js) -> SandboxChat {
    let questions = count(&chat.prop("pendingAskUserCount"));
    SandboxChat {
        chat_id: text(&chat.prop("processId")),
        title: text(&chat.prop("title")),
        status: text(&chat.prop("status")),
        waiting_on_you: questions > 0,
        parent_chat_id: text(&chat.prop("parentProcessId")),
        activity_at: time(&chat.prop("activityAt")),
        prompt_preview: text(&chat.prop("promptPreview")),
        end_time: time(&chat.prop("endTime")),
        pending_questions: questions,
        pending_question_batch: text(&chat.prop("pendingAskUserBatchId")),
        open_decisions: count(&chat.prop("openDecisionCount")),
        last_reply_preview: text(&chat.prop("lastReplyPreview")),
        live_status: text(&chat.prop("liveStatus")),
        last_output_at: time(&chat.prop("lastOutputAt")),
        resolved_at: time(&chat.prop("resolvedAt")),
        restart_resume_at: time(&chat.prop("restartResumeAt")),
        usage_limit_retry_at: time(&chat.prop("usageLimitRetryAt")),
        usage_limit_provider: text(&chat.prop("usageLimitProvider")),
        needs_you_note: text(&chat.prop("needsYouNote")),
        artifacts: artifacts(chat),
        started_at: time(&chat.prop("startedAt")),
        ..Default::default()
    }
}

/// `sandboxThreadMessage`, for a server named `machine`.
pub fn thread_message(thread: &Js, machine: &str) -> Result<SandboxThread, String> {
    let (id, server_id) = (text(&thread.prop("id")), text(&thread.prop("serverId")));
    let server_label = text(&thread.prop("serverLabel"));
    let remote = !server_id.is_empty() && server_id != "local";
    let names = |value: Js| items(&value).iter().map(text).collect::<Vec<_>>();
    let sandbox_state = match thread.prop("sandboxStatus") {
        Js::Str(status) if status == "removed" => SandboxState::Removed as i32,
        status => state(&status),
    };
    let (sandbox_id, branch) = (text(&thread.prop("sandboxId")), text(&thread.prop("branch")));
    let kept_branches = names(thread.prop("keptBranches"));
    let location = RunLocation {
        kind: match remote {
            true => RunLocationKind::RemoteSandbox,
            false => RunLocationKind::ServerSandbox,
        } as i32,
        machine: match remote {
            true if server_label.is_empty() => server_id.clone(),
            true => server_label.clone(),
            false => machine.to_owned(),
        },
        server_id: if remote { server_id.clone() } else { String::new() },
        sandbox_id: sandbox_id.clone(),
        branch: match kept_branches.is_empty() {
            true => branch.clone(),
            false => kept_branches.join(", "),
        },
        sandbox_state,
        unreachable: remote && thread.prop("online") == Js::Bool(false),
    };
    let report = thread.prop("report");
    let states = ["watching", "reported", "failed", "stopped", "suppressed"];
    Ok(SandboxThread {
        project_id: text(&thread.prop("projectId")),
        server_id,
        server_label,
        sandbox_id,
        workspace_id: text(&thread.prop("workspaceId")),
        title: text(&thread.prop("title")),
        state: one_of(&thread.prop("state"), &["preparing", "started", "failed", "uncertain"]),
        chat_id: text(&thread.prop("processId")),
        error: text(&thread.prop("error")),
        skill_snapshot_warning: text(&thread.prop("skillSnapshotWarning")),
        created_at: time(&thread.prop("createdAt")),
        updated_at: time(&thread.prop("updatedAt")),
        online: is_true(&thread.prop("online")),
        base_url: text(&thread.prop("baseUrl")),
        branch,
        kept_branches,
        pull_requests: items(&thread.prop("pullRequests"))
            .iter()
            .map(|pr| {
                let url = text(&pr.prop("url"));
                SandboxPullRequest {
                    repo: text(&pr.prop("name")),
                    number: parse_url(&url).map_or(0, |pr| pr.number as i64),
                    url,
                    state: one_of(&pr.prop("state"), &PULL_REQUEST_STATES),
                    ..Default::default()
                }
            })
            .collect(),
        setup_failures: items(&thread.prop("setupFailures"))
            .iter()
            .map(|failure| SandboxSetupFailure {
                repo: text(&failure.prop("name")),
                output: text(&failure.prop("output")),
            })
            .collect(),
        available_repos: names(thread.prop("availableRepos")),
        sandbox_state,
        chat_status: text(&thread.prop("chatStatus")),
        chat_lost: is_true(&thread.prop("chatLost")),
        brief: text(&thread.prop("brief")),
        activity_at: time(&thread.prop("activityAt")),
        pending_questions: count(&thread.prop("pendingAskUserCount")),
        open_decisions: count(&thread.prop("openDecisionCount")),
        needs_you_note: text(&thread.prop("needsYouNote")),
        last_reply_preview: text(&thread.prop("lastReplyPreview")),
        live_status: text(&thread.prop("liveStatus")),
        last_output_at: time(&thread.prop("lastOutputAt")),
        resolved_at: time(&thread.prop("resolvedAt")),
        usage_limit_retry_at: time(&thread.prop("usageLimitRetryAt")),
        sandbox_chats: items(&thread.prop("sandboxChats")).iter().map(chat_message).collect(),
        parent_chat_id: text(&thread.prop("parentProcessId")),
        artifacts: artifacts(thread),
        report: report.truthy().then(|| SandboxThreadReport {
            state: one_of(&report.prop("state"), &states),
            reported_at: time(&report.prop("reportedAt")),
            reason: text(&report.prop("reason")),
        }),
        run_location: Some(location),
        startup: startup(&thread.prop("startup")).map_err(|what| format!("{what} of {id}"))?,
        record_ms: bytes(&thread.prop("recordMs")).ok_or_else(|| format!("recordMs of {id}"))?,
        chat_queued_at: time(&thread.prop("chatQueuedAt")),
        chat_started_at: time(&thread.prop("chatStartedAt")),
        unpushed_commits: count(&thread.prop("unpushedCommits")),
        pinned_at: None,
        id,
    })
}

fn artifacts(owner: &Js) -> Vec<SandboxArtifact> {
    items(&owner.prop("artifacts"))
        .iter()
        .map(|a| SandboxArtifact {
            id: text(&a.prop("id")),
            title: text(&a.prop("title")),
            kind: text(&a.prop("kind")),
            updated_at: time(&a.prop("updatedAt")),
        })
        .collect()
}

/// `startupMessage`: none without timings; `Err` names a time that is not a
/// number, which Node fails on too.
pub fn startup(value: &Js) -> Result<Option<SandboxStartup>, String> {
    if !value.truthy() {
        return Ok(None);
    }
    let Js::Arr(steps) = value.prop("steps") else {
        return Err("the startup steps".into());
    };
    let steps = steps
        .iter()
        .map(|step| {
            Ok(SandboxStartupStep {
                step: text(&step.prop("step")),
                repo: text(&step.prop("repo")),
                duration_ms: rounded(step.prop("ms").to_number()).ok_or("a startup step's time")?,
                failed: step.prop("failed") == Js::Bool(true),
            })
        })
        .collect::<Result<_, String>>()?;
    let total_ms = bytes(&value.prop("totalMs")).ok_or("the startup's total time")?;
    Ok(Some(SandboxStartup { steps, total_ms }))
}

/// `BigInt(Math.max(0, Math.round(n ?? 0)))`; `None` where `BigInt` throws.
pub fn bytes(value: &Js) -> Option<i64> {
    rounded(if value.is_nullish() { 0.0 } else { value.to_number() })
}

/// `BigInt(Math.max(0, Math.round(n)))`.
pub fn rounded(n: f64) -> Option<i64> {
    let n = (n + 0.5).floor();
    (!n.is_nan()).then(|| n.max(0.0) as i64)
}

/// A string field: the text, or empty for anything else.
pub fn text(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

/// An int32 count (`n ?? 0`).
pub fn count(value: &Js) -> i32 {
    match value {
        Js::Num(n) => *n as i32,
        _ => 0,
    }
}

pub fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

/// `time()`: the parsed date as a Timestamp, none when it is not one.
pub fn time(value: &Js) -> Option<Timestamp> {
    let Js::Str(text) = value else { return None };
    let ms = date_parse(text);
    if !ms.is_finite() {
        return None;
    }
    let seconds = (ms / 1000.0).floor();
    Some(Timestamp { seconds: seconds as i64, nanos: ((ms - seconds * 1000.0) * 1e6) as i32 })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_round_as_math_round_and_never_go_below_zero() {
        assert_eq!(bytes(&Js::Undef), Some(0));
        assert_eq!(bytes(&Js::Null), Some(0));
        assert_eq!(bytes(&Js::Num(2.5)), Some(3));
        assert_eq!(bytes(&Js::Num(-2.5)), Some(0));
        assert_eq!(bytes(&Js::str("7")), Some(7));
        assert_eq!(bytes(&Js::str("x")), None);
    }

    #[test]
    fn times_are_timestamps_with_positive_nanos() {
        let at = time(&Js::str("1969-12-31T23:59:59.500Z")).unwrap();
        assert_eq!((at.seconds, at.nanos), (-1, 500_000_000));
        assert_eq!(time(&Js::str("")), None);
        assert_eq!(time(&Js::Num(5.0)), None);
    }
}
