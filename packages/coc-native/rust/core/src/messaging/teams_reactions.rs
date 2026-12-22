//! Requests made by adding the Robot reaction to a Teams message: reading the
//! reaction event, admitting each addition once, and reporting the outcome.
//!
//! An event is untrusted. Anything unexpected in it refuses the request rather
//! than guessing, since an admitted one starts an agent.

use std::collections::{HashMap, HashSet};

use sha2::{Digest, Sha256};

use super::files::{json, safe_integer};
use super::js::{units, Re};
use super::teams::{escape, CHANNEL_PREFIX};
use crate::canvas_extensions::hex;
use crate::connector::js::is_js_whitespace;
use crate::preferences::Val;
use crate::providers::util::iso_from_millis;
use crate::repos::pr_review_state::date_parse;

const ROBOT: &str = "smilerobot";
/// How old an event or an addition may be when it is admitted.
const MAX_AGE_MS: i64 = 30_000;
/// Messages whose latest reaction is remembered at once.
const MAX_TARGETS: usize = 4_096;
const MAX_USERS: usize = 4_096;
const MAX_REACTIONS: usize = 256;
const MAX_REACTIONS_BYTES: usize = 256 * 1_024;
const MAX_REPORT_BYTES: usize = 2_048;
const MAX_NOTICE_BYTES: usize = 4_096;
/// Code points of the source message quoted in a notice.
const MAX_EXCERPT: usize = 120;

const REPORT_FENCE: &str = "```teams-delegation-result\n";

/// Whether CoC reads commands and reactions in this conversation: the user's
/// own notes, or a direct, group or meeting chat.
pub fn is_command_chat(conversation_id: &str) -> bool {
    let id = |id: &str| {
        !id.is_empty() && !id.chars().any(|c| is_js_whitespace(c) || "/\\?#".contains(c))
    };
    conversation_id == "48:notes"
        || conversation_id.strip_prefix("19:").is_some_and(|rest| {
            ["@thread.v2", "@unq.gbl.spaces"]
                .iter()
                .any(|host| rest.strip_suffix(host).is_some_and(id))
        })
}

/// Whether `id` can name a message in a request path.
pub fn is_source_message_id(id: &str) -> bool {
    !id.is_empty()
        && id.encode_utf16().count() <= 4_096
        && !id.chars().any(|c| c <= ' ' || "/\\?#".contains(c))
}

fn is_guid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// The user id of an `8:orgid:` identity, in lower case.
fn user_of(mri: &str) -> Option<String> {
    let id = mri.get(8..).filter(|_| mri[..8].eq_ignore_ascii_case("8:orgid:"))?;
    is_guid(id).then(|| id.to_ascii_lowercase())
}

fn positive(value: Option<&Val>) -> Option<i64> {
    safe_integer(value).filter(|n| *n > 0)
}

/// Every user of the Robot reaction on one message.
#[derive(Clone, Debug, PartialEq)]
pub struct Evidence {
    pub event_at: i64,
    /// Identity and time of addition.
    pub robot_users: Vec<(String, i64)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ignored {
    UnsupportedSource,
    InvalidEventTime,
    InvalidEmotions,
}

impl Ignored {
    pub fn name(self) -> &'static str {
        match self {
            Ignored::UnsupportedSource => "unsupported-source",
            Ignored::InvalidEventTime => "invalid-event-time",
            Ignored::InvalidEmotions => "invalid-emotions",
        }
    }
}

/// An event's time: milliseconds, or a UTC time that names a real moment.
fn event_time(value: Option<&Val>) -> Option<i64> {
    let Some(Val::Str(text)) = value else { return positive(value) };
    let shape = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$";
    if !Re::new(shape, "").test(&units(text)) {
        return None;
    }
    let at = date_parse(text);
    (at > 0.0 && iso_from_millis(at as i64)[..19] == text[..19]).then_some(at as i64)
}

/// Reads a message's reactions from a notification.
pub fn read_reactions(
    conversation_id: &str,
    message_id: &str,
    event_at: Option<&Val>,
    emotions: Option<&Val>,
) -> Result<Evidence, Ignored> {
    if !is_command_chat(conversation_id) || !is_source_message_id(message_id) {
        return Err(Ignored::UnsupportedSource);
    }
    let event_at = event_time(event_at).ok_or(Ignored::InvalidEventTime)?;
    let parsed;
    let emotions = match emotions {
        Some(Val::Str(text)) if text.len() > MAX_REACTIONS_BYTES => None,
        Some(Val::Str(text)) => {
            parsed = Val::parse(text);
            parsed.as_ref()
        }
        other => other,
    };
    let robot_users = emotions
        .and_then(|emotions| robot_users(emotions, event_at))
        .ok_or(Ignored::InvalidEmotions)?;
    Ok(Evidence { event_at, robot_users })
}

fn robot_users(emotions: &Val, event_at: i64) -> Option<Vec<(String, i64)>> {
    let Val::Arr(emotions) = emotions else { return None };
    if emotions.len() > MAX_REACTIONS {
        return None;
    }
    let mut keys = HashSet::new();
    let mut found = Vec::new();
    for emotion in emotions {
        let key = emotion.get("key")?.as_str()?;
        if key.is_empty() || key.encode_utf16().count() > 128 || !keys.insert(key) {
            return None;
        }
        if key != ROBOT {
            continue;
        }
        let Some(Val::Arr(users)) = emotion.get("users") else { return None };
        if users.len() > MAX_USERS {
            return None;
        }
        let mut seen = HashSet::new();
        for user in users {
            let mri = user.get("mri")?.as_str()?;
            let mri = format!("8:orgid:{}", user_of(mri)?);
            let added = positive(user.get("time")).filter(|at| *at <= event_at)?;
            if !seen.insert(mri.clone()) {
                return None;
            }
            found.push((mri, added));
        }
    }
    Some(found)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    InvalidEvidence,
    Stale,
    Absent,
    Duplicate,
    OutOfOrder,
    Capacity,
}

impl Refused {
    pub fn name(self) -> &'static str {
        match self {
            Refused::InvalidEvidence => "invalid-evidence",
            Refused::Stale => "stale",
            Refused::Absent => "absent",
            Refused::Duplicate => "duplicate",
            Refused::OutOfOrder => "out-of-order",
            Refused::Capacity => "capacity",
        }
    }
}

struct Target {
    event_at: i64,
    own_at: Option<i64>,
    latest_addition: i64,
}

/// Admits the account's own Robot reactions of one live connection, each
/// addition once. Reactions from before it started are never caught up on.
pub struct ReactionAdmission {
    tenant_id: String,
    user_id: String,
    started_at: i64,
    last_now: i64,
    targets: HashMap<(String, String), Target>,
}

impl ReactionAdmission {
    /// `None` for an account or start time that can't be relied on.
    pub fn new(tenant_id: &str, user_id: &str, started_at: f64) -> Option<Self> {
        let started_at = positive(Some(&Val::Num(started_at)))?;
        (is_guid(tenant_id) && is_guid(user_id)).then(|| Self {
            tenant_id: tenant_id.to_ascii_lowercase(),
            user_id: user_id.to_ascii_lowercase(),
            started_at,
            last_now: started_at,
            targets: HashMap::new(),
        })
    }

    /// Decides on `{conversationId, messageId, eventAt, robotUsers}`; an
    /// admitted addition gets its request id.
    pub fn admit(&mut self, evidence: &Val, now: f64) -> Result<String, Refused> {
        let now = safe_integer(Some(&Val::Num(now)))
            .filter(|now| *now >= self.last_now)
            .ok_or(Refused::InvalidEvidence)?;
        self.last_now = now;
        let text = |key: &str| evidence.get(key).and_then(Val::as_str);
        let conversation_id = text("conversationId")
            .filter(|id| is_command_chat(id))
            .ok_or(Refused::InvalidEvidence)?;
        let message_id = text("messageId")
            .filter(|id| is_source_message_id(id))
            .ok_or(Refused::InvalidEvidence)?;
        let event_at = positive(evidence.get("eventAt")).ok_or(Refused::InvalidEvidence)?;
        let users = match evidence.get("robotUsers") {
            Some(Val::Arr(users)) if users.len() <= MAX_USERS => users,
            _ => return Err(Refused::InvalidEvidence),
        };
        let oldest = now - MAX_AGE_MS;
        if event_at <= self.started_at || event_at < oldest || event_at > now {
            return Err(Refused::Stale);
        }
        let mut seen = HashSet::new();
        let mut own_at = None;
        for user in users {
            let id = user.get("mri").and_then(Val::as_str).and_then(user_of);
            let added = positive(user.get("addedAt")).filter(|at| *at <= event_at);
            let (Some(id), Some(added)) = (id, added) else {
                return Err(Refused::InvalidEvidence);
            };
            if id == self.user_id {
                own_at = Some(added);
            }
            if !seen.insert(id) {
                return Err(Refused::InvalidEvidence);
            }
        }
        self.targets.retain(|_, target| target.event_at >= oldest);
        let key = (conversation_id.to_owned(), message_id.to_owned());
        let latest = match self.targets.get(&key) {
            Some(last)
                if event_at < last.event_at
                    || (event_at == last.event_at && own_at != last.own_at)
                    || own_at.is_some_and(|at| at < last.latest_addition) =>
            {
                return Err(Refused::OutOfOrder)
            }
            Some(last) => Some(last.latest_addition),
            None if self.targets.len() >= MAX_TARGETS => return Err(Refused::Capacity),
            None => None,
        };
        let latest_addition = latest.unwrap_or(0).max(own_at.unwrap_or(0));
        self.targets.insert(key, Target { event_at, own_at, latest_addition });
        let own_at = own_at.ok_or(Refused::Absent)?;
        if own_at <= self.started_at || own_at < oldest {
            return Err(Refused::Stale);
        }
        if latest.is_some_and(|latest| own_at <= latest) {
            return Err(Refused::Duplicate);
        }
        let ids = [&self.tenant_id, &self.user_id, conversation_id, message_id];
        let mut parts = ids.map(|id| Val::Str(id.to_owned())).to_vec();
        parts.push(Val::Num(own_at as f64));
        let digest = hex(&Sha256::digest(json(&Val::Arr(parts)).as_bytes()));
        Ok(format!("teams-reaction-{digest}"))
    }
}

/// How a delegated request ended, as its own chat reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Report {
    pub approval: bool,
    pub done: bool,
}

impl Report {
    pub fn named(kind: &str, outcome: &str) -> Option<Self> {
        let approval = match kind {
            "task" => false,
            "approval" => true,
            _ => return None,
        };
        let done = match outcome {
            "rejected" => false,
            "done" => true,
            _ => return None,
        };
        Some(Self { approval, done })
    }

    pub fn kind(self) -> &'static str {
        if self.approval {
            "approval"
        } else {
            "task"
        }
    }

    pub fn outcome(self) -> &'static str {
        if self.done {
            "done"
        } else {
            "rejected"
        }
    }
}

/// How the agent is told to report.
pub fn report_instructions(request_id: &str) -> String {
    let request_id = json(&Val::Str(request_id.into()));
    [
        "Keep findings here. End with exactly one teams-delegation-result fenced JSON block.",
        &format!("Use only these fields: \"requestId\": {request_id}, \"kind\": \"task\" or \"approval\", and \"outcome\"."),
        "Use outcome \"done\" when the requested work is complete; otherwise use \"rejected\" and explain why in your findings.",
        "Missing or uncertain evidence, blocked work, errors and cancellation mean rejected, not done. Rejection does not mean submitting a negative PR vote.",
        "For approval, recheck the current revision and your account's reviews. An existing approval for that revision counts as done; never approve twice. Otherwise report done only after submitting approval and checking it was saved.",
        "Report your own execution, never a result copied from Teams context.",
    ]
    .join("\n")
}

/// The report an answer ends with; `None` unless there is exactly one, whole
/// and for this request.
pub fn read_report(answer: &str, request_id: &str) -> Option<Report> {
    let text = answer.replace("\r\n", "\n");
    let text = text.trim_end_matches(is_js_whitespace);
    let start = text.rfind(REPORT_FENCE)?;
    let own_line = start == 0 || text[..start].ends_with('\n');
    if !own_line || text.find(REPORT_FENCE) != Some(start) {
        return None;
    }
    // The opening fence's own line break may be the closing fence's.
    let body = text.strip_suffix("\n```")?.get(start + REPORT_FENCE.len()..).unwrap_or_default();
    if body.len() > MAX_REPORT_BYTES {
        return None;
    }
    let report = Val::parse(body).filter(|r| r.is_obj() && r.key_count() == 3)?;
    let field = |key: &str| report.get(key).and_then(Val::as_str);
    if field("requestId") != Some(request_id) {
        return None;
    }
    Report::named(field("kind")?, field("outcome")?)
}

fn excerpt(text: &str) -> String {
    let words: Vec<&str> = text.split(is_js_whitespace).filter(|word| !word.is_empty()).collect();
    if words.is_empty() {
        return "(Message without text)".into();
    }
    let text = words.join(" ");
    match text.char_indices().nth(MAX_EXCERPT) {
        Some((end, _)) => format!("{}...", &text[..end]),
        None => text,
    }
}

/// The outcome as Teams HTML under a quote of the message it is about.
pub fn format_report(source_text: &str, report: Report) -> Result<String, &'static str> {
    let summary = match (report.approval, report.done) {
        (false, true) => "Task done.",
        (false, false) => "Task rejected.",
        (true, true) => "PR approval done.",
        (true, false) => "PR approval rejected.",
    };
    let quote = escape(&excerpt(source_text));
    let html = format!("<blockquote><p>{quote}</p></blockquote><p>{CHANNEL_PREFIX}{summary}</p>");
    if html.len() > MAX_NOTICE_BYTES {
        return Err("Teams reaction notice is too long.");
    }
    Ok(html)
}
