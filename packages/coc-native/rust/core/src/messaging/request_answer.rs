//! What became of one request a bridge took, read from its chat's turns: the
//! Rust side of coc's `server/messaging/relay-answer.ts`. A request ends at
//! the next user turn. Each bridge keeps its own rules for when to send.

use super::relay::{failure_text, Failure};
use crate::executors::chat_image::FAILURE_TEXT;
use crate::ralph::json::Js;

/// Fixed texts for a request without a usable answer.
pub const FAILED: &str = "This request could not be completed.";
pub const CANCELLED: &str = "This request was cancelled.";
pub const EMPTY: &str = "This request completed without a text answer.";

pub fn is_terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

fn has_role(turn: &Js, role: &str) -> bool {
    matches!(turn.get("role"), Some(Js::Str(own)) if own == role)
}

/// The user turn that carried the request.
pub fn request_turn(turns: &[Js], request_id: &str) -> Option<usize> {
    let carries =
        |turn: &Js| matches!(turn.get("relayRequestId"), Some(Js::Str(id)) if id == request_id);
    turns.iter().position(|turn| has_role(turn, "user") && carries(turn))
}

/// The settled assistant turns between the user turn at `user`, or the start,
/// and the next user turn; and whether there is a next one.
fn replies(turns: &[Js], user: Option<usize>) -> (impl DoubleEndedIterator<Item = &Js>, bool) {
    let following = turns.get(user.map_or(0, |index| index + 1)..).unwrap_or_default();
    let next = following.iter().position(|turn| has_role(turn, "user"));
    let own = &following[..next.unwrap_or(following.len())];
    let settled = own.iter().filter(|turn| {
        has_role(turn, "assistant")
            && !turn.prop("streaming").truthy()
            && !turn.prop("displayOnly").truthy()
    });
    (settled, next.is_some())
}

/// The request's last settled answer.
pub fn request_answer(turns: &[Js], user: Option<usize>) -> Option<&Js> {
    replies(turns, user).0.rfind(|turn| !turn.prop("interrupted").truthy())
}

/// Whether another user turn follows the request at `user`.
pub fn request_closed(turns: &[Js], user: usize) -> bool {
    replies(turns, Some(user)).1
}

/// The turn that shows that the request at `user` failed, if one does.
pub fn failed_turn(turns: &[Js], user: usize) -> Option<&Js> {
    // Text of a turn that did not fail is the answer, not a reason.
    replies(turns, Some(user)).0.next_back().filter(|turn| {
        turn.prop("interrupted").truthy()
            || matches!(turn.get("interruptionReason"), Some(Js::Str(_)))
            || matches!(turn.get("content"), Some(Js::Str(text)) if text.starts_with("Error: "))
    })
}

/// What may be said of why the request failed; never a raw error or a partial
/// answer. `process_error` counts only while no later user turn follows.
pub fn request_failure(turns: &[Js], user: Option<usize>, process_error: Option<&str>) -> String {
    let Some(user) = user else { return FAILED.into() };
    let failed = failed_turn(turns, user);
    let text = |key: &str| match failed?.get(key) {
        Some(Js::Str(text)) => Some(text.clone()),
        _ => None,
    };
    let (reason, content) = (text("interruptionReason"), text("content"));
    let failure = Failure {
        interruption_reason: reason.as_deref(),
        content: content.as_deref(),
        process_error,
        closed: request_closed(turns, user),
    };
    failure_text(&failure, &FAILURE_TEXT.map(|(_, text)| text.to_owned()))
}

/// The request whose answer is the assistant turn numbered `turn_index`.
pub fn answered_request(chat: &Js, turn_index: f64) -> Option<String> {
    let Js::Arr(turns) = chat.prop("conversationTurns") else { return None };
    let answers =
        |turn: &Js| has_role(turn, "assistant") && turn.prop("turnIndex") == Js::Num(turn_index);
    let answer = turns.iter().position(answers)?;
    let user = turns[..answer].iter().rposition(|turn| has_role(turn, "user"))?;
    match turns[user].prop("relayRequestId") {
        Js::Str(id) if !id.is_empty() => return Some(id),
        _ => {}
    }
    let first = !turns[..user].iter().any(|turn| has_role(turn, "user"));
    match chat.prop("metadata").prop("queueTaskId") {
        Js::Str(id) if first && !id.is_empty() => Some(id),
        _ => None,
    }
}
