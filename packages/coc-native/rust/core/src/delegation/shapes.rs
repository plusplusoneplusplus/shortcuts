//! The shapes of the saved rows, and of what servers send each other.

use std::sync::LazyLock;

use super::{claims, is};
use crate::forge_utils::js_trim;
use crate::js_schema::{
    boolean, datetime, list, literal, number, object, one_of, record, tagged, text, uuid, Schema,
};
use crate::ralph::json::Js;
use crate::shared_git::pull_requests::parse_url;

pub const MAX_RESULT_SUMMARY: usize = 8_000;

const KINDS: &[&str] = &["launch", "follow-up", "ralph"];
const CONNECTORS: &[&str] = &["whatsapp", "teams"];
const DIGEST: &str = "/^[a-f0-9]{64}$/";

fn state(value: &str) -> (&'static str, Schema) {
    ("state", literal(Js::str(value)))
}

fn not_blank(value: &str) -> bool {
    !js_trim(value).is_empty()
}

pub fn is_workspace_id(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_digest(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| matches!(b, b'a'..=b'f' | b'0'..=b'9'))
}

fn digest() -> Schema {
    text().pattern(DIGEST, is_digest)
}

/// An id in the job ledger.
fn row_id() -> Schema {
    text().min(1)
}

/// An id in a journal.
fn id() -> Schema {
    text().min(1).max(512).refine(not_blank)
}

fn title() -> Schema {
    text().min(1).max(80)
}

fn words(max: usize) -> Schema {
    text().min(1).max(max)
}

/// The message chat a job was asked from; `part` is the shape of its ids.
fn messaging_origin(part: fn() -> Schema, strict: bool) -> Schema {
    let close = |schema: Schema| if strict { schema.strict() } else { schema };
    let mirror = object(vec![
        ("workspaceId", part()),
        ("processId", part()),
        ("requestId", part()),
        ("bindingId", part()),
    ]);
    close(object(vec![
        ("connector", one_of(CONNECTORS)),
        ("chatKey", part()),
        ("threadId", part().optional()),
        ("desktopMirror", close(mirror).optional()),
    ]))
    .optional()
}

/// The chat (and the Ralph session) that does the work.
pub static CHILD: LazyLock<Schema> =
    LazyLock::new(|| object(vec![("processId", id()), ("sessionId", id().optional())]).strict());

/// `kind` needs a session exactly when it is a whole Ralph run, and a
/// follow-up's child is the chat it was sent to.
fn child_fits(row: &Js) -> bool {
    let child = row.prop("admission").prop("child");
    is(&row.prop("kind"), "ralph") == child.prop("sessionId").truthy()
        && (!is(&row.prop("kind"), "follow-up")
            || child.prop("processId") == row.prop("targetProcessId"))
}

/// Only a follow-up names the chat it goes to.
pub fn target_fits(row: &Js) -> bool {
    is(&row.prop("kind"), "follow-up") == row.prop("targetProcessId").truthy()
}

fn accepted(row: &Js) -> bool {
    is(&row.prop("admission").prop("state"), "accepted")
}

// ---------------------------------------------------------------- job ledger

pub static RESULT: LazyLock<Schema> = LazyLock::new(|| {
    object(vec![
        ("terminalEventId", row_id()),
        ("outcome", one_of(&["completed", "failed", "cancelled", "capped"])),
        ("reason", text().max(2_000).optional()),
        ("summary", text().max(MAX_RESULT_SUMMARY)),
        ("links", list(words(2_000)).max(20)),
    ])
});

pub static DELIVERY: LazyLock<Schema> = LazyLock::new(|| {
    tagged(
        "state",
        vec![
            object(vec![state("pending")]),
            object(vec![state("queued"), ("receiptId", row_id())]),
            object(vec![state("delivered"), ("receiptId", row_id())]),
            object(vec![state("failed"), ("reason", words(2_000))]),
        ],
    )
});

pub static REMOTE_DELIVERY: LazyLock<Schema> = LazyLock::new(|| {
    object(vec![
        ("state", one_of(&["pending", "failed", "received"])),
        ("reason", text().max(2_000).optional()),
    ])
    .strict()
});

fn canonical_pull_request(pr: &Js) -> Vec<&'static str> {
    let url = pr.prop("url").js_string();
    let canonical = parse_url(&url).is_some_and(|found| {
        is(&pr.prop("provider"), &found.provider)
            && is(&pr.prop("host"), &found.host)
            && is(&pr.prop("repoPath"), &found.repo_path)
            && pr.prop("number") == Js::Num(found.number)
            && url == found.url
    });
    if canonical {
        vec![]
    } else {
        vec!["Pull request identity must match its canonical URL"]
    }
}

pub static PULL_REQUEST: LazyLock<Schema> = LazyLock::new(|| {
    let identity = object(vec![
        ("provider", one_of(&["github", "ado"])),
        ("host", words(200)),
        ("repoPath", words(2_000)),
        ("number", number().int().positive().int()),
        ("url", words(2_000)),
    ])
    .strict()
    .rule(canonical_pull_request);
    let error = object(vec![("message", text().max(500)), ("permanent", boolean())]);
    object(vec![
        ("id", row_id()),
        ("itemId", words(200)),
        ("pr", identity),
        ("recordedAt", datetime()),
        ("outcomeWatchRequestedAt", datetime().optional()),
        ("outcomeWatchError", error.optional()),
    ])
    .strict()
});

/// Rows from before remote tracking are never treated as tracked.
fn exact_remote_work(job: &Js) -> Vec<&'static str> {
    let (child, remote) = (job.prop("child"), job.prop("remote"));
    if !remote.truthy() {
        return vec![];
    }
    let (request, session) = (child.prop("requestId"), child.prop("sessionId"));
    let exact = child.prop("serverId").truthy()
        && match remote.prop("kind").js_string().as_str() {
            "follow-up" => request == remote.prop("requestId") && !session.truthy(),
            "ralph" => session.truthy() && !request.truthy(),
            _ => !request.truthy() && !session.truthy(),
        };
    if exact {
        vec![]
    } else {
        vec!["Remote delegation must identify its exact turn or whole Ralph session"]
    }
}

pub static JOB: LazyLock<Schema> = LazyLock::new(|| {
    let settled =
        || object(vec![("result", RESULT.clone()), ("delivery", DELIVERY.clone())]).optional();
    let remote = object(vec![
        ("originServerIdentity", id()),
        ("serverIdentity", id()),
        ("requestId", words(512)),
        ("kind", one_of(KINDS)),
        ("delivery", REMOTE_DELIVERY.clone().optional()),
    ])
    .strict();
    object(vec![
        ("id", row_id()),
        ("parent", object(vec![("workspaceId", row_id()), ("processId", row_id())])),
        (
            "child",
            object(vec![
                ("workspaceId", row_id()),
                ("processId", row_id()),
                ("serverId", row_id().optional()),
                ("sessionId", row_id().optional()),
                ("requestId", row_id().optional()),
            ]),
        ),
        ("remote", remote.optional()),
        ("title", title()),
        ("kind", literal(Js::str("project-message")).optional()),
        ("messagingOrigin", messaging_origin(row_id, false)),
        ("createdAt", datetime()),
        ("terminal", settled()),
        ("grilling", settled()),
        ("boundary", literal(Js::str("grill")).optional()),
        ("pullRequests", list(PULL_REQUEST.clone()).optional()),
    ])
    .rule(exact_remote_work)
});

pub static JOBS: LazyLock<Schema> = LazyLock::new(|| list(JOB.clone()));

// ---------------------------------------------------------------- request journal

fn request_rules(row: &Js) -> Vec<&'static str> {
    let mut broken = Vec::new();
    if !target_fits(row) {
        broken.push("Only follow-ups require an exact target process");
    }
    if accepted(row) && !child_fits(row) {
        broken.push("Accepted child must match the reserved turn or whole Ralph session");
    }
    broken
}

pub static REQUEST: LazyLock<Schema> = LazyLock::new(|| {
    let refused = |name| object(vec![state(name), ("reason", words(2_000))]).strict();
    let admission = tagged(
        "state",
        vec![
            object(vec![state("reserved")]).strict(),
            object(vec![state("dispatching")]).strict(),
            refused("uncertain"),
            refused("rejected"),
            object(vec![state("accepted"), ("child", CHILD.clone())]).strict(),
        ],
    );
    let transfer = object(vec![
        ("attempts", number().int().non_negative()),
        ("nextAttemptAt", number().non_negative()),
        ("error", text().max(500).optional()),
    ])
    .strict();
    object(vec![
        ("requestId", uuid()),
        ("originServerIdentity", id()),
        ("parent", object(vec![("workspaceId", id()), ("processId", id())]).strict()),
        (
            "destination",
            object(vec![("serverId", id()), ("serverIdentity", id()), ("workspaceId", id())])
                .strict(),
        ),
        ("kind", one_of(KINDS)),
        ("targetProcessId", id().optional()),
        ("intentDigest", digest()),
        ("proofToken", digest().optional()),
        ("title", title()),
        ("purpose", literal(Js::str("project-message")).optional()),
        ("messagingOrigin", messaging_origin(id, true)),
        ("createdAt", datetime()),
        ("admission", admission),
        ("transfer", transfer.optional()),
    ])
    .strict()
    .rule(request_rules)
});

pub static REQUESTS: LazyLock<Schema> = LazyLock::new(|| list(REQUEST.clone()));

// ---------------------------------------------------------------- claims and receipts

/// What ties a request to its origin, its destination and its exact intent.
pub static BINDING: LazyLock<Schema> = LazyLock::new(|| {
    let workspace = || id().refine(is_workspace_id);
    object(vec![
        ("version", literal(Js::Num(1.0))),
        ("requestId", uuid()),
        ("originServerIdentity", id()),
        ("parent", object(vec![("workspaceId", workspace()), ("processId", id())]).strict()),
        (
            "destination",
            object(vec![("serverIdentity", id()), ("workspaceId", workspace())]).strict(),
        ),
        ("kind", one_of(KINDS)),
        ("targetProcessId", id().optional()),
        ("intentDigest", digest()),
    ])
    .strict()
});

fn claim_rules(claim: &Js) -> Vec<&'static str> {
    if target_fits(claim) {
        vec![]
    } else {
        vec!["Only follow-ups require a target process"]
    }
}

/// A binding with the origin's private secret for this request.
pub static CLAIM: LazyLock<Schema> =
    LazyLock::new(|| BINDING.clone().extend(vec![("proofToken", digest())]).rule(claim_rules));

fn terminal() -> Schema {
    object(vec![("result", RESULT.clone()), ("recordedAt", datetime())]).strict().optional()
}

/// The receipt the destination answers.
pub static RECEIPT: LazyLock<Schema> = LazyLock::new(|| {
    let part = || words(512);
    let child = object(vec![("processId", part()), ("sessionId", part().optional())]).strict();
    let admission = tagged(
        "state",
        vec![
            object(vec![state("accepted"), ("child", child)]).strict(),
            object(vec![("state", one_of(&["dispatching", "uncertain", "rejected"]))]).strict(),
        ],
    );
    BINDING.clone().extend(vec![("admission", admission), ("terminal", terminal())])
});

fn admission_rules(row: &Js) -> Vec<&'static str> {
    let mut broken = Vec::new();
    if row.prop("terminal").truthy() {
        if !accepted(row) {
            broken.push("Only accepted execution can return a result");
        }
        let result = row.prop("terminal").prop("result");
        if !is(&result.prop("terminalEventId"), &claims::terminal_event_id(row))
            || (is(&result.prop("outcome"), "capped") && !is(&row.prop("kind"), "ralph"))
        {
            broken.push("Terminal outcome must match the registered request");
        }
    }
    if !target_fits(row) {
        broken.push("Only follow-ups require an exact target");
    }
    if accepted(row) && !child_fits(row) {
        broken.push("Child must match the exact turn or whole Ralph session");
    }
    broken
}

/// The destination's own record of a claimed request.
pub static ADMISSION: LazyLock<Schema> = LazyLock::new(|| {
    let admission = tagged(
        "state",
        vec![
            object(vec![state("dispatching")]).strict(),
            object(vec![state("uncertain")]).strict(),
            object(vec![state("rejected")]).strict(),
            object(vec![state("accepted"), ("child", CHILD.clone())]).strict(),
        ],
    );
    BINDING
        .clone()
        .extend(vec![
            ("executionId", uuid()),
            ("createdAt", datetime()),
            ("admission", admission),
            ("receiptTokenDigest", digest().optional()),
            ("terminal", terminal()),
        ])
        .rule(admission_rules)
});

pub static ADMISSIONS: LazyLock<Schema> = LazyLock::new(|| list(ADMISSION.clone()));

// ---------------------------------------------------------------- execution intents

fn intent_rules(intent: &Js) -> Vec<&'static str> {
    if target_fits(intent) {
        vec![]
    } else {
        vec!["Invalid input"]
    }
}

pub static INTENT: LazyLock<Schema> = LazyLock::new(|| {
    object(vec![
        ("version", literal(Js::Num(1.0))),
        ("kind", one_of(KINDS)),
        ("workspaceId", text().refine(is_workspace_id)),
        ("targetProcessId", id().optional()),
        ("body", record()),
    ])
    .strict()
    .rule(intent_rules)
});

const EFFORTS: &[&str] = &["low", "medium", "high", "xhigh"];

/// The body a launch, a Ralph run or a follow-up carries.
pub fn body(kind: &str) -> Schema {
    let words = || text().min(1).refine(not_blank);
    let ai = || {
        let config = object(vec![
            ("model", words().max(512).optional()),
            ("reasoningEffort", one_of(EFFORTS).optional()),
            ("effortTier", one_of(&["very-low", "low", "medium", "high"]).optional()),
        ])
        .strict();
        vec![
            ("provider", one_of(&["copilot", "claude", "codex", "freehand"]).optional()),
            ("autoProviderRouting", boolean().optional()),
            ("config", config.optional()),
            ("title", words().max(80).optional()),
        ]
    };
    match kind {
        "launch" => object(vec![
            ("content", words()),
            ("mode", one_of(&["ask", "autopilot"]).optional()),
            ("priority", one_of(&["high", "normal", "low"]).optional()),
        ])
        .extend(ai())
        .strict(),
        "ralph" => object(vec![
            ("goalSpec", words()),
            ("entryPoint", one_of(&["grill", "execute"]).optional()),
        ])
        .extend(ai())
        .strict(),
        _ => object(vec![
            ("content", words()),
            ("mode", one_of(&["ask", "autopilot", "plan"]).optional()),
            ("model", text().min(1).max(512).optional()),
            ("reasoningEffort", one_of(EFFORTS).optional()),
        ])
        .strict(),
    }
}
