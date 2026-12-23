//! The implement-plan PR-submit turn: the prompt that asks the agent to
//! submit the exact commit range, and the parser for the
//! `PR_SUBMIT_RESULT` JSON block it must end with.

use super::js_trim;
use crate::transcripts::json::Json;

pub const RESULT_MARKER: &str = "PR_SUBMIT_RESULT";

/// `BuildImplementPlanPrSubmitPromptInput`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PromptInput {
    pub baseline_sha: String,
    pub end_sha: String,
    pub commit_shas: Vec<String>,
    pub plan_reference: String,
}

/// `ImplementPlanPrSubmitResult`; `None` fields are absent keys.
#[derive(Clone, Debug, PartialEq)]
pub struct SubmitResult {
    /// `"submitted"` or `"failed"`.
    pub status: &'static str,
    pub pr_url: Option<String>,
    pub pr_number: Option<f64>,
    pub commit_shas: Option<Vec<String>>,
    pub error: Option<String>,
}

impl SubmitResult {
    fn failed(error: impl Into<String>) -> SubmitResult {
        SubmitResult {
            status: "failed",
            pr_url: None,
            pr_number: None,
            commit_shas: None,
            error: Some(error.into()),
        }
    }
}

/// `buildImplementPlanPrSubmitPrompt`.
pub fn build_prompt(input: &PromptInput) -> String {
    let mut lines: Vec<String> = vec![
        "Submit the commits produced by this implement-plan run as a pull request.".into(),
        String::new(),
        "## Plan".into(),
        input.plan_reference.clone(),
        String::new(),
        "## Exact commits".into(),
        format!("The closed implementation range is {}..{}.", input.baseline_sha, input.end_sha),
        "Submit exactly these commits, oldest first:".into(),
    ];
    lines.extend(input.commit_shas.iter().map(|sha| format!("- {sha}")));
    lines.extend(
        [
            "Do not derive the commit list from HEAD or include any other commit.",
            "",
            "## Required procedure",
            "1. Derive a PR title and body from the plan and the implemented changes.",
            "2. Call the `create_pull_request` tool once with `commits` set to exactly the SHAs listed above in their listed order, \
`autoMerge: true`, `mergeMethod: \"squash\"`, and `draft: false`. The tool fetches the base branch, \
cherry-picks the commits in a temporary linked worktree, pushes, opens the PR (GitHub or Azure DevOps), \
and links it to this chat. The active worktree is never touched.",
            "3. Do not run `git`, `gh`, or `az` commands to create the branch or PR yourself, and do not invoke the \
`submit-commits-as-pr` skill.",
            "4. If the tool reports an error (including a cherry-pick/rebase conflict), do not resolve the conflict or \
retry another way — report a failed result with the tool's error message.",
            "5. If the tool result includes an auto-merge warning, still report the PR as submitted and mention the warning.",
            "",
            "## Result contract",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    lines.push(format!(
        "End your response with exactly one {RESULT_MARKER} JSON block and no trailing text:"
    ));
    lines.extend(
        [
            "",
            RESULT_MARKER,
            "```json",
            "{",
            "  \"status\": \"submitted\" | \"failed\",",
            "  \"prUrl\": \"<required when submitted>\",",
            "  \"prNumber\": 123,",
            "  \"commitShas\": [\"<sha>\", \"...\"],",
            "  \"error\": \"<required when failed>\"",
            "}",
            "```",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    lines.join("\n")
}

/// Where the JSON text of a response's result block is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Extracted {
    /// The response has no `PR_SUBMIT_RESULT` marker.
    NoMarker,
    /// Nothing after the marker looks like a JSON block.
    NoJson,
    /// The JSON text to parse.
    Raw(String),
}

impl Extracted {
    /// The failed result for a response without JSON text.
    pub fn failure(&self) -> Option<SubmitResult> {
        match self {
            Extracted::NoMarker => Some(SubmitResult::failed(format!(
                "Response does not contain {RESULT_MARKER} marker"
            ))),
            Extracted::NoJson => Some(SubmitResult::failed(format!(
                "No JSON block found after {RESULT_MARKER} marker"
            ))),
            Extracted::Raw(_) => None,
        }
    }
}

/// The JSON text after the first marker: a ```` ```json ```` fence, else the
/// first balanced `{...}`.
pub fn extract(response: &str) -> Extracted {
    let normalized = response.replace("\r\n", "\n").replace('\r', "\n");
    let Some(marker) = normalized.find(RESULT_MARKER) else {
        return Extracted::NoMarker;
    };
    match extract_json(&normalized[marker + RESULT_MARKER.len()..]) {
        Some(raw) => Extracted::Raw(raw),
        None => Extracted::NoJson,
    }
}

fn is_js_space(c: char) -> bool {
    js_trim(c.encode_utf8(&mut [0; 4])).is_empty()
}

/// `/```json\s*\n([\s\S]*?)\n```/m.exec(text)` group 1, trimmed.
fn fenced_json(text: &str) -> Option<String> {
    let mut search = 0;
    while let Some(found) = text[search..].find("```json") {
        let start = search + found;
        let after = start + "```json".len();
        // `\s*\n` backtracks: try every newline reachable through white space.
        let mut pos = after;
        let mut candidates = Vec::new();
        for c in text[after..].chars() {
            if !is_js_space(c) {
                break;
            }
            if c == '\n' {
                candidates.push(pos + 1);
            }
            pos += c.len_utf8();
        }
        // Greedy `\s*` tries the last newline first.
        for body in candidates.into_iter().rev() {
            // Lazy body: the first closing fence after it.
            if let Some(end) = text[body..].find("\n```").map(|i| body + i) {
                return Some(js_trim(&text[body..end]).to_owned());
            }
        }
        search = start + 1;
    }
    None
}

fn extract_json(text: &str) -> Option<String> {
    if let Some(body) = fenced_json(text) {
        return Some(body);
    }
    let start = text.find('{')?;
    let mut depth: i64 = 0;
    for (index, byte) in text.bytes().enumerate().skip(start) {
        if byte == b'{' {
            depth += 1;
        }
        if byte == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(text[start..=index].to_owned());
            }
        }
    }
    None
}

fn non_empty(value: Option<&Json>) -> Option<String> {
    match value {
        Some(Json::Str(s)) if !js_trim(s).is_empty() => Some(js_trim(s).to_owned()),
        _ => None,
    }
}

/// The result for a parsed JSON block (`JSON.parse(raw)`).
pub fn validate(parsed: &Json) -> SubmitResult {
    if !parsed.is_object() {
        return SubmitResult::failed("JSON root must be an object");
    }
    let status = parsed.get("status").and_then(Json::as_str);
    let pr_url = non_empty(parsed.get("prUrl"));
    let error = non_empty(parsed.get("error"));
    if status == Some("submitted") && pr_url.is_none() {
        return SubmitResult::failed("Submitted result is missing prUrl");
    }
    let status = match status {
        Some("submitted") => "submitted",
        Some("failed") => "failed",
        _ => return SubmitResult::failed("\"status\" must be \"submitted\" or \"failed\""),
    };
    let commit_shas = parsed.get("commitShas").and_then(Json::as_array).map(|items| {
        items
            .iter()
            .filter_map(|item| match item {
                Json::Str(s) if !js_trim(s).is_empty() => Some(s.clone()),
                _ => None,
            })
            .collect::<Vec<_>>()
    });
    let pr_number = match parsed.get("prNumber") {
        Some(Json::Num(n)) if n.is_finite() && n.trunc() == *n => {
            Some(if *n == 0.0 { 0.0 } else { *n })
        }
        _ => None,
    };
    SubmitResult {
        status,
        pr_url,
        pr_number,
        commit_shas: commit_shas.filter(|shas| !shas.is_empty()),
        error: (status == "failed").then(|| error.unwrap_or_else(|| "PR submission failed".into())),
    }
}

/// Why a block's JSON text could not be read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Malformed {
    /// The text `JSON.parse` must word the error for.
    pub raw: String,
}

/// `parseImplementPlanPrSubmitResult`, with `JSON.parse` standing for this
/// crate's parser. `Err` is a malformed block: the caller words the
/// `Malformed JSON: <message>` failure.
pub fn parse_result(response: &str) -> Result<SubmitResult, Malformed> {
    match extract(response) {
        Extracted::Raw(raw) => match Json::parse(&raw) {
            Some(parsed) => Ok(validate(&parsed)),
            None => Err(Malformed { raw }),
        },
        other => Ok(other.failure().expect("no JSON text")),
    }
}

/// `getImplementPlanReference` over the task payload's `context` and
/// `prompt`.
pub fn plan_reference(context: Option<&Json>, prompt: Option<&Json>) -> String {
    if let Some(Json::Obj(_)) = context {
        if let Some(Json::Str(first)) = context
            .and_then(|c| c.get("files"))
            .and_then(Json::as_array)
            .and_then(|files| files.first())
        {
            return format!("Read the implementation plan at: {first}");
        }
    }
    let prompt = match prompt {
        Some(Json::Str(s)) => js_trim(s),
        _ => "",
    };
    if prompt.is_empty() {
        "Review the listed commits to understand the implemented plan.".into()
    } else {
        format!("Original plan instruction:\n{prompt}")
    }
}
