//! `ask_user`: questions posted to the user as a card, and every way they are
//! answered. The tool does not block: it posts the card and returns, and the
//! answers wake the chat later. Two prompts still hold a tool call until they
//! settle, in the server's in-memory map: approval prompts, and
//! `sensitive-input` questions, whose receipt the model needs to go on.
//!
//! Pure decisions over JSON: the server keeps the map, the event stream and
//! the process store. `ask_user` run by `coc-server` calls it ([`call`]); the
//! Node server carries out the plan of `askUser.plan` itself:
//! - `{ close }`: close these posted questions;
//! - `{ result }`: nobody can answer, return this;
//! - `{ payloads, result }`: post the card, then return the result;
//! - `{ payloads }`: post the card and wait for every answer.

use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;

use super::{is, items, trimmed, Host, ToolError, ToolResult};
use crate::devtunnel::js::is_integer;
use crate::ralph::json::Js;
use crate::shared_chat::ASK_USER_RESUME_BLOCK_TAG;

const TEXTAREA_MAX_BYTES: usize = 32 * 1024;
const SINKS: &[&str] = &["browser.cookies"];
const RECEIPT_FAILURES: &[&str] = &["invalid-input", "import-failed"];
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
/// Most answered questions kept per chat; the oldest go first.
const MAX_NOTES: usize = 200;
const OPEN_QUESTIONS_TAG: &str = "coc-open-questions";

const POSTED_GUIDANCE: &str = "The question card is posted and the user has not answered yet. Do not wait, poll, or ask the same question again. Continue with work that does not depend on the answer, or end your turn. The answers will arrive later as a new user message.";
const NEEDS_CONTEXT_GUIDANCE: &str = "The user marked this question as needing more context. Provide the missing context and ask a revised version of this question again if the answer is still needed. If the question is no longer needed after processing the other answers, explain why instead of ignoring it.";
const UNAVAILABLE_GUIDANCE: &str = "No user is available to answer in this run. Proceed using your best judgment, state the assumption you made explicitly in your output, and do not call ask_user again this turn.";
const SENSITIVE_UNAVAILABLE_GUIDANCE: &str = "Sensitive input can only be answered in the CoC desktop app dashboard, and nobody can answer it in this run. Do not ask the user to paste the secret into chat or any other channel. Tell the user to open CoC desktop and ask again from there, or continue without it.";
/// Why a close without the user's answer was refused.
const CLOSE_NEEDS_ANSWER_NOTE: &str = "Questions in keptOpen stay open: close a question only with the answer the user gave in chat, in their words. Leave a question the user has not answered open, even if you think it no longer matters; the user can dismiss it on the card.";
const RESUME_NEEDS_CONTEXT_GUIDANCE: &str = "the user needs more context before they can answer; provide the missing context and ask a revised version of that question again if the answer is still needed.";

pub(super) fn run(op: &str, args: &Js, ctx: &Js) -> ToolResult {
    match op {
        "askUser.plan" => ask(args, ctx),
        "askUser.approval" => Ok(approval_payload(args, ctx)),
        "askUser.validate" => Ok(validate(&args.prop("questions"), &args.prop("answers"))),
        "askUser.response" => Ok(response(args)),
        "askUser.parseReceipt" => Ok(parse_receipt(&args.prop("receipt")).unwrap_or(Js::Null)),
        "askUser.close" => Ok(close(&args.prop("pending"), &args.prop("requests"))),
        "askUser.openBlock" => Ok(open_questions_block(&args.prop("pending"))),
        "askUser.answerRecord" => Ok(answer_record(args)),
        "askUser.resumeMessage" => Ok(Js::Str(resume_message(&args.prop("record")))),
        "askUser.notes" => Ok(answer_notes(args)),
        "askUser.addNotes" => Ok(add_notes(args)),
        "askUser.answeredResult" => Ok(answered_result(args)),
        "askUser.answeredQuestions" => Ok(answered_questions(args)),
        "askUser.answeredCards" => Ok(answered_cards(args)),
        _ => Err(ToolError::new(format!("unknown LLM tool: {op}"))),
    }
}

/// Host: `askUser.turn()` → the plan's `ctx`, as the turn is now;
/// `askUser.close(requests)` → the result; `askUser.post(payloads)`;
/// `askUser.wait(payloads)` → the answers.
pub(super) async fn call(args: &Js, host: &impl Host) -> ToolResult {
    let ctx = host.call("askUser.turn", vec![]).await?;
    let plan = ask(args, &ctx)?;
    if let Some(requests) = plan.get("close") {
        return host.call("askUser.close", vec![requests.clone()]).await;
    }
    let result = plan.prop("result");
    let Some(payloads) = plan.get("payloads") else { return Ok(result) };
    if result == Js::Undef {
        return host.call("askUser.wait", vec![payloads.clone()]).await;
    }
    host.call("askUser.post", vec![payloads.clone()]).await?;
    Ok(result)
}

fn yes() -> Js {
    Js::Bool(true)
}

fn uuid() -> Js {
    Js::Str(uuid::Uuid::new_v4().to_string())
}

// ---------------------------------------------------------------------------
// Asking
// ---------------------------------------------------------------------------

/// `ctx`: `canClose`, `sensitive` (the feature is on), `interactive` (a human
/// can answer this turn) and `turnIndex`.
fn ask(args: &Js, ctx: &Js) -> ToolResult {
    let close = args.prop("close");
    if close != Js::Undef {
        return close_requests(args, &close, ctx);
    }
    let questions = args.prop("questions");
    let questions = items(&questions);
    if questions.is_empty() {
        return Err(ToolError::new("ask_user requires at least one question"));
    }
    for question in questions {
        validate_question(question, ctx.prop("sensitive").truthy())?;
    }
    // Cron, wake-up and trigger turns have nobody to answer: a card posted
    // there could never settle.
    if is_false(&ctx.prop("interactive")) {
        let responses =
            questions.iter().map(|q| unavailable(uuid(), is(&q.prop("type"), "sensitive-input")));
        return Ok(Js::obj(vec![("result", Js::Arr(responses.collect()))]));
    }

    let batch_id = uuid();
    let payloads = questions
        .iter()
        .enumerate()
        .map(|(index, q)| payload(q, index, questions.len(), &batch_id, ctx))
        .collect::<Result<Vec<_>, _>>()?;
    let waits = questions.iter().any(|q| is(&q.prop("type"), "sensitive-input"));
    let ids = payloads.iter().map(|p| p.prop("questionId")).collect();
    let mut plan = Js::obj(vec![("payloads", Js::Arr(payloads))]);
    if !waits {
        let posted = vec![
            ("status", Js::str("posted")),
            ("batchId", batch_id),
            ("questionIds", Js::Arr(ids)),
            ("guidance", Js::str(POSTED_GUIDANCE)),
        ];
        plan.set("result", Js::obj(posted));
    }
    Ok(plan)
}

fn is_false(value: &Js) -> bool {
    matches!(value, Js::Bool(false))
}

fn close_requests(args: &Js, close: &Js, ctx: &Js) -> ToolResult {
    if args.prop("questions") != Js::Undef {
        return Err(ToolError::new("ask_user takes either questions or close, not both"));
    }
    let mut requests = Vec::new();
    for item in items(close) {
        let id = item.prop("questionId");
        let answer = item.prop("answer");
        if trimmed(&id).is_empty() || !matches!(answer, Js::Undef | Js::Str(_)) {
            requests.clear();
            break;
        }
        requests.push(Js::obj(vec![("questionId", Js::str(trimmed(&id))), ("answer", answer)]));
    }
    if requests.is_empty() {
        return Err(ToolError::new("ask_user close requires a list of { questionId, answer? }"));
    }
    if !ctx.prop("canClose").truthy() {
        return Err(ToolError::new("ask_user close is not available in this chat"));
    }
    Ok(Js::obj(vec![("close", Js::Arr(requests))]))
}

fn validate_question(question: &Js, sensitive_enabled: bool) -> Result<(), ToolError> {
    let fail = |message: &str| Err(ToolError::new(message));
    if question.is_nullish() {
        return fail("ask_user questions must be objects");
    }
    let kind = question.prop("type");
    if is(&kind, "textarea") {
        if question.prop("options") != Js::Undef {
            return fail("ask_user textarea does not accept options");
        }
        match question.prop("defaultValue") {
            Js::Undef => {}
            Js::Str(draft) if draft.len() > TEXTAREA_MAX_BYTES => {
                return fail("ask_user textarea defaultValue must be at most 32 KiB UTF-8");
            }
            Js::Str(_) => {}
            _ => return fail("ask_user textarea defaultValue must be a string"),
        }
    }
    if is(&kind, "sensitive-input") {
        if !sensitive_enabled {
            return fail(
                "ask_user question type \"sensitive-input\" is not enabled on this server",
            );
        }
        if !SINKS.iter().any(|sink| is(&question.prop("sink"), sink)) {
            return Err(ToolError::new(format!(
                "ask_user sensitive-input requires sink to be one of: {}",
                SINKS.join(", ")
            )));
        }
        let sink_args = question.prop("sinkArgs");
        if trimmed(&sink_args.prop("domain")).is_empty() {
            return fail("ask_user sensitive-input requires sinkArgs.domain");
        }
        if !matches!(sink_args.prop("viewId"), Js::Undef | Js::Str(_)) {
            return fail("ask_user sensitive-input sinkArgs.viewId must be a string");
        }
    }
    Ok(())
}

/// One question as the card shows it.
fn payload(question: &Js, index: usize, count: usize, batch: &Js, ctx: &Js) -> ToolResult {
    let mut payload = Js::obj(vec![
        ("batchId", batch.clone()),
        ("questionId", uuid()),
        ("question", question.prop("question")),
        ("type", question.prop("type")),
    ]);
    if is(&question.prop("type"), "sensitive-input") {
        let args = question.prop("sinkArgs");
        let mut sink_args = Js::obj(vec![("domain", Js::str(trimmed(&args.prop("domain"))))]);
        if args.prop("viewId").truthy() {
            sink_args.set("viewId", args.prop("viewId"));
        }
        payload.set("sink", question.prop("sink"));
        payload.set("sinkArgs", sink_args);
    } else {
        let (options, recommended) =
            settle_recommended(question.prop("options"), &question.prop("recommended"))?;
        payload.set("options", options);
        payload.set("recommended", recommended);
        payload.set("defaultValue", question.prop("defaultValue"));
    }
    payload.set("turnIndex", ctx.prop("turnIndex"));
    payload.set("index", Js::Num(index as f64));
    payload.set("batchSize", Js::Num(count as f64));
    Ok(payload)
}

/// Settle which option is recommended, so every client gets it as an index
/// and none shows a "(recommended)" marker in a label. With no index set, a
/// marker on exactly one option sets it; markers are stripped whenever the
/// index is known. A `recommended` that is no option index is an error.
fn settle_recommended(options: Js, recommended: &Js) -> Result<(Js, Js), ToolError> {
    /// "(recommended)" or "[recommended]" anywhere, or a trailing "— recommended".
    static MARKER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)\s*\(\s*recommended\s*\)|\s*\[\s*recommended\s*\]|\s+[—–-]+\s*recommended\s*$",
        )
        .expect("valid regex")
    });
    static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s{2,}").expect("valid regex"));

    let list = items(&options);
    if list.is_empty() {
        return Ok((options, Js::Undef));
    }
    let index = match recommended {
        Js::Undef | Js::Null => None,
        Js::Num(n) if *n == -1.0 => None,
        Js::Num(n) if is_integer(*n) && *n >= 0.0 && *n < list.len() as f64 => Some(*n),
        _ => {
            return Err(ToolError::new(format!(
                "ask_user recommended must be an option index from 0 to {}",
                list.len() - 1
            )));
        }
    };
    let index = match index {
        Some(index) => index,
        None => {
            let mut marked = list.iter().enumerate().filter(
                |(_, option)| matches!(option.get("label"), Some(Js::Str(l)) if MARKER.is_match(l)),
            );
            match (marked.next(), marked.next()) {
                (Some((index, _)), None) => index as f64,
                _ => return Ok((options, Js::Undef)),
            }
        }
    };
    let stripped = list.iter().map(|option| match option.get("label") {
        Some(Js::Str(label)) => {
            let text = MARKER.replace_all(label, "");
            let text = SPACES.replace_all(&text, " ");
            let text = crate::schedules::js_trim(&text);
            option.spread(vec![("label", Js::str(if text.is_empty() { label } else { text }))])
        }
        _ => option.clone(),
    });
    Ok((Js::Arr(stripped.collect()), Js::Num(index)))
}

/// The card that holds a dangerous command (`kind: 'dangerous-command'`) or a
/// gated tool call (`'llm-tool'`) until the user decides. Clients that do not
/// know `approval` still show a usable three-option question.
fn approval_payload(request: &Js, ctx: &Js) -> Js {
    let tool = is(&request.prop("kind"), "llm-tool");
    let field = |key: &str| request.prop(key).js_string();
    let question = if tool {
        format!("Allow the {} tool to run?\n\n{}", field("label"), field("argsJson"))
    } else {
        format!("Allow this command to run?\n\n{}", field("command"))
    };
    let descriptions = if tool {
        [
            "Run this tool call now. Ask again next time.",
            "Run it, and stop asking about this tool for the rest of this chat.",
            "Skip the tool call and tell the model you denied it.",
        ]
    } else {
        [
            "Run this command now. Ask again next time.",
            "Run it, and stop asking about this rule for the rest of this chat.",
            "Block the command and tell the model why.",
        ]
    };
    let options = [
        ("approve-once", "Approve once"),
        ("approve-session", "Approve for this session"),
        ("deny", "Deny"),
    ];
    let options = options.iter().zip(descriptions).map(|((value, label), description)| {
        Js::obj(vec![
            ("value", Js::str(*value)),
            ("label", Js::str(*label)),
            ("description", Js::str(description)),
        ])
    });
    Js::obj(vec![
        ("batchId", uuid()),
        ("questionId", uuid()),
        ("question", Js::Str(question)),
        ("type", Js::str("select")),
        ("options", Js::Arr(options.collect())),
        ("defaultValue", Js::str("deny")),
        ("turnIndex", ctx.prop("turnIndex")),
        ("index", Js::Num(0.0)),
        ("batchSize", Js::Num(1.0)),
        ("approval", request.clone()),
    ])
}

// ---------------------------------------------------------------------------
// Answering
// ---------------------------------------------------------------------------

fn unavailable(id: Js, sensitive: bool) -> Js {
    let guidance = if sensitive { SENSITIVE_UNAVAILABLE_GUIDANCE } else { UNAVAILABLE_GUIDANCE };
    Js::obj(vec![
        ("questionId", id),
        ("answer", Js::Null),
        ("skipped", yes()),
        ("reason", Js::str("unavailable")),
        ("guidance", Js::str(guidance)),
    ])
}

/// What a held question resolves with. `args`: `questionId`, the question's
/// `type` and `defaultValue`, how it settled (`kind`), `answer` and `note`.
/// Null when a plain answer (such as one from the messaging relay) cannot
/// settle it: it would be the secret, or the draft is unusable.
fn response(args: &Js) -> Js {
    let id = args.prop("questionId");
    let kind = args.prop("type");
    let answer = args.prop("answer");
    let skipped = |reason: &str| {
        Js::obj(vec![
            ("questionId", id.clone()),
            ("answer", Js::Null),
            ("skipped", yes()),
            ("reason", Js::str(reason)),
        ])
    };
    let settled = args.prop("kind").js_string();
    match settled.as_str() {
        "unavailable" => unavailable(id, is(&kind, "sensitive-input")),
        "skipped" => skipped("user-skipped"),
        "cancelled" => skipped("cancelled"),
        "deferred" => {
            let note = args.prop("note");
            let mut deferred = Js::obj(vec![
                ("questionId", id),
                ("answer", Js::Null),
                ("skipped", Js::Bool(false)),
                ("deferred", yes()),
                ("reason", Js::str("needs-context")),
            ]);
            if !trimmed(&note).is_empty() {
                deferred.set("note", Js::str(trimmed(&note)));
            }
            deferred.set("guidance", Js::str(NEEDS_CONTEXT_GUIDANCE));
            deferred
        }
        _ => {
            let textarea = is(&kind, "textarea");
            if settled == "answered"
                && (is(&kind, "sensitive-input") || (textarea && !is_draft_answer(&answer)))
            {
                return Js::Null;
            }
            let mut result = Js::obj(vec![
                ("questionId", id),
                ("answer", answer.clone()),
                ("skipped", Js::Bool(false)),
            ]);
            if let (true, Js::Str(text)) = (textarea, &answer) {
                result.set("edited", Js::Bool(is_edited(text, &args.prop("defaultValue"))));
            }
            result
        }
    }
}

/// A usable textarea answer: non-empty and at most 32 KiB.
fn is_draft_answer(answer: &Js) -> bool {
    matches!(answer, Js::Str(text) if !text.is_empty() && text.len() <= TEXTAREA_MAX_BYTES)
}

fn is_edited(answer: &str, draft: &Js) -> bool {
    let draft = match draft {
        Js::Str(draft) => draft.as_str(),
        _ => "",
    };
    answer.replace("\r\n", "\n") != draft.replace("\r\n", "\n")
}

/// Exact fields only: extra keys could carry a secret back to the model.
pub(crate) fn parse_receipt(value: &Js) -> Option<Js> {
    let Js::Obj(fields) = value else { return None };
    let Js::Bool(ok) = value.prop("ok") else { return None };
    if fields.len() != 2 {
        return None;
    }
    let key = if ok { "count" } else { "reason" };
    let detail = value.prop(key);
    let valid = match &detail {
        Js::Num(n) => ok && is_integer(*n) && (0.0..=MAX_SAFE_INTEGER).contains(n),
        Js::Str(reason) => !ok && RECEIPT_FAILURES.contains(&reason.as_str()),
        _ => false,
    };
    valid.then(|| Js::obj(vec![("ok", Js::Bool(ok)), (key, detail)]))
}

/// Validate a whole batch of answers before any of them settles or is stored.
/// `questions`: `{ questionId, type, sink?, domain? }`.
fn validate(questions: &Js, answers: &Js) -> Js {
    match validate_answers(items(questions), items(answers)) {
        Ok(answers) => Js::obj(vec![("valid", yes()), ("answers", Js::Arr(answers))]),
        Err(reason) => Js::obj(vec![("valid", Js::Bool(false)), ("reason", Js::str(reason))]),
    }
}

fn validate_answers(questions: &[Js], answers: &[Js]) -> Result<Vec<Js>, &'static str> {
    if answers.is_empty() || answers.len() != questions.len() {
        return Err("batch-size");
    }
    let mut seen = HashSet::new();
    answers.iter().map(|answer| validate_answer(questions, answer, &mut seen)).collect()
}

fn validate_answer(
    questions: &[Js],
    answer: &Js,
    seen: &mut HashSet<String>,
) -> Result<Js, &'static str> {
    let id = answer.prop("questionId");
    let question =
        questions.iter().find(|q| q.prop("questionId").strict_eq(&id)).ok_or("question-id")?;
    if !seen.insert(id.js_string()) {
        return Err("question-id");
    }
    let is_true = |key: &str| matches!(answer.get(key), Some(Js::Bool(true)));
    let reason = answer.prop("reason");
    let (given, receipt, note) =
        (answer.prop("answer"), answer.prop("receipt"), answer.prop("note"));
    let skipped = is_true("skipped");
    let deferred = is_true("deferred") || is(&reason, "needs-context");
    let settles = !skipped && !deferred;
    let sensitive = is(&question.prop("type"), "sensitive-input");
    let unavailable = is(&reason, "unavailable");
    if skipped && deferred {
        return Err("skip-and-defer");
    }
    if !matches!(note, Js::Undef | Js::Str(_)) {
        return Err("note");
    }
    if unavailable && !(skipped && sensitive) {
        return Err("unavailable");
    }
    if sensitive {
        if given != Js::Undef {
            return Err("sensitive-answer");
        }
        if !settles && receipt != Js::Undef {
            return Err("unexpected-receipt");
        }
    } else if receipt != Js::Undef {
        return Err("unexpected-receipt");
    } else if settles && given == Js::Undef {
        return Err("missing-answer");
    } else if settles && is(&question.prop("type"), "textarea") && !is_draft_answer(&given) {
        return Err("textarea");
    }

    let mut result = Js::obj(vec![("questionId", id)]);
    if !trimmed(&note).is_empty() {
        result.set("note", Js::str(trimmed(&note)));
    }
    let kind = if unavailable {
        "unavailable"
    } else if skipped {
        "skipped"
    } else if deferred {
        "deferred"
    } else if sensitive {
        let sink = question.prop("sink");
        let domain = question.prop("domain");
        let receipt = parse_receipt(&receipt)
            .filter(|_| SINKS.iter().any(|known| is(&sink, known)) && domain.truthy())
            .ok_or("sensitive-receipt")?;
        let mut answer =
            Js::obj(vec![("ok", receipt.prop("ok")), ("sink", sink), ("domain", domain)]);
        for key in ["count", "reason"] {
            if let Some(value) = receipt.get(key) {
                answer.set(key, value.clone());
            }
        }
        result.set("kind", Js::str("receipt"));
        result.set("answer", answer);
        return Ok(result);
    } else {
        result.set("kind", Js::str("answered"));
        result.set("answer", given);
        return Ok(result);
    };
    result.set("kind", Js::str(kind));
    Ok(result)
}

// ---------------------------------------------------------------------------
// Closing questions the user answered in chat
// ---------------------------------------------------------------------------

/// Posted questions still open on the card. An approval prompt or a secret
/// request holds a tool call of the running turn, so neither is closable.
fn closable(pending: &Js) -> Vec<&Js> {
    items(pending)
        .iter()
        .filter(|q| {
            matches!(q.get("detached"), Some(Js::Bool(true))) && !q.prop("approval").truthy()
        })
        .collect()
}

/// Remove the requested questions from the open set, with no resume turn: the
/// model already has the answers in the conversation. A request without the
/// user's answer leaves its question open.
fn close(pending: &Js, requests: &Js) -> Js {
    let closable = closable(pending);
    let mut closed_ids: Vec<Js> = Vec::new();
    let mut closed = Vec::new();
    let mut not_found = Vec::new();
    let mut kept_open: Vec<Js> = Vec::new();
    for request in items(requests) {
        let id = request.prop("questionId");
        if closed_ids.contains(&id) {
            continue;
        }
        // The last one wins, as in a map by id.
        let Some(question) = closable.iter().rev().find(|q| q.prop("questionId") == id) else {
            not_found.push(id);
            continue;
        };
        let answer = request.prop("answer");
        if trimmed(&answer).is_empty() {
            if !kept_open.contains(&id) {
                kept_open.push(id);
            }
            continue;
        }
        closed.push(Js::obj(vec![
            ("questionId", id.clone()),
            ("question", question.prop("question")),
            ("answer", Js::str(trimmed(&answer))),
            ("reason", Js::str("answered-in-chat")),
        ]));
        closed_ids.push(id);
    }
    let remaining: Vec<Js> = items(pending)
        .iter()
        .filter(|q| !closed_ids.contains(&q.prop("questionId")))
        .cloned()
        .collect();
    let mut result = Js::obj(vec![
        ("status", Js::str("closed")),
        ("closed", Js::Arr(closed)),
        ("notFound", Js::Arr(not_found)),
    ]);
    if !kept_open.is_empty() {
        kept_open.retain(|id| !closed_ids.contains(id));
        result.set("keptOpen", Js::Arr(kept_open));
        result.set("note", Js::str(CLOSE_NEEDS_ANSWER_NOTE));
    }
    let remaining = if remaining.is_empty() { Js::Undef } else { Js::Arr(remaining) };
    Js::obj(vec![("remaining", remaining), ("result", result)])
}

/// The prompt block that tells the model which posted questions are still
/// open. It rides only the outgoing prompt, never the stored turn.
pub fn open_questions_block(pending: &Js) -> Js {
    let open = closable(pending);
    if open.is_empty() {
        return Js::Undef;
    }
    let mut lines = vec![
        format!("<{OPEN_QUESTIONS_TAG}>"),
        "These questions you asked with ask_user are still open on the question card:".to_owned(),
    ];
    lines.extend(open.iter().map(|q| {
        let text = q.prop("question").stringify().unwrap_or_else(|| "undefined".into());
        format!("- {}: {text}", q.prop("questionId").js_string())
    }));
    lines.push(
        "If the user has already answered one of them in chat (in the message below or in an \
         earlier message), close that one now with ask_user { \"close\": [{ \"questionId\": \
         \"...\", \"answer\": \"<the user's answer, in their words>\" }] }, then continue. An open \
         question keeps this chat marked as waiting on the user. Close only questions the user \
         actually answered. Leave every other question open, even if it seems to no longer matter \
         or the message is about something else: the user can still answer or dismiss it on the \
         card."
            .to_owned(),
    );
    lines.push(format!("</{OPEN_QUESTIONS_TAG}>"));
    Js::Str(lines.join("\n"))
}

// ---------------------------------------------------------------------------
// Delivering answers as a wake
// ---------------------------------------------------------------------------

/// An answer as the durable record keeps it: text, since the resumed turn
/// delivers prose.
fn durable(value: &Js) -> Js {
    match value {
        Js::Bool(true) => Js::str("Yes"),
        Js::Bool(false) => Js::str("No"),
        Js::Arr(items) => Js::Arr(items.iter().map(|v| Js::Str(v.js_string())).collect()),
        other => Js::Str(other.js_string()),
    }
}

/// The labels of the options an answer chose; undefined when every chosen
/// value is its own label or the question has no options.
fn chosen_labels(question: &Js, answer: &Js) -> Js {
    let options = question.prop("options");
    let label = |value: &Js| {
        let label = items(&options)
            .iter()
            .find(|option| option.prop("value").strict_eq(value))
            .map_or(Js::Undef, |option| option.prop("label"));
        if label.is_nullish() {
            value.clone()
        } else {
            label
        }
    };
    let labels = match answer {
        Js::Arr(values) => Js::Arr(values.iter().map(label).collect()),
        value => label(value),
    };
    if labels == *answer {
        Js::Undef
    } else {
        labels
    }
}

/// The durable record of a submitted batch, or null when the submission does
/// not validly answer it. `args`: `pending`, `batchId`, `answers`, `submittedAt`.
fn answer_record(args: &Js) -> Js {
    let batch_id = args.prop("batchId");
    let pending = args.prop("pending");
    let batch: Vec<Js> = items(&pending)
        .iter()
        .filter(|q| q.prop("batchId").strict_eq(&batch_id))
        .map(|q| q.spread(vec![("domain", q.prop("sinkArgs").prop("domain"))]))
        .collect();
    let Ok(answers) = validate_answers(&batch, items(&args.prop("answers"))) else {
        return Js::Null;
    };
    let entries = answers.iter().filter_map(|answer| {
        let id = answer.prop("questionId");
        let question = batch.iter().find(|q| q.prop("questionId") == id)?;
        let kind = answer.prop("kind");
        let given = answer.prop("answer");
        let text = if is(&kind, "receipt") {
            Js::opt_str(given.stringify().as_deref())
        } else if is(&kind, "answered") {
            durable(&given)
        } else {
            Js::Null
        };
        let deferred = is(&kind, "deferred");
        let mut entry = Js::obj(vec![
            ("questionId", id),
            ("question", question.prop("question")),
            ("answer", text.clone()),
        ]);
        if text != Js::Null && !is(&kind, "receipt") {
            let labels = chosen_labels(question, &text);
            if labels != Js::Undef {
                entry.set("answerLabel", labels);
            }
        }
        entry.set("skipped", Js::Bool(is(&kind, "skipped") || is(&kind, "unavailable")));
        entry.set("deferred", Js::Bool(deferred));
        if let (true, true, Js::Str(text)) =
            (is(&question.prop("type"), "textarea"), is(&kind, "answered"), &given)
        {
            entry.set("edited", Js::Bool(is_edited(text, &question.prop("defaultValue"))));
        }
        if deferred {
            entry.set("reason", Js::str("needs-context"));
        }
        if let Some(note) = answer.get("note") {
            entry.set("note", note.clone());
        }
        Some(entry)
    });
    Js::obj(vec![
        ("batchId", batch_id),
        ("answers", Js::Arr(entries.collect())),
        ("submittedAt", args.prop("submittedAt")),
    ])
}

fn answer_text(answer: &Js) -> String {
    match answer {
        Js::Arr(values) => values
            .iter()
            .map(|v| if v.is_nullish() { String::new() } else { v.js_string() })
            .collect::<Vec<_>>()
            .join("; "),
        Js::Undef | Js::Null => String::new(),
        value => value.js_string(),
    }
}

/// The user message that delivers a durable record to the resumed agent: a
/// block of instructions the transcript hides, then one numbered entry per
/// question.
fn resume_message(record: &Js) -> String {
    let answers = record.prop("answers");
    let answers = items(&answers);
    let mut instructions = vec![
        "The user answered questions you asked earlier with the ask_user tool. Their answers \
         follow this block. Continue the work with these answers — do not call ask_user again for \
         these same questions."
            .to_owned(),
    ];
    if answers.iter().any(|entry| entry.prop("deferred").truthy()) {
        instructions.push(format!(
            "For a question marked \"not answered yet, needs more context\": {RESUME_NEEDS_CONTEXT_GUIDANCE}"
        ));
    }
    let mut entries = Vec::new();
    for (index, entry) in answers.iter().enumerate() {
        let number = index + 1;
        let (answer, label) = (entry.prop("answer"), entry.prop("answerLabel"));
        // The entries show option labels; the values the agent offered stay
        // in the block, out of the user's bubble.
        if entry.prop("outcome").truthy() {
            instructions.push(format!("Answer {number}: {}", entry.prop("outcome").js_string()));
        } else if label != Js::Undef && answer != Js::Null {
            instructions.push(format!(
                "Answer {number} shows the chosen option label; its option value is: {}",
                answer_text(&answer)
            ));
        }
        let shown = if entry.prop("skipped").truthy() {
            "(skipped, no answer given)".to_owned()
        } else if entry.prop("deferred").truthy() {
            let note = entry.prop("note");
            let note = if note.truthy() {
                format!("\n   Note: \"{}\"", note.js_string())
            } else {
                String::new()
            };
            format!("(not answered yet, needs more context){note}")
        } else {
            answer_text(if label.is_nullish() { &answer } else { &label })
        };
        entries.push(format!(
            "{number}. Question: \"{}\"\n   Answer: {shown}",
            entry.prop("question").js_string()
        ));
    }
    format!(
        "<{ASK_USER_RESUME_BLOCK_TAG}>\n{}\n</{ASK_USER_RESUME_BLOCK_TAG}>\n\n{}",
        instructions.join("\n"),
        entries.join("\n")
    )
}

// ---------------------------------------------------------------------------
// Answered cards in the transcript
// ---------------------------------------------------------------------------

/// Notes of the answers a card sent (`args`: `batchId`, `answers`). None when
/// every question was skipped: that is a dismiss, and the card goes away.
fn answer_notes(args: &Js) -> Js {
    let answers = args.prop("answers");
    if items(&answers).iter().all(|entry| entry.prop("skipped").truthy()) {
        return Js::Arr(vec![]);
    }
    let notes = items(&answers).iter().map(|entry| {
        let (skipped, deferred) = (entry.prop("skipped").truthy(), entry.prop("deferred").truthy());
        let answer = if skipped || deferred { Js::Null } else { entry.prop("answer") };
        let mut note = Js::obj(vec![
            ("questionId", entry.prop("questionId")),
            ("batchId", args.prop("batchId")),
            ("answer", answer),
        ]);
        if skipped {
            note.set("skipped", yes());
        }
        if deferred {
            note.set("deferred", yes());
        }
        note
    });
    Js::Arr(notes.collect())
}

/// What a note keeps of its question.
fn card(question: &Js) -> Js {
    let mut card =
        Js::obj(vec![("question", question.prop("question")), ("type", question.prop("type"))]);
    if let Some(options) = question.get("options") {
        card.set("options", options.clone());
    }
    card
}

/// `args.existing` with `args.notes` added, replacing earlier notes for the
/// same questions; the newest 200. A note keeps its question as asked
/// (`args.pending`), so the card can be shown without reading the turn.
fn add_notes(args: &Js) -> Js {
    let (existing, pending) = (args.prop("existing"), args.prop("pending"));
    let notes: Vec<Js> = items(&args.prop("notes"))
        .iter()
        .map(|note| {
            let id = note.prop("questionId");
            let asked = items(&pending).iter().find(|q| q.prop("questionId") == id);
            asked.map_or_else(|| note.clone(), |q| note.spread(vec![("card", card(q))]))
        })
        .collect();
    let mut all: Vec<Js> = items(&existing)
        .iter()
        .filter(|old| !notes.iter().any(|new| new.prop("questionId") == old.prop("questionId")))
        .chain(&notes)
        .cloned()
        .collect();
    all.drain(..all.len().saturating_sub(MAX_NOTES));
    Js::Arr(all)
}

/// `value` (or the JSON it holds as text) when it is an object.
fn object(value: &Js) -> Option<Js> {
    let parsed = match value {
        Js::Str(text) => Js::parse(text)?,
        other => other.clone(),
    };
    matches!(parsed, Js::Obj(_)).then_some(parsed)
}

/// A posted call's result text with its answers, or undefined when none are
/// noted. `args`: the call's `result` and the chat's `notes`.
fn answered_result(args: &Js) -> Js {
    let Some(mut result) = object(&args.prop("result")) else { return Js::Undef };
    if !is(&result.prop("status"), "posted") {
        return Js::Undef;
    }
    let (ids, notes) = (result.prop("questionIds"), args.prop("notes"));
    let answers: Vec<Js> = items(&ids)
        .iter()
        .filter(|id| matches!(id, Js::Str(_)))
        .filter_map(|id| {
            let note = items(&notes).iter().rev().find(|note| note.prop("questionId") == *id)?;
            let mut answer = Js::obj(vec![("questionId", id.clone())]);
            if note.prop("answer") != Js::Null {
                answer.set("answer", note.prop("answer"));
            }
            if note.prop("skipped").truthy() {
                answer.set("skipped", yes());
            }
            if note.prop("deferred").truthy() {
                answer.set("deferred", yes());
                answer.set("reason", Js::str("needs-context"));
            }
            if note.prop("inChat").truthy() {
                answer.set("inChat", yes());
            }
            Some(answer)
        })
        .collect();
    if answers.is_empty() {
        return Js::Undef;
    }
    result.set("status", Js::str("answered"));
    result.set("answers", Js::Arr(answers));
    Js::opt_str(result.stringify().as_deref())
}

/// The answered questions of a call whose result carries answers, in the
/// order asked, as a card shows them. `args`: the `questions` asked and the
/// call's `result`.
fn answered_questions(args: &Js) -> Js {
    let Some(result) = object(&args.prop("result")) else { return Js::Arr(vec![]) };
    if !is(&result.prop("status"), "answered") {
        return Js::Arr(vec![]);
    }
    let (asked, ids, answers) =
        (args.prop("questions"), result.prop("questionIds"), result.prop("answers"));
    let answers: Vec<Js> = items(&answers).iter().filter_map(object).collect();
    let shown = items(&ids).iter().enumerate().filter_map(|(index, id)| {
        let question = object(items(&asked).get(index)?)?;
        let Js::Str(_) = question.prop("question") else { return None };
        let Js::Str(_) = id else { return None };
        let answer = answers.iter().rev().find(|a| a.prop("questionId") == *id)?;
        answered_question(id, &question, answer)
    });
    Js::Arr(shown.collect())
}

/// The answered questions of `args.notes`, each with its `batchId`, oldest
/// first. Notes from before cards were kept on them are left out.
fn answered_cards(args: &Js) -> Js {
    let shown = items(&args.prop("notes"))
        .iter()
        .filter_map(|note| {
            let card = object(&note.prop("card"))?;
            let mut question = answered_question(&note.prop("questionId"), &card, note)?;
            question.set("batchId", note.prop("batchId"));
            Some(question)
        })
        .collect();
    Js::Arr(shown)
}

fn answered_question(id: &Js, question: &Js, answer: &Js) -> Option<Js> {
    let kind = match question.prop("type") {
        Js::Str(kind) => kind,
        _ => "text".to_owned(),
    };
    let yes_no = kind == "yes-no" || kind == "confirm";
    let choices: Vec<(String, String, String)> = items(&question.prop("options"))
        .iter()
        .filter_map(object)
        .filter_map(|option| {
            let Js::Str(value) = option.prop("value") else { return None };
            if value.is_empty() {
                return None;
            }
            let label = match option.prop("label") {
                Js::Str(label) if !label.is_empty() => label,
                _ => value.clone(),
            };
            let description = match option.prop("description") {
                Js::Str(description) => description,
                _ => String::new(),
            };
            Some((value, label, description))
        })
        .collect();
    let label = |value: &Js| match value {
        Js::Bool(true) => "Yes".to_owned(),
        Js::Bool(false) => "No".to_owned(),
        value => {
            let text = value.js_string();
            if yes_no {
                return match text.to_ascii_lowercase().as_str() {
                    "true" | "yes" => "Yes".to_owned(),
                    "false" | "no" => "No".to_owned(),
                    _ => text,
                };
            }
            choices.iter().find(|(v, ..)| *v == text).map_or(text, |(_, label, _)| label.clone())
        }
    };
    let left = answer.prop("skipped").truthy() || answer.prop("deferred").truthy();
    let shown = if answer.prop("skipped").truthy() {
        "Skipped".to_owned()
    } else if answer.prop("deferred").truthy() {
        "Needs more context".to_owned()
    } else if kind == "sensitive-input" {
        // The answer is a receipt, never the secret.
        let receipt = object(&answer.prop("answer"))?;
        if receipt.prop("ok").truthy() { "Stored" } else { "Not stored" }.to_owned()
    } else {
        match answer.prop("answer") {
            Js::Arr(values) => values.iter().map(label).collect::<Vec<_>>().join(", "),
            Js::Undef => String::new(),
            value => label(&value),
        }
    };
    if shown.is_empty() {
        return None;
    }
    let (options, descriptions): (Vec<&str>, Vec<&str>) = if yes_no {
        (vec!["Yes", "No"], Vec::new())
    } else {
        choices.iter().map(|(_, label, description)| (label.as_str(), description.as_str())).unzip()
    };
    let given = match answer.prop("answer") {
        _ if left => Vec::new(),
        Js::Arr(values) => values,
        value => vec![value],
    };
    // An answer read from the chat names the option by its label.
    let (mut chosen, mut typed) = (Vec::new(), Vec::new());
    for text in given.iter().map(label) {
        match options.iter().position(|option| *option == text) {
            Some(at) => chosen.push(Js::Num(at as f64)),
            None if kind != "sensitive-input" => typed.push(text),
            None => {}
        }
    }
    let texts = |list: Vec<&str>| Js::Arr(list.into_iter().map(Js::str).collect());
    Some(Js::obj(vec![
        ("questionId", id.clone()),
        ("question", question.prop("question")),
        ("type", Js::str(kind.as_str())),
        ("options", texts(options)),
        ("optionDescriptions", texts(descriptions)),
        ("multiple", Js::Bool(kind == "multi-select")),
        ("answer", Js::Str(shown)),
        ("chosen", Js::Arr(chosen)),
        ("typed", Js::Str(typed.join(", "))),
        ("skipped", Js::Bool(left)),
    ]))
}
