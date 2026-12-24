//! Shortens the history of a chat's session: the CLI's own `/compact`, as
//! `compactSession` of coc's `agents/claude-sdk-service.ts` runs it, on a CLI
//! of its own that goes on with the session.

use std::sync::Arc;
use std::time::Duration;

use coc_native_core::agent_rules;
use coc_native_core::claude::turn::context_snapshot;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::time::timeout;

use super::prepare::{self, Compact, Host};
use super::provider::ClaudeProvider;
use crate::chat_turns::{CompactError, Compaction};
use crate::claude_turns::Query;

/// How long the CLI gets to say which commands it has.
const COMMANDS_TIMEOUT: Duration = Duration::from_secs(5);

/// What the CLI reported.
#[derive(Default)]
struct Report {
    /// What was removed; `Undef` when there was nothing to shorten.
    boundary: Js,
    /// The hook's summary.
    summary: Option<Js>,
    /// The summary as the session's new first message has it, which starts
    /// with a preamble.
    first_message: Option<Js>,
}

impl ClaudeProvider {
    pub(super) async fn compact_session(&self, asked: &Compaction) -> Result<Js, CompactError> {
        let (cli, wsl) = self.cli(&asked.working_directory).await?;
        let launch = {
            let (asked, wsl) = (asked.clone(), wsl.clone());
            tokio::task::spawn_blocking(move || {
                prepare::compact(&asked, &cli, &Host::this(), wsl.as_deref())
            })
        };
        let Compact { launch, initialize, context_usage_timeout } =
            launch.await.map_err(|error| error.to_string())??;
        let (query, lines) = Query::start(&launch, Some(&initialize), true, wsl)?;
        let compacted = compact(&query, lines, asked, context_usage_timeout).await;
        // Its next turn reads what this CLI wrote.
        query.close().await;
        compacted
    }
}

async fn compact(
    query: &Arc<Query>,
    mut lines: mpsc::UnboundedReceiver<Value>,
    asked: &Compaction,
    usage_timeout: Duration,
) -> Result<Js, CompactError> {
    let commands = timeout(COMMANDS_TIMEOUT, commands(&mut lines)).await.unwrap_or(Js::Undef);
    let args = Js::obj(vec![("commands", commands)]);
    if agent_rules::run("claude.canCompact", &args)? != Js::Bool(true) {
        return Err(CompactError::Unsupported);
    }
    let prompt = match asked.instructions.as_deref().map(str::trim) {
        Some(text) if !text.is_empty() => format!("/compact {text}"),
        _ => "/compact".to_owned(),
    };
    let message = json!({
        "type": "user",
        "message": { "role": "user", "content": prompt },
        "parent_tool_use_id": null,
    });
    query.input(&message.to_string())?;
    let report = follow(query, &mut lines).await?;
    // Only a compaction that ran changed the usage. Read before the CLI's
    // input closes, which ends it.
    let usage = if report.boundary.prop("trigger") == Js::str("manual") {
        let usage = timeout(usage_timeout, query.control("get_context_usage")).await;
        let usage = usage.ok().and_then(Result::ok).and_then(|usage| Json::parse(&usage));
        let usage = usage.and_then(|usage| context_snapshot(&usage)).unwrap_or_default();
        Js::Obj(usage.into_iter().map(|(key, tokens)| (key, Js::Num(tokens))).collect())
    } else {
        Js::Undef
    };
    let result = agent_rules::run(
        "claude.compactResult",
        &Js::obj(vec![
            ("boundary", report.boundary),
            ("summary", report.summary.or(report.first_message).unwrap_or(Js::Undef)),
            ("usage", if usage.spread_entries().is_empty() { Js::Undef } else { usage }),
        ]),
    )?;
    Ok(result)
}

/// The commands the CLI says it has once it is up.
async fn commands(lines: &mut mpsc::UnboundedReceiver<Value>) -> Js {
    while let Some(line) = lines.recv().await {
        match line["kind"].as_str().unwrap_or_default() {
            "initialized" => return Js::from_value(&line["response"]["commands"]),
            "initializeFailed" | "closed" => break,
            _ => {}
        }
    }
    Js::Undef
}

/// Read the CLI's lines to the end of the `/compact` turn.
async fn follow(
    query: &Query,
    lines: &mut mpsc::UnboundedReceiver<Value>,
) -> Result<Report, String> {
    let mut report = Report { boundary: Js::Undef, ..Report::default() };
    while let Some(line) = lines.recv().await {
        match line["kind"].as_str().unwrap_or_default() {
            "request" => {
                let id = line["requestId"].as_str().unwrap_or_default();
                if line["subtype"] != "hook_callback" {
                    let _ = query.respond(id, Err("CoC does not answer this in a compaction."));
                    continue;
                }
                let summary = &line["request"]["input"]["compact_summary"];
                if summary.as_str().is_some_and(|text| !text.trim().is_empty()) {
                    report.summary = Some(Js::from_value(summary));
                }
                let _ = query.respond(id, Ok("{}"));
            }
            "frame" => {
                let frame = line["line"].as_str().and_then(Js::parse).unwrap_or(Js::Undef);
                let is = |key: &str, value: &str| frame.prop(key) == Js::str(value);
                if is("type", "system") && is("subtype", "compact_boundary") {
                    report.boundary = frame.prop("compact_metadata");
                } else if is("type", "user") {
                    if report.boundary.truthy() && report.first_message.is_none() {
                        let text = agent_rules::run("claude.userText", &frame)?;
                        report.first_message = Some(text).filter(Js::truthy);
                    }
                } else if is("type", "result") {
                    break;
                }
            }
            "closed" => match line["exitError"].as_str() {
                Some(error) => return Err(error.to_owned()),
                None => break,
            },
            _ => {}
        }
    }
    Ok(report)
}
