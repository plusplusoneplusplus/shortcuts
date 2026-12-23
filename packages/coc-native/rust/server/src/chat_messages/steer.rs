//! Splits assistant turns at steers (was coc's `rpc/steer-sections.ts`).
//!
//! A message steered into a running turn is stored as its own user turn, but
//! the reply keeps writing into the same assistant turn, whose timeline
//! carries a `steering` marker where the message arrived. The turn is cut at
//! each marker whose user turn is on the page: the output before it, the
//! steered user turn, then the output after it. A marker that landed mid-text
//! moves to the end of that text (`defer_steering_cuts`).

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use coc_native_core::forge_ai::steering_cuts::{defer_steering_cuts, CutItem, CutOut};
use coc_native_core::ralph::json::Js;

use super::values::{int32, is_true, items, number, string, text, text_of, unreadable, Read};

/// What one message shows of a turn.
pub struct Section<'a> {
    pub turn: Cow<'a, Js>,
    /// `t<turnIndex>`, or `t<turnIndex>.<n>` for the n-th section after a steer.
    pub id: String,
    /// False for every section of a split turn but its last, which carries
    /// usage and questions.
    pub last: bool,
    /// A later section of a split turn.
    pub continued: bool,
}

pub fn turn_index(turn: &Js) -> Read<i32> {
    int32("turnIndex", number(turn, "turnIndex").ok_or_else(|| unreadable("turnIndex"))?)
}

pub fn is_user(turn: &Js) -> bool {
    string(turn, "role") == Some("user")
}

fn steering_id(item: &Js) -> Option<&str> {
    string(item, "steeringId")
        .filter(|id| !id.is_empty() && string(item, "type") == Some("steering"))
}

fn optimistic_id(turn: &Js) -> Option<&str> {
    string(turn, "optimisticId").filter(|id| !id.is_empty() && is_user(turn))
}

/// The steering ids of `steered` that a reply on the page marks.
fn claimed<'a>(turns: &[&'a Js], steered: &HashMap<&str, &Js>) -> Read<HashSet<&'a str>> {
    let mut claimed = HashSet::new();
    for turn in turns.iter().filter(|turn| string(turn, "role") == Some("assistant")) {
        let ids = items(turn, "timeline")?.iter().filter_map(steering_id);
        claimed.extend(ids.filter(|id| steered.contains_key(id)));
    }
    Ok(claimed)
}

fn steered_users<'a>(turns: &[&'a Js]) -> HashMap<&'a str, &'a Js> {
    turns.iter().filter_map(|turn| Some((optimistic_id(turn)?, *turn))).collect()
}

/// Whether the page holds a steered user turn whose reply is on an older one.
pub fn has_strayed_steer(turns: &[Js]) -> Read<bool> {
    let turns: Vec<&Js> = turns.iter().collect();
    let mut steered = steered_users(&turns);
    steered.retain(|_, turn| is_true(turn, "steered"));
    Ok(claimed(&turns, &steered)?.len() < steered.len())
}

/// Tools that run a subagent: what it does belongs to the section it started in.
fn runs_subagent(name: &str) -> bool {
    name == "task" || name == "read_agent"
}

/// `turns` as messages show them, steered user turns where they arrived.
pub fn sections<'a>(turns: &[&'a Js]) -> Read<Vec<Section<'a>>> {
    let steered = steered_users(turns);
    let claimed = claimed(turns, &steered)?;
    let mut out = Vec::with_capacity(turns.len());
    for &turn in turns {
        if is_user(turn) {
            if !optimistic_id(turn).is_some_and(|id| claimed.contains(id)) {
                out.push(whole(turn)?);
            }
            continue;
        }
        let marks = |item: &Js| steering_id(item).is_some_and(|id| claimed.contains(id));
        match items(turn, "timeline")?.iter().any(marks) {
            true => split(turn, &steered, &claimed, &mut out)?,
            false => out.push(whole(turn)?),
        }
    }
    Ok(out)
}

fn whole(turn: &Js) -> Read<Section<'_>> {
    let id = format!("t{}", turn_index(turn)?);
    Ok(Section { turn: Cow::Borrowed(turn), id, last: true, continued: false })
}

/// The timeline with its markers moved to where the reply is cut.
fn cut_items(turn: &Js) -> Read<Vec<Js>> {
    let mut timeline = items(turn, "timeline")?.to_vec();
    let is_content = |item: &Js| string(item, "type") == Some("content");
    let content = text(turn, "content");
    if !content.is_empty()
        && !timeline.iter().any(|item| is_content(item) && !text(item, "content").is_empty())
    {
        timeline.push(Js::obj(vec![
            ("type", Js::str("content")),
            ("content", Js::str(content)),
            ("timestamp", turn.prop("timestamp")),
        ]));
    }
    let kinds: Vec<CutItem<'_>> = timeline
        .iter()
        .map(|item| match string(item, "type") {
            Some("steering") => CutItem::Steering,
            Some("content") => CutItem::Content(text(item, "content")),
            _ => CutItem::Other,
        })
        .collect();
    let cuts = defer_steering_cuts(&kinds);
    Ok(cuts
        .into_iter()
        .map(|cut| match cut {
            CutOut::Item(index) => timeline[index].clone(),
            CutOut::Slice { index, start, end } => {
                let mut item = timeline[index].clone();
                let units: Vec<u16> = text(&item, "content").encode_utf16().collect();
                item.set("content", Js::Str(String::from_utf16_lossy(&units[start..end])));
                item
            }
        })
        .collect())
}

fn split<'a>(
    turn: &'a Js,
    steered: &HashMap<&'a str, &'a Js>,
    claimed: &HashSet<&str>,
    out: &mut Vec<Section<'a>>,
) -> Read<()> {
    let mut parts: Vec<Vec<Js>> = vec![Vec::new()];
    let mut users: Vec<&'a Js> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    // A tool call stays in the section it started in, finished rows included.
    let mut tool_parts: HashMap<String, usize> = HashMap::new();
    let mut tasks: Vec<(String, usize)> = Vec::new();
    for item in cut_items(turn)? {
        if string(&item, "type") == Some("steering") {
            if let Some(id) = steering_id(&item).filter(|id| claimed.contains(id)) {
                if seen.insert(id.to_owned()) {
                    users.push(steered.get(id).copied().ok_or_else(|| unreadable("steeringId"))?);
                    parts.push(Vec::new());
                }
            }
            continue;
        }
        let mut part = parts.len() - 1;
        if let Some(tool) = item.get("toolCall") {
            let (id, name) = (text_of(tool, "id")?, text_of(tool, "name")?);
            part = tool_parts
                .get(id)
                .or_else(|| {
                    tool_parts
                        .get(text(tool, "parentToolCallId"))
                        .filter(|_| !text(tool, "parentToolCallId").is_empty())
                })
                .copied()
                .or(tasks.last().map(|(_, part)| *part))
                .unwrap_or(part);
            tool_parts.insert(id.to_owned(), part);
            if runs_subagent(name) {
                if string(&item, "type") == Some("tool-start") {
                    tasks.push((id.to_owned(), part));
                } else if let Some(at) = tasks.iter().position(|(task, _)| task == id) {
                    tasks.remove(at);
                }
            }
        } else if string(&item, "type") == Some("content") {
            part = tasks.last().map_or(part, |(_, part)| *part);
        }
        parts[part].push(item);
    }

    // The last part with output carries the turn's end state; a streaming
    // turn's last part is the one being written.
    let streaming = is_true(turn, "streaming");
    let mut last_part = parts.len() - 1;
    while !streaming && last_part > 0 && parts[last_part].is_empty() {
        last_part -= 1;
    }
    let index = turn_index(turn)?;
    for (at, part) in parts.into_iter().enumerate() {
        if at > 0 {
            out.push(whole(users[at - 1])?);
        }
        let last = at == last_part;
        if part.is_empty() && !(last && streaming) {
            continue;
        }
        let id = if at == 0 { format!("t{index}") } else { format!("t{index}.{at}") };
        let calls = items(turn, "toolCalls")?
            .iter()
            .filter(|call| tool_parts.get(text(call, "id")).unwrap_or(&last_part) == &at);
        let calls = Js::Arr(calls.cloned().collect());
        let content = part.iter().filter(|item| string(item, "type") == Some("content"));
        let content: String = content.map(|item| text(item, "content")).collect();
        let Js::Obj(fields) = turn else { return Err(unreadable("turn")) };
        let mut turn = Js::Obj(
            fields
                .iter()
                .filter(|(key, _)| !matches!(key.as_str(), "content" | "timeline" | "toolCalls"))
                .cloned()
                .collect(),
        );
        turn.set("content", Js::Str(content));
        turn.set("timeline", Js::Arr(part));
        turn.set("toolCalls", calls);
        if !last {
            turn.remove("streaming");
            turn.remove("tokenUsage");
        }
        out.push(Section { turn: Cow::Owned(turn), id, last, continued: at > 0 });
    }
    Ok(())
}
