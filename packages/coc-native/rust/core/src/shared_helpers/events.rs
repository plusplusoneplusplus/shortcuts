use super::{array, number, object, string, text, truthy, undefined, units};
use regress::Regex;
use serde_json::{json, Value};

pub(super) const KINDS: &[&str] = &["pull_request", "issues", "release", "workflow_run"];
const OPS: &[&str] = &["equals", "contains", "starts_with", "one_of", "not_one_of", "matches"];
pub(super) fn actions(kind: &str) -> &[&str] {
    match kind {
        "pull_request" => &[
            "opened",
            "closed",
            "merged",
            "reopened",
            "synchronize",
            "labeled",
            "unlabeled",
            "ready_for_review",
            "converted_to_draft",
            "edited",
        ],
        "issues" => &["opened", "closed", "reopened", "labeled", "unlabeled", "assigned", "edited"],
        "release" => &["published", "created", "edited", "deleted"],
        "workflow_run" => &["completed"],
        _ => &[],
    }
}
fn fields(kind: &str) -> &[&str] {
    match kind {
        "pull_request" => &["author", "title", "body", "base", "head", "labels", "draft", "merged"],
        "issues" => &["author", "title", "body", "labels"],
        "release" => &["author", "title", "body", "tag", "draft"],
        "workflow_run" => &["author", "workflow", "conclusion", "branch"],
        _ => &[],
    }
}
pub(super) fn data() -> Value {
    json!({
        "REPO_EVENT_ACTIONS":KINDS.iter().map(|kind| ((*kind).into(),json!(actions(kind)))).collect::<serde_json::Map<_,_>>(),
        "REPO_EVENT_FILTER_FIELDS":KINDS.iter().map(|kind| ((*kind).into(),json!(fields(kind)))).collect::<serde_json::Map<_,_>>(),
        "REPO_EVENT_FILTER_OPS":OPS,"MAX_REPO_EVENT_TRIGGERS":10,"MAX_REPO_EVENT_FILTERS":10
    })
}
fn label(kind: &str) -> &str {
    match kind {
        "pull_request" => "PR",
        "issues" => "Issue",
        "release" => "Release",
        "workflow_run" => "Workflow run",
        _ => "undefined",
    }
}
fn filter_error(kind: &str, filter: &Value, location: &str) -> Option<String> {
    if !object(filter) && !filter.is_array() {
        return Some(format!("{location} must be an object"));
    }
    let field = text(&filter["field"]);
    if !string(&filter["field"]) || !fields(kind).contains(&field.as_str()) {
        return Some(format!("{location}.field must be one of: {}", fields(kind).join(", ")));
    }
    let op = text(&filter["op"]);
    if !string(&filter["op"]) || !OPS.contains(&op.as_str()) {
        return Some(format!("{location}.op must be one of: {}", OPS.join(", ")));
    }
    let value = &filter["value"];
    if ["one_of", "not_one_of"].contains(&op.as_str()) {
        if !value.is_array()
            || array(value).is_empty()
            || array(value).len() > 50
            || array(value).iter().any(|value| !string(value) || units(value).len() > 200)
        {
            return Some(format!("{location}.value must be a list of 1 to 50 strings"));
        }
        return None;
    }
    if !string(value) || units(value).len() > 200 {
        return Some(format!("{location}.value must be a string of at most 200 characters"));
    }
    if ["draft", "merged"].contains(&field.as_str())
        && (op != "equals" || !["true", "false"].contains(&text(value).as_str()))
    {
        return Some(format!(
            "{location}: {field} only supports equals with \"true\" or \"false\""
        ));
    }
    if op == "matches" && Regex::with_flags(&format!("^(?:{})$", text(value)), "su").is_err() {
        return Some(format!("{location}.value is not a valid regular expression"));
    }
    None
}
fn parse(raw: &Value) -> Value {
    let invalid = |message: String| json!({"ok":false,"error":message});
    if raw.is_null() || undefined(raw) {
        return json!({"ok":true,"value":[]});
    }
    if !raw.is_array() {
        return invalid("events must be an array".into());
    }
    if array(raw).len() > 10 {
        return invalid("At most 10 event triggers are allowed".into());
    }
    let mut parsed = Vec::new();
    for (index, item) in array(raw).iter().enumerate() {
        let location = format!("events[{index}]");
        if !object(item) && !item.is_array() {
            return invalid(format!("{location} must be an object"));
        }
        let kind = text(&item["event"]);
        if !string(&item["event"]) || !KINDS.contains(&kind.as_str()) {
            return invalid(format!("{location}.event must be one of: {}", KINDS.join(", ")));
        }
        let mut trigger = json!({"event":kind});
        if let Some(selected) =
            item.get("actions").filter(|value| !value.is_null() && !undefined(value))
        {
            if !selected.is_array()
                || array(selected).iter().any(|action| {
                    !string(action) || !actions(&kind).contains(&text(action).as_str())
                })
            {
                return invalid(format!(
                    "{location}.actions must be a list of: {}",
                    actions(&kind).join(", ")
                ));
            }
            let mut distinct = Vec::new();
            for action in array(selected) {
                if !distinct.contains(action) {
                    distinct.push(action.clone());
                }
            }
            if !distinct.is_empty() {
                trigger["actions"] = json!(distinct);
            }
        }
        if let Some(filters) =
            item.get("filters").filter(|value| !value.is_null() && !undefined(value))
        {
            if !filters.is_array() || array(filters).len() > 10 {
                return invalid(format!("{location}.filters must be a list of at most 10 filters"));
            }
            let mut parsed_filters = Vec::new();
            for (index, filter) in array(filters).iter().enumerate() {
                if let Some(error) =
                    filter_error(&kind, filter, &format!("{location}.filters[{index}]"))
                {
                    return invalid(error);
                }
                parsed_filters.push(
                    json!({"field":filter["field"],"op":filter["op"],"value":filter["value"]}),
                );
            }
            if !parsed_filters.is_empty() {
                trigger["filters"] = json!(parsed_filters);
            }
        }
        parsed.push(trigger);
    }
    json!({"ok":true,"value":parsed})
}
fn field_values(event: &Value, field: &str) -> Vec<Value> {
    match field {
        "labels" => array(&event["labels"]).to_vec(),
        "draft" | "merged" => {
            if event.get(field).is_none_or(undefined) {
                Vec::new()
            } else {
                vec![json!(event[field].to_string())]
            }
        }
        _ => {
            if string(&event[field]) {
                vec![event[field].clone()]
            } else {
                Vec::new()
            }
        }
    }
}
fn matches(op: &str, actual: &Value, expected: &Value) -> Result<bool, String> {
    let actual = units(actual);
    let expected_units = if expected.is_array() {
        join_units(array(expected).iter().map(units), &[44])
    } else {
        units(expected)
    };
    Ok(match op {
        "equals" => string(expected) && actual == expected_units,
        "contains" => {
            expected_units.is_empty()
                || actual.windows(expected_units.len()).any(|part| part == expected_units)
        }
        "starts_with" => actual.starts_with(&expected_units),
        "one_of" => {
            if string(expected) {
                actual.is_empty() || expected_units.windows(actual.len()).any(|part| part == actual)
            } else {
                array(expected).iter().any(|value| actual == units(value))
            }
        }
        "not_one_of" => {
            if string(expected) {
                !actual.is_empty()
                    && !expected_units.windows(actual.len()).any(|part| part == actual)
            } else {
                !array(expected).iter().any(|value| actual == units(value))
            }
        }
        "matches" => {
            let regex = Regex::with_flags(
                &format!("^(?:{})$", String::from_utf16_lossy(&expected_units)),
                "su",
            )
            .map_err(|error| error.to_string())?;
            regex.find_from_utf16(&actual[..actual.len().min(4096)], 0).next().is_some()
        }
        _ => false,
    })
}
fn matches_filter(event: &Value, filter: &Value) -> Result<bool, String> {
    let op = text(&filter["op"]);
    let values = field_values(event, &text(&filter["field"]));
    for value in values {
        let matched = matches(&op, &value, &filter["value"])?;
        if op == "not_one_of" && !matched {
            return Ok(false);
        }
        if op != "not_one_of" && matched {
            return Ok(true);
        }
    }
    Ok(op == "not_one_of")
}
fn matches_trigger(trigger: &Value, event: &Value) -> Result<bool, String> {
    if trigger["event"] != event["event"] {
        return Ok(false);
    }
    if truthy(&trigger["actions"]) && !array(&trigger["actions"]).contains(&event["action"]) {
        return Ok(false);
    }
    for filter in array(&trigger["filters"]) {
        if !matches_filter(event, filter)? {
            return Ok(false);
        }
    }
    Ok(true)
}
fn number_text(value: &Value) -> String {
    let mut result = String::new();
    crate::transcripts::json::write_js_number(&mut result, number(value));
    result
}
fn literal(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}
fn join_units(values: impl Iterator<Item = Vec<u16>>, separator: &[u16]) -> Vec<u16> {
    let mut result = Vec::new();
    for (index, value) in values.enumerate() {
        if index != 0 {
            result.extend_from_slice(separator);
        }
        result.extend(value);
    }
    result
}
pub(super) fn call(operation: &str, args: &Value) -> Result<Value, String> {
    Ok(match operation {
        "parseRepoEventTriggers" => parse(&args[0]),
        "matchesRepoEventFilter" => json!(matches_filter(&args[0], &args[1])?),
        "matchesRepoEventTrigger" => json!(matches_trigger(&args[0], &args[1])?),
        "describeRepoEventTrigger" => {
            let trigger = &args[0];
            let actions = if array(&trigger["actions"]).is_empty() {
                literal("any change")
            } else {
                join_units(array(&trigger["actions"]).iter().map(units), &literal(", "))
            };
            let mut parts =
                vec![[literal(label(&text(&trigger["event"]))), literal(" "), actions].concat()];
            for filter in array(&trigger["filters"]) {
                let value = if filter["value"].is_array() {
                    join_units(array(&filter["value"]).iter().map(units), &[124])
                } else {
                    units(&filter["value"])
                };
                let op = if filter["op"] == "equals" {
                    Vec::new()
                } else {
                    literal(&format!("{} ", text(&filter["op"]).replace('_', " ")))
                };
                parts.push([units(&filter["field"]), literal(" "), op, value].concat());
            }
            json!(join_units(parts.into_iter(), &literal(" \u{b7} ")))
        }
        "repoEventItemKey" => json!(if ["pull_request", "issues"]
            .contains(&text(&args[0]["event"]).as_str())
        {
            Some(
                [units(&args[0]["repo"]), literal("#"), literal(&number_text(&args[0]["number"]))]
                    .concat(),
            )
        } else {
            None
        }),
        "summarizeRepoEvent" => {
            let event = &args[0];
            let kind = text(&event["event"]);
            let subject = match kind.as_str() {
                "workflow_run" => [
                    event
                        .get("workflow")
                        .filter(|value| !value.is_null() && !undefined(value))
                        .map(units)
                        .unwrap_or(literal("Workflow")),
                    literal(" run "),
                    event
                        .get("conclusion")
                        .filter(|value| !value.is_null() && !undefined(value))
                        .map(units)
                        .unwrap_or_else(|| units(&event["action"])),
                ]
                .concat(),
                "release" => [
                    literal("Release "),
                    event
                        .get("tag")
                        .filter(|value| !value.is_null() && !undefined(value))
                        .map(units)
                        .unwrap_or_else(|| literal(&number_text(&event["number"]))),
                    literal(" "),
                    units(&event["action"]),
                ]
                .concat(),
                _ => [
                    literal(&format!("{} #{} ", label(&kind), number_text(&event["number"]))),
                    units(&event["action"]),
                    if truthy(&event["label"]) {
                        [literal(" ("), units(&event["label"]), literal(")")].concat()
                    } else {
                        Vec::new()
                    },
                ]
                .concat(),
            };
            let by = if truthy(&event["author"]) {
                [literal(" by "), units(&event["author"])].concat()
            } else {
                Vec::new()
            };
            let title = if kind != "workflow_run" && truthy(&event["title"]) {
                [literal(": "), units(&event["title"])].concat()
            } else {
                Vec::new()
            };
            json!([subject, by, title].concat())
        }
        _ => return Err(format!("Unknown repo event helper: {operation}")),
    })
}
