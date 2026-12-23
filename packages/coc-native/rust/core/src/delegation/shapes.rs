//! The shapes of the ledger's rows.

use std::sync::LazyLock;

use super::is;
use crate::forge_utils::js_trim;
use crate::js_schema::{
    boolean, datetime, list, literal, number, object, one_of, tagged, text, Schema,
};
use crate::ralph::json::Js;
use crate::shared_git::pull_requests::parse_url;

pub const MAX_RESULT_SUMMARY: usize = 8_000;

const KINDS: &[&str] = &["launch", "follow-up", "ralph"];
const CONNECTORS: &[&str] = &["whatsapp", "teams"];

fn state(value: &str) -> (&'static str, Schema) {
    ("state", literal(Js::str(value)))
}

fn not_blank(value: &str) -> bool {
    !js_trim(value).is_empty()
}

/// An id in the job ledger.
fn row_id() -> Schema {
    text().min(1)
}

/// A server's identity.
fn id() -> Schema {
    text().min(1).max(512).refine(not_blank)
}

fn title() -> Schema {
    text().min(1).max(80)
}

fn words(max: usize) -> Schema {
    text().min(1).max(max)
}

/// The message chat a job was asked from.
fn messaging_origin() -> Schema {
    let mirror = object(vec![
        ("workspaceId", row_id()),
        ("processId", row_id()),
        ("requestId", row_id()),
        ("bindingId", row_id()),
    ]);
    object(vec![
        ("connector", one_of(CONNECTORS)),
        ("chatKey", row_id()),
        ("threadId", row_id().optional()),
        ("desktopMirror", mirror.optional()),
    ])
    .optional()
}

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

/// Saved by the removed polling protocol; nothing writes it now.
static REMOTE_DELIVERY: LazyLock<Schema> = LazyLock::new(|| {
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
    let reply_to =
        object(vec![("serverIdentity", id()), ("workspaceId", row_id()), ("jobId", row_id())])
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
        ("replyTo", reply_to.optional()),
        ("title", title()),
        ("kind", literal(Js::str("project-message")).optional()),
        ("messagingOrigin", messaging_origin()),
        ("createdAt", datetime()),
        ("terminal", settled()),
        ("grilling", settled()),
        ("boundary", literal(Js::str("grill")).optional()),
        ("pullRequests", list(PULL_REQUEST.clone()).optional()),
    ])
    .rule(exact_remote_work)
});

pub static JOBS: LazyLock<Schema> = LazyLock::new(|| list(JOB.clone()));
