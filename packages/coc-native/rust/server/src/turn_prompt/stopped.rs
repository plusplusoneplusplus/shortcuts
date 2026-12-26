//! What the agent was writing when the person stopped its last reply. A stop
//! kills Claude's CLI before the unfinished message reaches its session, Codex
//! drops it on `turn/interrupt`, and Copilot keeps it only while its CLI holds
//! the session in memory (its event log has the abort, not the text). A
//! history handed to a new session leaves stopped replies out. Yet the chat
//! shows that text, so the next message tells the agent what it was.
//!
//! The note is read from the stored chat alone: the reply just before the new
//! message. So it goes with one message only, and the same after a restart,
//! in a fork (which copies the turns) and wherever the turn runs.

use coc_native_core::executors::{as_str, get, truthy};
use serde_json::Value;

use crate::turn_end::STOPPED;

/// How many characters of the stopped text the note keeps: its end.
pub(super) const KEPT: usize = 4_000;

/// The note for the message that follows a reply the person stopped while its
/// last text was being written; `None` for any other.
pub(super) fn note(chat: &Value) -> Option<String> {
    unfinished(chat).map(|text| note_of(&text))
}

/// The text the stopped reply ended with, when it ended with text: a tool call
/// or anything else after the last text means the text was done.
fn unfinished(chat: &Value) -> Option<String> {
    let turns = get(Some(chat), "conversationTurns").and_then(Value::as_array)?;
    // The new message, and any before it that got no reply, come first.
    let reply = turns
        .iter()
        .rev()
        .filter(|turn| !truthy(turn.get("displayOnly")))
        .find(|turn| as_str(turn.get("role")) != Some("user"))?;
    let stopped = as_str(reply.get("role")) == Some("assistant")
        && !truthy(reply.get("deletedAt"))
        && truthy(reply.get("interrupted"))
        && as_str(reply.get("interruptionReason")) == Some(STOPPED);
    if !stopped {
        return None;
    }
    let timeline =
        reply.get("timeline").and_then(Value::as_array).filter(|items| !items.is_empty());
    let text = match timeline {
        Some(items) => {
            let last = items.last()?;
            if as_str(last.get("type")) != Some("content") {
                return None;
            }
            as_str(last.get("content"))?
        }
        None => as_str(reply.get("content"))?,
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_owned())
}

fn note_of(text: &str) -> String {
    let count = text.chars().count();
    let (intro, kept) = if count > KEPT {
        let kept: String = text.chars().skip(count - KEPT).collect();
        let cut = count - KEPT;
        let intro = format!(
            "This is its end as the chat shows it; the first {cut} characters were cut here:"
        );
        (intro, kept)
    } else {
        ("This is what the chat shows of it:".to_owned(), text.to_owned())
    };
    format!(
        "<stopped_reply>\nThe person stopped your previous reply while you were still writing \
         it, so your own record of this chat may lack its last part. {intro}\n\n{kept}\n\
         </stopped_reply>"
    )
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::{note, KEPT};

    fn chat(reply: Value) -> Value {
        json!({ "conversationTurns": [
            { "role": "user", "content": "Tell a long tale", "turnIndex": 0 },
            reply,
            { "role": "user", "content": "What was it about?", "turnIndex": 2 },
        ] })
    }

    fn stopped(content: &str, timeline: Value) -> Value {
        json!({
            "role": "assistant", "content": content, "turnIndex": 1, "timeline": timeline,
            "interrupted": true, "interruptionReason": "Stopped by user",
        })
    }

    fn text(content: &str) -> Value {
        json!({ "type": "content", "content": content })
    }

    fn tool() -> Value {
        json!({ "type": "tool-complete", "toolCall": { "id": "t", "name": "bash" } })
    }

    #[test]
    fn a_reply_stopped_while_writing_gives_its_last_text() {
        let reply = stopped(
            "Done. Once upon a time",
            json!([text("Done."), tool(), text("Once upon a time")]),
        );
        let note = note(&chat(reply)).expect("a note");
        assert!(
            note.starts_with("<stopped_reply>\nThe person stopped your previous reply"),
            "{note}"
        );
        assert!(note.ends_with("\n\nOnce upon a time\n</stopped_reply>"), "{note}");
        assert!(!note.contains("Done."), "{note}");
        assert!(!note.contains("were cut"), "{note}");
    }

    #[test]
    fn a_reply_without_a_timeline_gives_its_text() {
        let note = note(&chat(stopped("Once upon a time", json!([])))).expect("a note");
        assert!(note.contains("\n\nOnce upon a time\n"), "{note}");
    }

    #[test]
    fn nothing_when_the_stop_came_after_the_text_was_done() {
        let reply = stopped("Done.", json!([text("Done."), tool()]));
        assert_eq!(note(&chat(reply)), None);
        assert_eq!(note(&chat(stopped("", json!([])))), None);
        assert_eq!(note(&chat(stopped("  \n", json!([text("  \n")])))), None);
    }

    #[test]
    fn nothing_when_the_reply_was_not_stopped_by_the_person() {
        let mut ended = stopped("Once upon a time", json!([text("Once upon a time")]));
        ended["interruptionReason"] = json!("Process orphaned by server restart");
        assert_eq!(note(&chat(ended.clone())), None);
        ended.as_object_mut().unwrap().remove("interrupted");
        ended.as_object_mut().unwrap().remove("interruptionReason");
        assert_eq!(note(&chat(ended)), None);
        let mut deleted = stopped("Once upon a time", json!([text("Once upon a time")]));
        deleted["deletedAt"] = json!("2026-01-01T00:00:00.000Z");
        assert_eq!(note(&chat(deleted)), None);
    }

    #[test]
    fn only_the_message_right_after_the_stop_gets_it() {
        let mut later = chat(stopped("Once upon a time", json!([text("Once upon a time")])));
        let turns = later["conversationTurns"].as_array_mut().unwrap();
        turns.push(json!({ "role": "assistant", "content": "A fox.", "turnIndex": 3 }));
        turns.push(json!({ "role": "user", "content": "Shorter", "turnIndex": 4 }));
        assert_eq!(note(&later), None);
        // A line only shown in the chat does not count as a reply.
        let mut shown = chat(stopped("Once upon a time", json!([text("Once upon a time")])));
        let turns = shown["conversationTurns"].as_array_mut().unwrap();
        turns.insert(2, json!({ "role": "assistant", "content": "Note", "displayOnly": true }));
        assert!(note(&shown).is_some());
    }

    #[test]
    fn a_long_text_keeps_its_end_and_says_the_beginning_was_cut() {
        let long = format!("{}{}", "é".repeat(500), "x".repeat(KEPT - 1) + "!");
        let note = note(&chat(stopped(&long, json!([text(&long)])))).expect("a note");
        assert!(note.contains("the first 500 characters were cut"), "{note}");
        let kept = format!("\n\n{}!\n</stopped_reply>", "x".repeat(KEPT - 1));
        assert!(note.ends_with(&kept));
        assert!(!note.contains('é'));
    }
}
