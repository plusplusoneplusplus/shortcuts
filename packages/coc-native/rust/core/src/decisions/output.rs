//! What a model's text answers.
//!
//! Every answer's confidence is `1 - H(p) / ln(n)`, with `H` the entropy of its
//! distribution over `n` options (a yes/no answer uses `[value, 1 - value]`):
//! 1 for a certain answer, 0 for an even spread.

use super::{answer_keys, items, reported, text};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

pub fn confidence(odds: &[f64]) -> f64 {
    if odds.len() <= 1 {
        return 1.0;
    }
    let entropy = odds.iter().filter(|p| **p > 0.0).fold(0.0, |sum, p| sum - p * p.ln());
    (1.0 - entropy / (odds.len() as f64).ln()).clamp(0.0, 1.0)
}

/// `{ answers }`, `{ errors }`, or `{ notJson }` with the text that is not JSON.
pub fn parse(raw: &str, request: &Js) -> Js {
    let json = strip_code_fence(raw);
    let Some(parsed) = Js::parse(json) else {
        return Js::obj(vec![("notJson", Js::str(json))]);
    };
    let given = parsed.prop("answers");
    if !matches!((&parsed, &given), (Js::Obj(_), Js::Obj(_))) {
        return reported(vec!["output must be a JSON object with an 'answers' object".into()]);
    }
    let mut errors = Vec::new();
    for (key, _) in parsed.js_entries() {
        if key != "answers" {
            errors.push(format!("output has unexpected top-level field '{key}'"));
        }
    }
    let questions = request.prop("questions");
    let questions: Vec<(String, &Js)> =
        items(&questions).iter().map(|q| (q.prop("id").js_string(), q)).collect();
    for (id, _) in given.js_entries() {
        if !questions.iter().any(|(expected, _)| expected == id) {
            errors.push(format!("answers has unexpected question id '{id}'"));
        }
    }
    let mut answers = Vec::new();
    for (id, question) in questions {
        match given.get(&id) {
            None => errors.push(format!("answers is missing question id '{id}'")),
            Some(raw) => {
                answers.extend(answer(&id, question, raw, &mut errors).map(|answer| (id, answer)));
            }
        }
    }
    if errors.is_empty() {
        Js::obj(vec![("answers", Js::Obj(answers))])
    } else {
        reported(errors)
    }
}

fn answer(id: &str, question: &Js, raw: &Js, errors: &mut Vec<String>) -> Option<Js> {
    let path = format!("answers.{id}");
    if !matches!(raw, Js::Obj(_)) {
        errors.push(format!("{path} must be an object"));
        return None;
    }
    let kind = question.prop("type");
    if !raw.prop("type").strict_eq(&kind) {
        errors.push(format!("{path}.type must be '{}'", text(&kind)));
        return None;
    }
    if text(&kind) == "noul" {
        let Js::Num(value) = raw.prop("value") else {
            errors.push(format!("{path}.value must be a finite number between 0 and 1"));
            return None;
        };
        if !value.is_finite() {
            errors.push(format!("{path}.value must be a finite number between 0 and 1"));
            return None;
        }
        let value = value.clamp(0.0, 1.0);
        return Some(Js::obj(vec![
            ("type", kind),
            ("value", Js::Num(value)),
            ("confidence", Js::Num(confidence(&[value, 1.0 - value]))),
        ]));
    }
    let keys = answer_keys(question);
    let odds = distribution(&raw.prop("probabilities"), &keys, &path, errors)?;
    let entries = keys.iter().cloned().zip(odds.iter().map(|p| Js::Num(*p))).collect();
    let probabilities = ("probabilities", Js::Obj(entries));
    let confidence = ("confidence", Js::Num(confidence(&odds)));
    if text(&kind) == "choice" {
        // Ties go to the earliest option in request order.
        let best =
            (1..odds.len()).fold(0, |best, at| if odds[at] > odds[best] { at } else { best });
        let choice = ("choice", Js::str(&*keys[best]));
        return Some(Js::obj(vec![("type", kind), choice, probabilities, confidence]));
    }
    let score = odds.iter().enumerate().fold(0.0, |sum, (level, p)| sum + level as f64 * p);
    let legend = keys.into_iter().zip(items(&question.prop("criteria")).iter().cloned()).collect();
    Some(Js::obj(vec![
        ("type", kind),
        ("score", Js::Num(score)),
        ("legend", Js::Obj(legend)),
        probabilities,
        confidence,
    ]))
}

/// One share per key, scaled to add up to 1.
fn distribution(
    raw: &Js,
    keys: &[String],
    path: &str,
    errors: &mut Vec<String>,
) -> Option<Vec<f64>> {
    let path = format!("{path}.probabilities");
    if !matches!(raw, Js::Obj(_)) {
        errors.push(format!("{path} must be an object"));
        return None;
    }
    let before = errors.len();
    for (key, _) in raw.js_entries() {
        if !keys.contains(key) {
            errors.push(format!("{path} has unknown option '{key}'"));
        }
    }
    let mut odds = Vec::with_capacity(keys.len());
    for key in keys {
        match raw.get(key) {
            None => errors.push(format!("{path} is missing option '{key}'")),
            Some(Js::Num(value)) if value.is_finite() && *value < 0.0 => {
                errors.push(format!("{path}['{key}'] must not be negative"));
            }
            Some(Js::Num(value)) if value.is_finite() => odds.push(*value),
            Some(_) => errors.push(format!("{path}['{key}'] must be a finite number")),
        }
    }
    if errors.len() > before {
        return None;
    }
    let sum = odds.iter().fold(0.0, |sum, value| sum + value);
    if sum <= 0.0 {
        errors.push(format!("{path} must not sum to zero"));
        return None;
    }
    Some(odds.into_iter().map(|value| value / sum).collect())
}

/// The text inside one surrounding code fence (three backticks, optionally `json`).
fn strip_code_fence(raw: &str) -> &str {
    let trimmed = js_trim(raw);
    let inner = || {
        let rest = trimmed.strip_prefix("```")?;
        let rest = match rest.get(..4) {
            Some(tag) if tag.eq_ignore_ascii_case("json") => &rest[4..],
            _ => rest,
        };
        // Only blanks may follow the tag on its line.
        let blank = rest.len() - rest.trim_start_matches(crate::voice::js::is_js_space).len();
        let line = rest[..blank].find('\n')?;
        rest[line + 1..].strip_suffix("```")
    };
    inner().map_or(trimmed, js_trim)
}
