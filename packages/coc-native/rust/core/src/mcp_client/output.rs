//! What a script gets of a tool's result.

use super::session::McpError;
use super::Tool;
use crate::transcripts::json::Json;

/// A tool that declares an output schema must answer structured content that
/// fits it, unless it failed.
pub fn check(tool: &Tool, result: &Json) -> Result<(), McpError> {
    let Some(schema) = &tool.output_schema else { return Ok(()) };
    let Some(content) = result.get("structuredContent") else {
        if is_error(result) {
            return Ok(());
        }
        return Err(McpError::rpc(
            -32600.0,
            &format!(
                "Tool {} has an output schema but did not return structured content",
                tool.name
            ),
        ));
    };
    let value = |json: &Json| {
        serde_json::from_str::<serde_json::Value>(&json.stringify()).unwrap_or_default()
    };
    let schema = value(schema);
    let validator = jsonschema::options()
        .with_draft(jsonschema::Draft::Draft7)
        .should_validate_formats(true)
        .build(&schema)
        .map_err(|error| {
            McpError::rpc(-32602.0, &format!("Failed to validate structured content: {error}"))
        })?;
    let content = value(content);
    let problems: Vec<String> = validator
        .iter_errors(&content)
        .map(|error| format!("data{} {error}", error.instance_path))
        .collect();
    if problems.is_empty() {
        return Ok(());
    }
    Err(McpError::rpc(
        -32602.0,
        &format!(
            "Structured content does not match the tool's output schema: {}",
            problems.join(", ")
        ),
    ))
}

fn is_error(result: &Json) -> bool {
    matches!(result.get("isError"), Some(Json::Bool(true)))
}

/// The answer for `run_tool_script`: the text, or the whole result with how
/// canvas extensions read it.
pub fn answer(server: &str, tool: &str, result: Json, complete: bool) -> Result<String, String> {
    let failed = is_error(&result);
    let text = text(&result);
    let failure = || if text.is_empty() { format!("{server}/{tool} failed") } else { text.clone() };
    if !complete {
        return if failed { Err(failure()) } else { Ok(text) };
    }
    let structured = result.get("structuredContent").unwrap_or(&result).clone();
    let error = failed.then(|| Json::Str(failure()));
    let Json::Obj(mut entries) = result else { return Ok(result.stringify()) };
    let mut set = |key: &str, value: Json| match entries.iter_mut().find(|(name, _)| name == key) {
        Some(entry) => entry.1 = value,
        None => entries.push((key.to_owned(), value)),
    };
    set("resultType", Json::Str(if failed { "failure" } else { "success" }.to_owned()));
    set("textResultForLlm", Json::Str(text));
    if let Some(error) = error {
        set("error", error);
    }
    set("structuredContent", structured);
    Ok(Json::Obj(entries).stringify())
}

fn text(result: &Json) -> String {
    if let Some(structured) = result.get("structuredContent") {
        return structured.stringify();
    }
    if let Some(content) = result.get("content").and_then(Json::as_array) {
        let part = |part: &Json| match part.get("type").and_then(Json::as_str) {
            Some("text") => part.get("text").and_then(Json::as_str).unwrap_or_default().to_owned(),
            kind => format!("[{}]", kind.unwrap_or("undefined")),
        };
        return content.iter().map(part).collect::<Vec<_>>().join("\n");
    }
    result.get("toolResult").map(Json::stringify).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn json(text: &str) -> Json {
        Json::parse(text).unwrap()
    }

    fn tool(schema: &str) -> Tool {
        Tool::read(&json(&format!(r#"{{"name":"t","outputSchema":{schema}}}"#))).unwrap()
    }

    #[test]
    fn joins_text_and_names_other_parts() {
        let result = json(
            r#"{"content":[{"type":"text","text":"a"},{"type":"image","data":"x"},{"type":"text"}]}"#,
        );
        assert_eq!(answer("s", "t", result, false).unwrap(), "a\n[image]\n");
        let result = json(r#"{"content":[],"structuredContent":{"b":1,"a":2.0}}"#);
        assert_eq!(answer("s", "t", result, false).unwrap(), r#"{"b":1,"a":2}"#);
        let result = json(r#"{"content":[],"isError":true}"#);
        assert_eq!(answer("s", "t", result, false).unwrap_err(), "s/t failed");
    }

    #[test]
    fn a_complete_result_keeps_everything() {
        let result = json(r#"{"content":[{"type":"text","text":"no"}],"isError":true}"#);
        assert_eq!(
            answer("s", "t", result, true).unwrap(),
            r#"{"content":[{"type":"text","text":"no"}],"isError":true,"resultType":"failure","textResultForLlm":"no","error":"no","structuredContent":{"content":[{"type":"text","text":"no"}],"isError":true}}"#
        );
    }

    #[test]
    fn structured_content_must_fit_the_schema() {
        let tool =
            tool(r#"{"type":"object","properties":{"n":{"type":"number"}},"required":["n"]}"#);
        assert!(check(&tool, &json(r#"{"structuredContent":{"n":1}}"#)).is_ok());
        assert!(check(&tool, &json(r#"{"isError":true}"#)).is_ok());
        let error = check(&tool, &json(r#"{"content":[]}"#)).unwrap_err();
        assert_eq!(
            error.text(),
            "MCP error -32600: Tool t has an output schema but did not return structured content"
        );
        let error = check(&tool, &json(r#"{"structuredContent":{"n":"x"}}"#)).unwrap_err();
        assert!(
            error.text().starts_with(
                "MCP error -32602: Structured content does not match the tool's output schema: data/n "
            ),
            "{}",
            error.text()
        );
    }
}
