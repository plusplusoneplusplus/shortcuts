//! `/goal`: keep a chat turn going until a stated condition holds. Node's
//! `server/goal/goal-loop.ts`, the parts that decide; the loop around the
//! provider's run is `turn_end`'s.
//!
//! A message that starts with `/goal <condition>` runs as one turn made of
//! rounds. After each round a checker (the chat's own provider and model,
//! asked one tool-less question) judges whether the condition holds. "Not
//! met" sends a continuation into the same session and the reply streams on
//! in the same assistant turn; "met" or "impossible" ends the turn. There is no
//! round cap: the checker decides, two failed checks in a row end it, and the
//! user's stop ends it as usual.

use async_trait::async_trait;
use coc_native_core::executors::{is_js_whitespace, js_trim};
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_chat::visible_prompt_text;
use serde_json::Value;

/// Longest condition accepted, in UTF-16 units.
pub const CONDITION_MAX: usize = 4000;
/// Transcript the checker reads, newest rounds first, in UTF-16 units.
pub const TRANSCRIPT_MAX: usize = 24_000;
const TOOL_OUTPUT_TAIL: usize = 400;
/// How long a check may take.
pub const CHECK_TIMEOUT_MS: u64 = 120_000;
/// Checks that fail outright, in a row, before the loop stops.
pub const MAX_CHECK_FAILURES: u32 = 2;

const DIRECTIVE: &str = "Goal mode: keep working until the condition below holds. After each of your replies a separate check reads this conversation and decides whether it holds, so show the evidence (command output, test results, file contents) in your replies rather than only claiming success. Condition:";

/// Asks whether the goal holds: one tool-less question to the chat's own
/// provider and model, in a fresh session, within [`CHECK_TIMEOUT_MS`]
/// (Node's `checkGoalWithChatModel`). The answer's text, or why there is none.
#[async_trait]
pub trait GoalChecker: Send + Sync {
    async fn check(&self, prompt: &str) -> Result<String, String>;
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The first `units` UTF-16 units of `text`.
fn utf16_head(text: &str, units: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(units).collect::<Vec<_>>())
}

/// The last `units` UTF-16 units of `text`.
fn utf16_tail(text: &str, units: usize) -> String {
    let all: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16_lossy(&all[all.len().saturating_sub(units)..])
}

/// `parseGoalCommand`: the condition when the user's message (without the
/// blocks the server adds) is `/goal <condition>`; `/goal` alone is no goal.
pub fn parse_command(message: &str) -> Option<String> {
    let units: Vec<u16> = message.encode_utf16().collect();
    let visible = String::from_utf16_lossy(&visible_prompt_text(&units));
    let head = visible.get(..5)?;
    if !head.eq_ignore_ascii_case("/goal") {
        return None;
    }
    let rest = &visible[5..];
    // `(?:\s+([\s\S]*))?$`: nothing, or whitespace first.
    if !rest.is_empty() && !rest.starts_with(is_js_whitespace) {
        return None;
    }
    let condition = js_trim(rest);
    if condition.is_empty() {
        return None;
    }
    Some(utf16_head(condition, CONDITION_MAX))
}

/// `rewriteGoalPrompt`: the first `/goal` token (at the start or after
/// whitespace, before whitespace) becomes the goal directive, so no provider
/// runs its own `/goal` command.
pub fn rewrite_prompt(prompt: &str) -> String {
    let lower = prompt.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find("/goal") {
        let at = from + found;
        let lead = at == 0 || prompt[..at].ends_with(is_js_whitespace);
        let follows = prompt[at + 5..].starts_with(is_js_whitespace);
        if lead && follows {
            return format!("{}{DIRECTIVE}{}", &prompt[..at], &prompt[at + 5..]);
        }
        from = at + 1;
    }
    prompt.to_owned()
}

/// `buildGoalContinuation`: what goes into the session after "not met".
pub fn continuation(condition: &str, reason: &str) -> String {
    format!(
        "The goal is not met yet: {reason}\n\nKeep working toward it, and show the evidence when it holds. Goal:\n{condition}"
    )
}

/// What the checker said.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Verdict {
    Met,
    NotMet,
    Impossible,
}

impl Verdict {
    /// As a `goal-check` event's `phase`.
    pub fn phase(&self) -> &'static str {
        match self {
            Self::Met => "met",
            Self::NotMet => "not_met",
            Self::Impossible => "impossible",
        }
    }
}

/// `parseGoalVerdict`: the checker's JSON answer, also inside code fences or
/// prose.
pub fn parse_verdict(text: &str) -> Option<(Verdict, String)> {
    let mut candidates = vec![text.to_owned()];
    // `/\{[\s\S]*\}/g` is greedy: the first `{` to the last `}`.
    if let (Some(open), Some(close)) = (text.find('{'), text.rfind('}')) {
        if open < close {
            candidates.push(text[open..=close].to_owned());
        }
    }
    for candidate in candidates {
        let Some(parsed) = Js::parse(&strip_fences(js_trim(&candidate))) else { continue };
        let verdict = match parsed.prop("verdict") {
            Js::Str(verdict) => verdict
                .to_lowercase()
                .chars()
                .map(|c| if c == '-' || is_regex_space(c) { '_' } else { c })
                .collect::<String>(),
            _ => continue,
        };
        let verdict = match verdict.as_str() {
            "met" => Verdict::Met,
            "not_met" => Verdict::NotMet,
            "impossible" => Verdict::Impossible,
            _ => continue,
        };
        let reason = match parsed.prop("reason") {
            Js::Str(reason) if !js_trim(&reason).is_empty() => js_trim(&reason).to_owned(),
            _ => "No reason given.".to_owned(),
        };
        return Some((verdict, reason));
    }
    None
}

fn is_regex_space(c: char) -> bool {
    is_js_whitespace(c)
}

/// `.replace(/^```(?:json)?\s*|\s*```$/g, '')`.
fn strip_fences(text: &str) -> String {
    let mut text = text;
    if let Some(rest) = text.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        text = rest.trim_start_matches(is_js_whitespace);
    }
    if let Some(rest) = text.strip_suffix("```") {
        text = rest.trim_end_matches(is_js_whitespace);
    }
    text.to_owned()
}

/// `oneLine`: a value on one line, cut to `max` UTF-16 units.
fn one_line(value: &Js, max: usize) -> String {
    let text = match value {
        Js::Str(text) => text.clone(),
        Js::Undef => String::new(),
        other => other.stringify().unwrap_or_default(),
    };
    let flat = text.split(is_js_whitespace).filter(|part| !part.is_empty()).collect::<Vec<_>>();
    let flat = flat.join(" ");
    if utf16_len(&flat) > max {
        format!("{}…", utf16_head(&flat, max))
    } else {
        flat
    }
}

/// `tail`: the end of a tool's output.
fn tail(value: &Js, max: usize) -> String {
    let text = match value {
        Js::Str(text) => js_trim(text).to_owned(),
        _ => String::new(),
    };
    if utf16_len(&text) > max {
        format!("…{}", utf16_tail(&text, max))
    } else {
        text
    }
}

/// `describeRound`: one round's reply and tool calls as the checker reads
/// them.
pub fn describe_round(round: u32, response: &str, tool_calls: &[Js]) -> String {
    let mut lines = vec![format!("### Round {round}")];
    if !tool_calls.is_empty() {
        lines.push("Tool calls:".to_owned());
        for call in tool_calls {
            let args = one_line(&call.prop("args"), 200);
            let error = call.prop("error");
            let outcome = if error.truthy() {
                format!("failed: {}", one_line(&error, 200))
            } else {
                tail(&call.prop("result"), TOOL_OUTPUT_TAIL)
            };
            let name = call.prop("name").js_string();
            let arrow = if outcome.is_empty() { String::new() } else { format!(" → {outcome}") };
            lines.push(format!("- {name}({args}){arrow}"));
        }
    }
    lines.push("Reply:".to_owned());
    let reply = js_trim(response);
    lines.push(if reply.is_empty() { "(no text)".to_owned() } else { reply.to_owned() });
    lines.join("\n")
}

/// `buildGoalTranscript`: rounds newest first, within the budget.
pub fn transcript(rounds: &[String], max: usize) -> String {
    let mut kept: Vec<String> = Vec::new();
    let mut used = 0;
    for block in rounds.iter().rev() {
        let length = utf16_len(block);
        if used + length > max {
            if kept.is_empty() {
                kept.push(utf16_tail(block, max));
            }
            break;
        }
        kept.push(block.clone());
        used += length;
    }
    kept.join("\n\n")
}

/// `buildGoalCheckPrompt`.
pub fn check_prompt(condition: &str, transcript: &str, previous: Option<&str>) -> String {
    let mut lines = vec![
        "You check whether an AI coding agent has met a goal. You cannot run commands or read files: judge only from the transcript below, which lists the most recent rounds first.",
        "",
        "Goal condition:",
        condition,
        "",
    ];
    if let Some(previous) = previous {
        lines.extend(["Your previous verdict was \"not met\" because:", previous, ""]);
    }
    lines.extend([
        "Transcript:",
        transcript,
        "",
        "Answer with only this JSON, no other text:",
        "{\"verdict\": \"met\" | \"not_met\" | \"impossible\", \"reason\": \"<one short sentence>\"}",
        "- \"met\": the transcript shows evidence that the whole condition holds now. A claim without evidence is not enough.",
        "- \"not_met\": it does not hold yet; the reason says what is still missing, as guidance for the next round.",
        "- \"impossible\": it can never hold in this environment (say why).",
    ]);
    lines.join("\n")
}

/// A `GoalCheckEvent`.
pub fn check_event(round: u32, phase: &str, reason: Option<&str>) -> Js {
    let mut fields = vec![
        ("id", Js::Str(format!("goal-{round}"))),
        ("round", Js::Num(f64::from(round))),
        ("phase", Js::str(phase)),
    ];
    if let Some(reason) = reason {
        fields.push(("reason", Js::str(reason)));
    }
    Js::obj(fields)
}

/// `addTokenUsage`: two rounds' usage summed; the context gauges are the
/// latest round's. `None` when neither has any.
pub fn add_usage(total: Option<&Value>, round: Option<&Value>) -> Option<Value> {
    let (Some(a), Some(b)) = (total, round) else { return round.or(total).cloned() };
    let (a, b) = (Js::from_value(a), Js::from_value(b));
    let num = |value: &Js, key: &str| match value.prop(key) {
        Js::Undef => None,
        other => Some(other.to_number()),
    };
    let plus = |key: &str| Js::Num(a.prop(key).to_number() + b.prop(key).to_number());
    let sum = |key: &str| match (num(&a, key), num(&b, key)) {
        (None, None) => Js::Undef,
        (x, y) => Js::Num(x.unwrap_or(0.0) + y.unwrap_or(0.0)),
    };
    let mut merged = b.clone();
    for key in ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"]
    {
        merged.set(key, plus(key));
    }
    let turns = num(&a, "turnCount").unwrap_or(0.0) + num(&b, "turnCount").unwrap_or(0.0);
    merged.set("turnCount", Js::Num(turns));
    for key in ["cost", "actualUsdCost", "estimatedUsdCost", "displayedUsdCost", "duration"] {
        merged.set(key, sum(key));
    }
    serde_json::from_str(&merged.stringify()?).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn a_goal_is_a_message_that_starts_with_the_command() {
        assert_eq!(parse_command("/goal tests pass").as_deref(), Some("tests pass"));
        assert_eq!(parse_command("/GOAL\n  all green  ").as_deref(), Some("all green"));
        assert_eq!(parse_command("/goal"), None);
        assert_eq!(parse_command("/goal   "), None);
        assert_eq!(parse_command("/goals x"), None);
        assert_eq!(parse_command("please /goal x"), None);
        let long = format!("/goal {}", "x".repeat(5000));
        assert_eq!(parse_command(&long).map(|c| c.len()), Some(CONDITION_MAX));
    }

    #[test]
    fn the_prompt_names_the_goal_not_the_command() {
        assert_eq!(rewrite_prompt("/goal tests pass"), format!("{DIRECTIVE} tests pass"));
        assert_eq!(rewrite_prompt("ctx\n/Goal x /goal y"), format!("ctx\n{DIRECTIVE} x /goal y"));
        assert_eq!(rewrite_prompt("/goal"), "/goal", "no condition after it");
        assert_eq!(rewrite_prompt("a/goal b"), "a/goal b");
    }

    #[test]
    fn verdicts_are_read_from_json_fences_or_prose() {
        assert_eq!(
            parse_verdict(r#"{"verdict":"met","reason":" done "}"#),
            Some((Verdict::Met, "done".into()))
        );
        assert_eq!(
            parse_verdict("```json\n{\"verdict\":\"Not-Met\"}\n```"),
            Some((Verdict::NotMet, "No reason given.".into()))
        );
        assert_eq!(
            parse_verdict("I think {\"verdict\": \"not met\", \"reason\": \"tests fail\"} ok"),
            Some((Verdict::NotMet, "tests fail".into()))
        );
        assert_eq!(parse_verdict(r#"{"verdict":"maybe"}"#), None);
        assert_eq!(parse_verdict("no json"), None);
    }

    #[test]
    fn rounds_are_described_and_cut_newest_first() {
        let calls = vec![
            Js::parse(r#"{"name":"shell","args":{"cmd":"npm  test"},"result":"  ok  "}"#).unwrap(),
            Js::parse(r#"{"name":"edit","args":{},"error":"denied"}"#).unwrap(),
            Js::parse(r#"{"name":"read"}"#).unwrap(),
        ];
        assert_eq!(
            describe_round(2, "  Done. ", &calls),
            "### Round 2\nTool calls:\n- shell({\"cmd\":\"npm test\"}) → ok\n- edit({}) → failed: denied\n- read()\nReply:\nDone."
        );
        assert_eq!(describe_round(1, " ", &[]), "### Round 1\nReply:\n(no text)");
        let rounds = vec!["aaaa".to_owned(), "bbb".to_owned(), "cc".to_owned()];
        assert_eq!(transcript(&rounds, 6), "cc\n\nbbb");
        assert_eq!(transcript(&rounds, 1), "c");
    }

    #[test]
    fn the_check_prompt_has_the_previous_reason_when_there_is_one() {
        let prompt = check_prompt("green", "### Round 1", Some("red"));
        assert!(prompt.contains("Goal condition:\ngreen\n\nYour previous verdict was \"not met\" because:\nred\n\nTranscript:\n### Round 1\n"));
        assert!(!check_prompt("green", "t", None).contains("previous"));
        assert_eq!(
            continuation("green", "red"),
            "The goal is not met yet: red\n\nKeep working toward it, and show the evidence when it holds. Goal:\ngreen"
        );
    }

    #[test]
    fn usage_adds_counts_and_keeps_the_latest_gauges() {
        let a = json!({ "inputTokens": 1, "outputTokens": 2, "cacheReadTokens": 0, "cacheWriteTokens": 0, "totalTokens": 3, "tokenLimit": 100, "cost": 1 });
        let b = json!({ "inputTokens": 4, "outputTokens": 5, "cacheReadTokens": 1, "cacheWriteTokens": 0, "totalTokens": 9, "turnCount": 1, "tokenLimit": 200 });
        let sum = add_usage(Some(&a), Some(&b)).unwrap();
        assert_eq!(sum["inputTokens"], 5);
        assert_eq!(sum["totalTokens"], 12);
        assert_eq!(sum["turnCount"], 1);
        assert_eq!(sum["tokenLimit"], 200);
        assert_eq!(sum["cost"], 1);
        assert!(sum.get("duration").is_none());
        assert_eq!(add_usage(None, Some(&b)), Some(b.clone()));
        assert_eq!(add_usage(Some(&a), None), Some(a));
    }
}
