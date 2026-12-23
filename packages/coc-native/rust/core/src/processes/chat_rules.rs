//! What a chat may do and what a change to it stores: compaction and rewind
//! guards, the usage left after a compaction, queued messages that can join a
//! running turn, answers to a chat's questions, a patch of its title and
//! metadata, the provider session that continues it, and which automation sent
//! a turn. Pure; the caller reads and writes the chat.

use crate::llm_tools::ask_user::parse_receipt;
use crate::ralph::json::Js;
use crate::schedules::js_trim;

/// Segment of a chat recorded before provider sessions were.
const LEGACY_SEGMENT: &str = "legacy";
const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];
/// Metadata keys the server owns; apps can't write them.
const SERVER_KEYS: [&str; 3] = ["workspaceId", "botControl", "autoCompact"];
const MAX_TITLE: usize = 80;

/// A refused request.
struct Refusal {
    status: u16,
    message: String,
    code: Option<&'static str>,
    fields: Vec<&'static str>,
}

fn refuse(status: u16, code: Option<&'static str>, message: impl Into<String>) -> Refusal {
    Refusal { status, message: message.into(), code, fields: Vec::new() }
}

fn bad_request(message: &str) -> Refusal {
    refuse(400, Some("BAD_REQUEST"), message)
}

fn missing(field: &'static str) -> Refusal {
    let message = format!("Missing required fields: {field}");
    Refusal { fields: vec![field], ..refuse(400, Some("MISSING_FIELDS"), message) }
}

impl From<Refusal> for Js {
    fn from(refusal: Refusal) -> Js {
        let mut error = vec![
            ("status", Js::Num(f64::from(refusal.status))),
            ("message", Js::Str(refusal.message)),
            ("code", refusal.code.map_or(Js::Null, Js::str)),
        ];
        if !refusal.fields.is_empty() {
            error.push(("fields", Js::Arr(refusal.fields.into_iter().map(Js::str).collect())));
        }
        Js::obj(vec![("error", Js::obj(error))])
    }
}

/// Runs one rule; `op` names it. A refusal answers `{ error }`. An `Err` is a
/// caller mistake.
pub fn run(op: &Js) -> Result<Js, String> {
    let or_refusal = |result: Result<Js, Refusal>| result.unwrap_or_else(Js::from);
    Ok(match text(&op.prop("op")) {
        "compactGuard" => or_refusal(compact_guard(op)),
        "compactionUsage" => compaction_usage(op),
        "rewindGuard" => or_refusal(rewind_guard(op)),
        "steerRefusal" => steer_refusal(op).map_or(Js::Null, Js::Str),
        "answers" => or_refusal(answers(&op.prop("answers"))),
        "chatPatch" => or_refusal(chat_patch(op)),
        "activeSession" => active_session(op),
        "advanceSession" => advance_session(op),
        "automationSource" => automation_source(&op.prop("context")).unwrap_or(Js::Null),
        "prAutoFix" => pr_auto_fix(&op.prop("value")).unwrap_or(Js::Null),
        other => return Err(format!("unknown chat rule {other}")),
    })
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

fn is_true(value: &Js) -> bool {
    matches!(value, Js::Bool(true))
}

fn is_text(value: &Js, expected: &str) -> bool {
    matches!(value, Js::Str(text) if text == expected)
}

/// Has settled, with no message waiting.
fn idle(op: &Js) -> bool {
    matches!(text(&op.prop("status")), "completed" | "failed" | "cancelled")
        && op.prop("pending").to_number() == 0.0
}

// ---------------------------------------------------------------------------
// Compaction and rewind
// ---------------------------------------------------------------------------

fn compact_guard(op: &Js) -> Result<Js, Refusal> {
    if !op.prop("sessionId").truthy() {
        return Err(bad_request("Process has no SDK session to compact"));
    }
    if !idle(op) {
        return Err(refuse(
            409,
            Some("CONVERSATION_NOT_IDLE"),
            "Conversation must be idle (not running, queued, or streaming) to compact.",
        ));
    }
    Ok(Js::Null)
}

/// The context usage to store after a compaction, or null to store nothing.
/// What the provider measured wins; the rest is the stored value less the
/// removed tokens, all of which came from the conversation.
fn compaction_usage(op: &Js) -> Js {
    let measure = |value: Js| match value {
        Js::Num(n) if n.is_finite() && n >= 0.0 => Some(n),
        _ => None,
    };
    let result = op.prop("result");
    if !result.prop("success").truthy() {
        return Js::Null;
    }
    let snapshot = result.prop("contextUsage");
    let removed = op.prop("tokensRemoved").to_number();
    let prior = |key: &str| measure(op.prop("prior").prop(key));
    let current = prior("currentTokens");
    if snapshot.spread_entries().is_empty() && (current.is_none() || removed <= 0.0) {
        return Js::Null;
    }
    let usage: Vec<_> = [
        "currentTokens",
        "conversationTokens",
        "tokenLimit",
        "systemTokens",
        "toolDefinitionsTokens",
    ]
    .into_iter()
    .filter_map(|key| {
        let derived = || match key {
            "currentTokens" | "conversationTokens" => {
                prior(key).map(|tokens| (tokens - removed).max(0.0))
            }
            _ => None,
        };
        Some((key, Js::Num(measure(snapshot.prop(key)).or_else(derived)?)))
    })
    .collect();
    if usage.is_empty() {
        Js::Null
    } else {
        Js::obj(usage)
    }
}

/// Whether the chat can go back to the user turn `target`; `bound` when its
/// provider session is recorded.
fn rewind_guard(op: &Js) -> Result<Js, Refusal> {
    const NOT_REWINDABLE: Option<&str> = Some("TURN_NOT_REWINDABLE");
    if !idle(op) {
        return Err(refuse(
            409,
            Some("CONVERSATION_NOT_IDLE"),
            "Conversation must be idle (not running, queued, or streaming) to rewind.",
        ));
    }
    let (target, binding) = (op.prop("target"), op.prop("binding"));
    if target.is_nullish() {
        return Err(refuse(404, Some("NOT_FOUND"), "Turn not found"));
    }
    if !is_text(&target.prop("role"), "user") {
        return Err(refuse(400, NOT_REWINDABLE, "Only user turns can be rewound to."));
    }
    let differs = |key: &str| {
        let value = target.prop(key);
        !value.is_nullish() && !value.strict_eq(&binding.prop(key))
    };
    let earlier = target.prop("turnIndex").to_number() < binding.prop("firstTurnIndex").to_number();
    if is_true(&op.prop("bound")) && (earlier || differs("segmentId") || differs("provider")) {
        return Err(refuse(
            409,
            Some("CROSS_PROVIDER_REWIND_UNAVAILABLE"),
            "This turn belongs to an earlier provider session. Cross-provider rewind is not available yet.",
        ));
    }
    if !target.prop("sdkEventId").truthy() {
        return Err(refuse(
            400,
            NOT_REWINDABLE,
            "This message has no rewind point (for example the first message of a chat, or one sent before rewind support), so it can't be edited in place.",
        ));
    }
    if !binding.prop("sessionId").truthy() {
        return Err(refuse(400, NOT_REWINDABLE, "Conversation has no SDK session to rewind."));
    }
    Ok(Js::Null)
}

// ---------------------------------------------------------------------------
// Queued messages and answers
// ---------------------------------------------------------------------------

/// Why a queued message cannot join the running turn; `None` when it can.
fn steer_refusal(op: &Js) -> Option<String> {
    let (message, running) = (op.prop("message"), op.prop("provider"));
    let any = |key: &str| message.prop(key).prop("length").truthy();
    let set = |key: &str| message.prop(key).truthy();
    let relay = message.prop("relayRequestId");
    let provider = message.prop("provider");
    let reason = if any("images") {
        "has images"
    } else if any("attachments") || any("fileAttachmentMeta") {
        "has attachments"
    } else if any("skillNames") {
        "has skills"
    } else if set("resumeSessionId") {
        "has a resume target"
    } else if set("queuePriority") || set("respectQueueBarriers") {
        "has queue scheduling"
    } else if relay != Js::Undef && relay.strict_eq(&message.prop("id")) {
        // Server-owned reviews use their receipt as the message id.
        "is a server-owned review"
    } else if message.prop("context").prop("browserDemo").truthy() {
        "has a review context"
    } else if running.truthy() && provider.truthy() && !provider.strict_eq(&running) {
        return Some(format!(
            "provider {} differs from the running turn's {}",
            provider.js_string(),
            running.js_string()
        ));
    } else if js_trim(text(&message.prop("content"))).is_empty() {
        "is empty"
    } else {
        return None;
    };
    Some(reason.into())
}

/// Checks every answer first, then rebuilds each from the fields it may carry.
fn answers(answers: &Js) -> Result<Js, Refusal> {
    let Js::Arr(answers) = answers else { return Err(missing("answers")) };
    answers.iter().try_for_each(check_answer)?;
    Ok(Js::obj(vec![("answers", Js::Arr(answers.iter().map(answer).collect()))]))
}

fn check_answer(answer: &Js) -> Result<(), Refusal> {
    let given = |key: &str| answer.prop(key) != Js::Undef;
    let reason = answer.prop("reason");
    let (needs_context, unavailable) =
        (is_text(&reason, "needs-context"), is_text(&reason, "unavailable"));
    let skipped = is_true(&answer.prop("skipped"));
    let deferred = is_true(&answer.prop("deferred"));
    if text(&answer.prop("questionId")).is_empty() {
        return Err(missing("answers[].questionId"));
    }
    if given("deferred") && !matches!(answer.prop("deferred"), Js::Bool(_)) {
        return Err(bad_request("answers[].deferred must be boolean"));
    }
    if given("reason") && !needs_context && !unavailable {
        return Err(bad_request(
            "answers[].reason must be \"needs-context\" or \"unavailable\" when provided",
        ));
    }
    if unavailable && !skipped {
        return Err(bad_request("Unavailable answers require skipped=true"));
    }
    if given("note") && !matches!(answer.prop("note"), Js::Str(_)) {
        return Err(bad_request("answers[].note must be a string"));
    }
    if skipped && deferred {
        return Err(bad_request("answers[] cannot be both skipped and deferred"));
    }
    if deferred && !needs_context {
        return Err(bad_request("Deferred answers require reason \"needs-context\""));
    }
    if needs_context && !deferred {
        return Err(bad_request("Need-more-context answers require deferred=true"));
    }
    if given("receipt") {
        if skipped || deferred || given("answer") {
            return Err(bad_request(
                "answers[].receipt cannot be combined with answer, skipped or deferred",
            ));
        }
        if parse_receipt(&answer.prop("receipt")).is_none() {
            return Err(bad_request(
                "answers[].receipt must be { ok: true, count } or { ok: false, reason }",
            ));
        }
    } else if !skipped && !deferred && !given("answer") {
        return Err(missing("answers[].answer"));
    }
    Ok(())
}

fn answer(answer: &Js) -> Js {
    let skipped = is_true(&answer.prop("skipped"));
    let mut out = vec![("questionId", answer.prop("questionId"))];
    if skipped {
        out.push(("skipped", Js::Bool(true)));
        if is_text(&answer.prop("reason"), "unavailable") {
            out.push(("reason", Js::str("unavailable")));
        }
    } else if is_true(&answer.prop("deferred")) {
        out.extend([
            ("skipped", Js::Bool(false)),
            ("deferred", Js::Bool(true)),
            ("reason", Js::str("needs-context")),
        ]);
        let note = answer.prop("note");
        let note = js_trim(text(&note));
        if !note.is_empty() {
            out.push(("note", Js::str(note)));
        }
    } else if let Some(receipt) = parse_receipt(&answer.prop("receipt")) {
        out.extend([("skipped", Js::Bool(false)), ("receipt", receipt)]);
    } else {
        out.extend([("answer", answer.prop("answer")), ("skipped", Js::Bool(false))]);
    }
    Js::obj(out)
}

// ---------------------------------------------------------------------------
// Title and metadata
// ---------------------------------------------------------------------------

/// The `customTitle` and whole `metadata` a patch stores. `null` in the patch
/// clears a title or removes a metadata key.
fn chat_patch(op: &Js) -> Result<Js, Refusal> {
    let patch = op.prop("patch");
    let mut updates = Vec::new();
    let changes = patch.prop("metadata");
    if changes != Js::Undef {
        updates.push(("metadata", patched_metadata(op, &changes)?));
    }
    let title = patch.prop("customTitle");
    if title != Js::Undef {
        if !matches!(title, Js::Str(_) | Js::Null) {
            return Err(refuse(400, None, "customTitle must be a string or null"));
        }
        let title = js_trim(text(&title));
        if title.encode_utf16().count() > MAX_TITLE {
            return Err(refuse(400, None, format!("customTitle exceeds {MAX_TITLE} characters")));
        }
        updates.push(("customTitle", Js::str(title)));
    }
    Ok(Js::obj(updates))
}

fn patched_metadata(op: &Js, changes: &Js) -> Result<Js, Refusal> {
    if !matches!(changes, Js::Obj(_)) {
        return Err(refuse(400, None, "metadata must be an object"));
    }
    if let Some(key) = SERVER_KEYS.into_iter().find(|key| changes.get(key).is_some()) {
        return Err(refuse(400, None, format!("metadata.{key} is managed by the server")));
    }
    match changes.prop("browserMode") {
        Js::Undef | Js::Null | Js::Bool(false) => {}
        Js::Bool(true) if is_true(&op.prop("browserEnabled")) => {}
        Js::Bool(true) => return Err(refuse(400, None, "Browser control is disabled")),
        _ => return Err(refuse(400, None, "browserMode must be a boolean")),
    }
    let mut next = Js::Obj(op.prop("metadata").spread_entries());
    for (key, value) in changes.js_entries() {
        if *value == Js::Null {
            next.remove(key);
        } else {
            next.set(key, value.clone());
        }
    }
    Ok(next)
}

// ---------------------------------------------------------------------------
// Provider session
// ---------------------------------------------------------------------------

fn known_provider(value: &Js) -> Option<&str> {
    Some(text(value)).filter(|name| PROVIDERS.contains(name))
}

/// The session that continues the chat: the recorded one, or one made from the
/// provider and session id older chats hold.
fn active_session(op: &Js) -> Js {
    let stored = op.prop("stored");
    if known_provider(&stored.prop("provider")).is_some() {
        return stored;
    }
    let mut session =
        vec![("provider", Js::str(known_provider(&op.prop("provider")).unwrap_or("copilot")))];
    let id = op.prop("sessionId");
    if id.truthy() {
        session.push(("sessionId", id));
    }
    session.extend([("segmentId", Js::str(LEGACY_SEGMENT)), ("firstTurnIndex", Js::Num(0.0))]);
    Js::obj(session)
}

/// The session to record once a provider reports its id. Another provider or a
/// fresh session starts a new segment.
fn advance_session(op: &Js) -> Js {
    let (current, session) = (op.prop("current"), op.prop("sessionId"));
    let recorded = current.prop("sessionId");
    let continues = matches!(current, Js::Obj(_))
        && current.prop("provider").strict_eq(&op.prop("provider"))
        && (recorded == Js::Undef || recorded.strict_eq(&session));
    let binding = if continues && !is_text(&current.prop("segmentId"), LEGACY_SEGMENT) {
        current.spread(vec![("sessionId", session)])
    } else {
        let first = if continues { current.prop("firstTurnIndex") } else { op.prop("turnIndex") };
        Js::obj(vec![
            ("provider", op.prop("provider")),
            ("sessionId", session),
            ("segmentId", op.prop("segmentId")),
            ("firstTurnIndex", first),
            ("boundAt", op.prop("now")),
        ])
    };
    Js::obj(vec![("binding", binding), ("startedNewSegment", Js::Bool(!continues))])
}

// ---------------------------------------------------------------------------
// Automation
// ---------------------------------------------------------------------------

/// A well-formed pull request auto-fix marker, without unknown fields.
fn pr_auto_fix(value: &Js) -> Option<Js> {
    let kind = value.prop("kind");
    let ci = is_text(&kind, "ci");
    let number = value.prop("prNumber");
    let number = js_trim(text(&number));
    if !(ci || is_text(&kind, "conflict")) || number.is_empty() {
        return None;
    }
    let mut marker = vec![("kind", kind), ("prNumber", Js::str(number))];
    let url = value.prop("prUrl");
    let lower = text(&url).to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        marker.push(("prUrl", url));
    }
    match value.prop("failingChecks") {
        Js::Num(n) if ci && n >= 0.0 && n.fract() == 0.0 => {
            marker.push(("failingChecks", Js::Num(n)));
        }
        _ => {}
    }
    Some(Js::obj(marker))
}

/// Which automation a queued message came from; `None` for a person's.
fn automation_source(context: &Js) -> Option<Js> {
    let source = context.prop("source");
    if !matches!(text(&source), "cron" | "wakeup" | "trigger") {
        return None;
    }
    let fix =
        if is_text(&source, "trigger") { pr_auto_fix(&context.prop("prAutoFix")) } else { None };
    let mut out = vec![("source", source)];
    for key in ["cronId", "wakeupId", "triggerId", "deliveryId"] {
        let id = context.prop(key);
        if matches!(id, Js::Str(_)) {
            out.push((key, id));
        }
    }
    out.extend(fix.map(|fix| ("prAutoFix", fix)));
    Some(Js::obj(out))
}
