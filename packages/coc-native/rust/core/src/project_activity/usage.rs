//! A project's token usage, pull requests, changed lines and files, summed
//! from its chats here and the answers of the servers its other threads run
//! on. Times cross as epoch milliseconds.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use super::{first_text, items, text, text_of};
use crate::agent_contract::{PartialTokenUsage, TokenUsage};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;
use crate::usage_cost::{
    aggregate_chat_usage, sum_token_usage, usage_model_key, UsageRecord, UsageTurn,
};

const SUMS: [&str; 5] =
    ["pullRequests", "mergedPullRequests", "linesAdded", "linesRemoved", "artifacts"];

fn usage_of(value: &Js) -> PartialTokenUsage {
    let json = value.stringify().unwrap_or_default();
    serde_json::from_str(&json).unwrap_or_default()
}

fn usage_js(usage: &TokenUsage) -> Js {
    serde_json::to_string(usage).ok().and_then(|json| Js::parse(&json)).unwrap_or(Js::Null)
}

fn sum(usages: &[Js]) -> Js {
    usage_js(&sum_token_usage(&usages.iter().map(usage_of).collect::<Vec<_>>()))
}

/// `value ?? 0`.
fn number(value: &Js, key: &str) -> f64 {
    match value.prop(key) {
        Js::Num(n) => n,
        _ => 0.0,
    }
}

fn by_tokens(a: &Js, b: &Js) -> Ordering {
    let total = |row: &Js| number(&row.prop("usage"), "totalTokens");
    total(b).total_cmp(&total(a))
}

fn models(mut rows: Vec<Js>) -> Js {
    rows.sort_by(by_tokens);
    Js::Arr(rows)
}

fn model_row(model: &str, usage: Js) -> Js {
    Js::obj(vec![("model", Js::str(model)), ("usage", usage)])
}

fn with_sums(mut result: Js, threads: &[Js]) -> Js {
    for key in SUMS {
        result.set(key, Js::Num(threads.iter().map(|row| number(row, key)).sum()));
    }
    result
}

/// `{ chats }` with, per chat: `id`, `customTitle`, `title`, `promptPreview`,
/// `workspaceId`, `projectChat`, `startedAt`, `linkId`, `model`, `provider`,
/// `usage`, `boundPullRequests` (a count), `pullRequests` (each `{ merged,
/// additions, deletions }`) and `artifacts`. Chats without usage are left out.
pub(super) fn summary(op: &Js) -> Js {
    let chats = items(op, "chats");
    let used: Vec<&Js> = chats
        .iter()
        .filter(|chat| {
            matches!(chat.prop("usage"), Js::Obj(_))
                || items(chat, "usageTurns")
                    .iter()
                    .any(|turn| matches!(turn.prop("tokenUsage"), Js::Obj(_)))
        })
        .collect();
    let records: Vec<UsageRecord> = used
        .iter()
        .map(|chat| {
            let (model, provider) = (text_of(&chat.prop("model")), text_of(&chat.prop("provider")));
            let turns = items(chat, "usageTurns")
                .iter()
                .filter_map(|turn| {
                    let usage = turn.prop("tokenUsage");
                    if !matches!(usage, Js::Obj(_)) {
                        return None;
                    }
                    let timestamp_ms = match turn.prop("timestamp") {
                        Js::Num(value) => value,
                        Js::Str(value) => date_parse(&value),
                        _ => f64::NAN,
                    };
                    let turn_model = text_of(&turn.prop("model"))
                        .filter(|value| !value.trim().is_empty())
                        .or_else(|| model.clone());
                    let turn_provider = text_of(&turn.prop("provider"))
                        .filter(|value| !value.trim().is_empty())
                        .or_else(|| provider.clone());
                    Some(UsageTurn {
                        timestamp_ms,
                        model_key: usage_model_key(turn_model.as_deref(), turn_provider.as_deref()),
                        usage: usage_of(&usage),
                    })
                })
                .collect();
            UsageRecord {
                id: text(chat, "id"),
                start_ms: number(chat, "startedAt"),
                model_key: usage_model_key(model.as_deref(), provider.as_deref()),
                usage: matches!(chat.prop("usage"), Js::Obj(_))
                    .then(|| usage_of(&chat.prop("usage"))),
                turns,
            }
        })
        .collect();
    let total = aggregate_chat_usage(&records);
    let by_id: HashMap<String, &Js> = used.iter().map(|chat| (text(chat, "id"), *chat)).collect();
    let threads: Vec<Js> = total
        .chats
        .iter()
        .filter_map(|row| {
            let chat = by_id.get(&row.id)?;
            let prs = items(chat, "pullRequests");
            let merged = prs.iter().filter(|pr| pr.prop("merged").truthy()).count();
            let lines = |key: &str| prs.iter().map(|pr| number(pr, key)).sum::<f64>();
            let bound = number(chat, "boundPullRequests").max(prs.len() as f64);
            let title = first_text(chat, &["customTitle", "title", "promptPreview", "id"]);
            Some(Js::obj(vec![
                ("chatId", Js::str(&row.id)),
                ("title", Js::str(js_trim(&title))),
                ("workspaceId", Js::Str(text(chat, "workspaceId"))),
                ("serverId", Js::str("")),
                ("serverLabel", Js::str("")),
                ("projectChat", Js::Bool(chat.prop("projectChat").truthy())),
                ("model", Js::str(&row.model)),
                ("usage", usage_js(&row.usage)),
                ("pullRequests", Js::Num(bound)),
                ("mergedPullRequests", Js::Num(merged as f64)),
                ("linesAdded", Js::Num(lines("additions"))),
                ("linesRemoved", Js::Num(lines("deletions"))),
                ("artifacts", Js::Num(number(chat, "artifacts"))),
                ("startedAt", chat.prop("startedAt")),
                ("linkId", Some(chat.prop("linkId")).filter(Js::truthy).unwrap_or(Js::Undef)),
            ]))
        })
        .collect();
    // The rows listed, less the project chat: the tile and the list count the
    // same chats.
    let counted = threads.iter().filter(|row| !row.prop("projectChat").truthy()).count();
    let by_model = total.by_model.iter().map(|(m, usage)| model_row(m, usage_js(usage))).collect();
    let result = Js::obj(vec![
        ("total", usage_js(&total.total)),
        ("models", models(by_model)),
        ("threads", Js::Arr(threads.clone())),
        ("threadCount", Js::Num(counted as f64)),
        ("uncountedServers", Js::Arr(Vec::new())),
        ("fileCount", Js::Num(0.0)),
        ("fileBytes", Js::Num(0.0)),
    ]);
    with_sums(result, &threads)
}

/// `{ local, servers, fileCount, fileBytes }`: this server's summary with the
/// answers of the others added. A server is `{ label, usage?, threads }`,
/// where `threads` are the links it was asked about (`processId`, `linkId`,
/// `serverId`, `title`, and the pull requests the sandbox listing knows); one
/// without `usage` is named as uncounted.
pub(super) fn merge(op: &Js) -> Js {
    let local = op.prop("local");
    let mut uncounted: Vec<String> = Vec::new();
    let mut remote = Vec::new();
    let mut totals = vec![local.prop("total")];
    let mut by_model: Vec<(String, Vec<Js>)> = Vec::new();
    let mut add_models = |usage: &Js| {
        for row in items(usage, "models") {
            let model = text(&row, "model");
            match by_model.iter_mut().find(|(m, _)| *m == model) {
                Some((_, usages)) => usages.push(row.prop("usage")),
                None => by_model.push((model, vec![row.prop("usage")])),
            }
        }
    };
    add_models(&local);
    for server in items(op, "servers") {
        let usage = server.prop("usage");
        if !usage.truthy() {
            uncounted.push(text(&server, "label"));
            continue;
        }
        totals.push(usage.prop("total"));
        add_models(&usage);
        let links = items(&server, "threads");
        for row in items(&usage, "threads") {
            let chat = row.prop("chatId");
            let link = links.iter().rev().find(|link| link.prop("processId") == chat);
            let link = link.cloned().unwrap_or(Js::Undef);
            let title = [row.prop("title"), link.prop("title"), chat];
            let title = title.into_iter().find(Js::truthy).unwrap_or(Js::str(""));
            // The sandbox listing knows the pull requests the thread opened.
            let most = |key: &str| Js::Num(number(&row, key).max(number(&link, key)));
            let mut merged = row.spread(vec![
                ("title", title),
                ("serverId", Js::Str(text(&link, "serverId"))),
                ("serverLabel", server.prop("label")),
                ("projectChat", Js::Bool(false)),
                ("pullRequests", most("pullRequests")),
                ("mergedPullRequests", most("mergedPullRequests")),
            ]);
            for key in ["linesAdded", "linesRemoved", "artifacts"] {
                merged.set(key, Js::Num(number(&row, key)));
            }
            if link.prop("linkId").truthy() {
                merged.set("linkId", link.prop("linkId"));
            }
            remote.push(merged);
        }
    }
    uncounted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let count = number(&local, "threadCount") + remote.len() as f64;
    let mut threads = items(&local, "threads");
    threads.extend(remote);
    threads.sort_by(by_tokens);
    let by_model = by_model.iter().map(|(m, usages)| model_row(m, sum(usages))).collect();
    let result = Js::obj(vec![
        ("total", sum(&totals)),
        ("models", models(by_model)),
        ("threads", Js::Arr(threads.clone())),
        ("threadCount", Js::Num(count)),
        ("uncountedServers", Js::Arr(uncounted.into_iter().map(Js::Str).collect())),
        ("fileCount", op.prop("fileCount")),
        ("fileBytes", op.prop("fileBytes")),
    ]);
    with_sums(result, &threads)
}

/// Number and total size of the files under `dir`; links are not followed,
/// and what cannot be read is left out.
pub fn folder_size(dir: &Path) -> (u64, u64) {
    let (mut count, mut bytes) = (0, 0);
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            let (more, size) = folder_size(&entry.path());
            count += more;
            bytes += size;
        } else if kind.is_file() {
            count += 1;
            bytes += entry.metadata().map_or(0, |meta| meta.len());
        }
    }
    (count, bytes)
}
