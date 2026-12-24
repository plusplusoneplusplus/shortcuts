//! PR URL parsing and positive creation evidence, without provider I/O.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regress::Regex;
use serde_json::{json, Value};
use url::Url;

use super::{normalize_remote_url, strict_decode_segment};
use crate::transcripts::js_trim;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const UNSUCCESSFUL: &[&str] =
    &["failed", "error", "cancelled", "canceled", "aborted", "timeout", "pending", "running"];
const URL_PATTERNS: &[&str] = &[
    r"https://github\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)/pull/(\d+)",
    r"https://dev\.azure\.com/([A-Za-z0-9_.-]+)/([A-Za-z0-9_. %-]+)/_git/([A-Za-z0-9_.-]+)/pullrequest/(\d+)",
    r"https://([A-Za-z0-9_.-]+)\.visualstudio\.com/([A-Za-z0-9_. %-]+)/_git/([A-Za-z0-9_.-]+)/pullrequest/(\d+)",
];
static URL_REGEXES: LazyLock<Vec<Regex>> =
    LazyLock::new(|| URL_PATTERNS.iter().map(|source| regex(source, "")).collect());
static CREATE_NAME: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?:^|[_.:/-])create_pull_request$", ""));
static WRAPPER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\s*(?:\S*/)?(?:ba|z|k|da)?sh\s+-[a-z]*c\b\s*", "i"));
static CREATE_COMMANDS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let boundary = r"(?:^|[;&|\n(){}]\s*|[\s;&|(){}\n](?:then|else|elif|do)\s+|\$\s*)";
    [r"gh\s+pr\s+create\b", r"az\s+repos\s+pr\s+create\b"]
        .iter()
        .map(|command| regex(&format!("{boundary}{command}"), ""))
        .collect()
});
static READ_ONLY: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"\bgh\s+pr\s+view\b",
        r"\bgh\s+pr\s+list\b",
        r"\bgh\s+pr\s+status\b",
        r"\baz\s+repos\s+pr\s+show\b",
        r"\baz\s+repos\s+pr\s+list\b",
    ]
    .iter()
    .map(|source| regex(source, ""))
    .collect()
});

fn regex(source: &str, flags: &str) -> Regex {
    Regex::with_flags(source, flags).expect("PR patterns are valid JavaScript regexes")
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct PrIdentity {
    #[cfg_attr(feature = "napi", napi(ts_type = "'github' | 'ado'"))]
    pub provider: String,
    pub host: String,
    pub repo_path: String,
    pub number: f64,
    pub url: String,
    pub workspace_id: Option<String>,
    pub origin_id: Option<String>,
}

#[derive(Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct AutoMergeNotice {
    pub warning: String,
    pub reason: Option<String>,
}

#[derive(Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DetectedPullRequest {
    pub number: f64,
    pub url: String,
    #[cfg_attr(feature = "napi", napi(ts_type = "'github' | 'azure-devops' | 'unknown'"))]
    pub provider: String,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub organization: Option<String>,
    pub project: Option<String>,
    pub tool_call_id: String,
    pub auto_merge_notice: Option<AutoMergeNotice>,
}

fn positive_number(text: &str) -> Option<f64> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let number: f64 = text.parse().ok()?;
    (number > 0.0 && number <= MAX_SAFE_INTEGER).then_some(number)
}

/// `encodeURIComponent`, not form encoding (spaces are `%20`, never `+`).
fn encode_uri_component(text: &str) -> String {
    let mut encoded = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

pub fn parse_url(input: &str) -> Option<PrIdentity> {
    let parsed = Url::parse(js_trim(input)).ok()?;
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?.to_lowercase();
    let parts: Vec<String> = parsed
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        .map(strict_decode_segment)
        .collect::<Option<_>>()?;
    if parts.iter().any(|part| part.chars().any(|ch| ch == '/' || ch == '\\' || ch <= '\u{1f}')) {
        return None;
    }
    let (provider, repo_path, number, canonical) = if host == "github.com"
        || host == "www.github.com"
    {
        let [owner, repo, kind, number, ..] = parts.as_slice() else { return None };
        let valid = |name: &str| {
            !name.is_empty()
                && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
        };
        if !valid(owner) || !valid(repo) || kind != "pull" {
            return None;
        }
        let number = positive_number(number)?;
        (
            "github",
            format!("{owner}/{repo}"),
            number,
            format!("https://github.com/{owner}/{repo}/pull/{number:.0}"),
        )
    } else {
        let (org, rest, base) = if host == "dev.azure.com" {
            let (org, rest) = parts.split_first()?;
            (org.as_str(), rest, format!("https://dev.azure.com/{}", encode_uri_component(org)))
        } else {
            let org = host.strip_suffix(".visualstudio.com")?;
            let rest =
                if parts.first().is_some_and(|part| part.eq_ignore_ascii_case("defaultcollection"))
                {
                    &parts[1..]
                } else {
                    &parts
                };
            (org, rest, format!("https://{host}"))
        };
        let [project, git, repo, kind, number, ..] = rest else { return None };
        if org.is_empty()
            || project.is_empty()
            || git != "_git"
            || repo.is_empty()
            || !kind.eq_ignore_ascii_case("pullrequest")
        {
            return None;
        }
        let number = positive_number(number)?;
        (
            "ado",
            format!("{org}/{project}/{repo}"),
            number,
            format!(
                "{base}/{}/_git/{}/pullrequest/{number:.0}",
                encode_uri_component(project),
                encode_uri_component(repo),
            ),
        )
    };
    Some(PrIdentity {
        provider: provider.into(),
        host: if provider == "github" { "github.com".into() } else { host },
        repo_path,
        number,
        url: canonical,
        workspace_id: None,
        origin_id: None,
    })
}

fn parse_detected(url: &str, tool_id: &str) -> Option<DetectedPullRequest> {
    for (index, re) in URL_REGEXES.iter().enumerate() {
        let Some(hit) = re.find(url) else { continue };
        if &url[hit.range()] != url {
            continue;
        }
        let group = |index| url[hit.group(index).unwrap()].to_string();
        let github = index == 0;
        return Some(DetectedPullRequest {
            number: group(if github { 3 } else { 4 }).parse().ok()?,
            url: url.into(),
            provider: if github { "github" } else { "azure-devops" }.into(),
            owner: github.then(|| group(1)),
            repo: Some(group(if github { 2 } else { 3 })),
            organization: (!github).then(|| group(1)),
            project: (!github).then(|| group(2)),
            tool_call_id: tool_id.into(),
            auto_merge_notice: None,
        });
    }
    None
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn decode_tool_call(call: &mut Value) -> Result<(), &'static str> {
    fn decode(wire: &Value) -> Result<Option<Value>, &'static str> {
        match wire["kind"].as_str() {
            Some("undefined") => Ok(None),
            Some("value") => Ok(Some(wire["value"].clone())),
            Some("array") => {
                let items = wire["items"].as_array().ok_or("Invalid tool-call array")?;
                let values = items
                    .iter()
                    .map(|item| decode(item).map(|value| value.unwrap_or(Value::Null)))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(Some(Value::Array(values)))
            }
            Some("object") => {
                let entries = wire["entries"].as_array().ok_or("Invalid tool-call object")?;
                let mut object = serde_json::Map::new();
                for entry in entries {
                    let key = entry[0].as_str().ok_or("Invalid tool-call property")?;
                    let value = decode(&entry[1])?;
                    // Provider validation ignores undefined, unlike identity fields
                    // whose own-property presence is itself evidence to validate.
                    if key == "provider" && value.is_none() {
                        continue;
                    }
                    object.insert(key.into(), value.unwrap_or(Value::Null));
                }
                Ok(Some(Value::Object(object)))
            }
            _ => Err("Invalid tool-call value"),
        }
    }
    for field in ["args", "result"] {
        call[field] = decode(&call[field])?.unwrap_or(Value::Null);
    }
    Ok(())
}

fn unsuccessful(value: &Value) -> bool {
    value.as_str().is_some_and(|status| UNSUCCESSFUL.contains(&status.to_lowercase().as_str()))
}

pub fn command(args: &Value) -> &str {
    args.as_str()
        .or_else(|| args.get("command").and_then(Value::as_str))
        .or_else(|| args.get("script").and_then(Value::as_str))
        .unwrap_or("")
}

fn strip_quotes(command: &str) -> String {
    let mut quote = None;
    let mut escaped = false;
    let mut stripped = String::new();
    for ch in command.chars() {
        if let Some(current) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' && current == '"' {
                escaped = true;
            } else if ch == current {
                quote = None;
            }
            stripped.push(' ');
        } else if ch == '\'' || ch == '"' {
            quote = Some(ch);
            stripped.push(' ');
        } else {
            stripped.push(ch);
        }
    }
    stripped
}

fn creating_command(command: &str) -> bool {
    let matches = |text: &str| {
        let stripped = strip_quotes(text);
        CREATE_COMMANDS.iter().any(|re| re.find(&stripped).is_some())
    };
    if matches(command) {
        return true;
    }
    let Some(hit) = WRAPPER.find(command) else { return false };
    let rest = &command[hit.end()..];
    let mut chars = rest.chars();
    let Some(quote @ ('\'' | '"')) = chars.next() else { return false };
    let mut payload = String::new();
    let mut escaped = false;
    for ch in chars {
        if escaped {
            payload.push(ch);
            escaped = false;
        } else if ch == '\\' && quote == '"' {
            escaped = true;
            payload.push(ch);
        } else if ch == quote {
            break;
        } else {
            payload.push(ch);
        }
    }
    matches(&payload)
}

fn last_url(result: &str) -> Option<&str> {
    let mut best = None;
    for re in URL_REGEXES.iter() {
        for hit in re.find_iter(result) {
            if best.as_ref().is_none_or(|(index, _)| hit.start() >= *index) {
                best = Some((hit.start(), &result[hit.range()]));
            }
        }
    }
    best.map(|(_, url)| url)
}

fn creation_url(result: &Value, tool_id: &str) -> Option<String> {
    fn visit(
        value: &Value,
        depth: usize,
        tool_id: &str,
        urls: &mut HashSet<String>,
        failed: &mut bool,
    ) {
        if depth > 6 {
            *failed = true;
            return;
        }
        if let Some(text) = value.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                visit(&parsed, depth + 1, tool_id, urls, failed);
            }
            return;
        }
        if let Some(blocks) = value.as_array() {
            for block in blocks {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    visit(&block["text"], depth + 1, tool_id, urls, failed);
                }
            }
            return;
        }
        let Some(object) = value.as_object() else { return };
        if object.get("success").is_some_and(|value| value != &Value::Bool(true))
            || value["isError"] == true
            || value["is_error"] == true
            || !value["error"].is_null()
            || unsuccessful(&value["status"])
        {
            *failed = true;
            return;
        }
        if let Some(structured) = object.get("structuredContent") {
            visit(structured, depth + 1, tool_id, urls, failed);
        }
        if value["content"].is_array() {
            visit(&value["content"], depth + 1, tool_id, urls, failed);
        }
        for key in ["url", "html_url"] {
            let Some(field) = object.get(key) else { continue };
            let Some(url) = field.as_str() else {
                *failed = true;
                continue;
            };
            if key == "url"
                && url.starts_with("https://api.github.com/")
                && value["html_url"].is_string()
            {
                continue;
            }
            let Some(pr) = parse_detected(url, tool_id) else {
                *failed = true;
                continue;
            };
            if pr.number <= 0.0
                || pr.number > MAX_SAFE_INTEGER
                || !url.ends_with(&format!("/{:.0}", pr.number))
                || pr.owner.as_deref().is_some_and(|name| name == "." || name == "..")
                || pr.repo.as_deref().is_some_and(|name| name == "." || name == "..")
            {
                *failed = true;
                continue;
            }
            if object.get("number").is_some_and(|number| number.as_f64() != Some(pr.number))
                || (value["success"] == true
                    && object.get("id").is_some_and(|number| number.as_f64() != Some(pr.number)))
                || object.get("provider").is_some_and(|provider| {
                    provider.as_str() != Some(&pr.provider)
                        && !(provider == "ado" && pr.provider == "azure-devops")
                })
            {
                *failed = true;
            }
            urls.insert(pr.url);
        }
    }
    let mut urls = HashSet::new();
    let mut failed = false;
    visit(result, 0, tool_id, &mut urls, &mut failed);
    if !failed && urls.len() == 1 {
        urls.into_iter().next()
    } else {
        None
    }
}

fn auto_merge(result: &Value) -> Option<Option<AutoMergeNotice>> {
    fn visit(value: &Value, depth: usize, found: &mut Option<Option<AutoMergeNotice>>) {
        if depth > 6 || found.is_some() {
            return;
        }
        if let Some(text) = value.as_str() {
            if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                visit(&parsed, depth + 1, found);
            }
            return;
        }
        if let Some(blocks) = value.as_array() {
            for block in blocks {
                if block["type"] == "text" {
                    visit(&block["text"], depth + 1, found);
                }
            }
            return;
        }
        let Some(object) = value.as_object() else { return };
        if let Some(structured) = object.get("structuredContent") {
            visit(structured, depth + 1, found);
        }
        if value["content"].is_array() {
            visit(&value["content"], depth + 1, found);
        }
        let merge = &value["autoMerge"];
        if value["success"] != true || !merge.is_object() || merge["requested"] != true {
            return;
        }
        if merge["enabled"] == true {
            *found = Some(None);
            return;
        }
        let warning = merge["warning"]
            .as_str()
            .map(js_trim)
            .filter(|warning| !warning.is_empty())
            .unwrap_or("Auto-merge was requested but is not enabled.");
        *found = Some(Some(AutoMergeNotice {
            warning: warning.into(),
            reason: merge["reason"].as_str().map(Into::into),
        }));
    }
    let mut found = None;
    visit(result, 0, &mut found);
    found
}

pub fn synthetic_remote(pr: &DetectedPullRequest) -> Option<String> {
    match pr.provider.as_str() {
        "github" => Some(format!(
            "https://github.com/{}/{}",
            pr.owner.as_deref().filter(|s| !s.is_empty())?,
            pr.repo.as_deref().filter(|s| !s.is_empty())?
        )),
        "azure-devops" => Some(format!(
            "https://dev.azure.com/{}/{}",
            pr.organization.as_deref().filter(|s| !s.is_empty())?,
            pr.project.as_deref().filter(|s| !s.is_empty())?
        )),
        _ => None,
    }
}

fn repo_key(pr: &DetectedPullRequest) -> Option<String> {
    let remote = match pr.provider.as_str() {
        "github" => synthetic_remote(pr)?,
        "azure-devops" => format!(
            "{}/_git/{}",
            synthetic_remote(pr)?,
            pr.repo.as_deref().filter(|s| !s.is_empty())?
        ),
        _ => return None,
    };
    Some(normalize_remote_url(&remote).to_lowercase())
}

pub fn detect(tool_calls: &[Value], remote: Option<&str>) -> Vec<DetectedPullRequest> {
    let scope = remote
        .map(js_trim)
        .filter(|s| !s.is_empty())
        .map(normalize_remote_url)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase());
    let mut results: Vec<DetectedPullRequest> = Vec::new();
    for tc in tool_calls {
        let tool = tc["toolName"]
            .as_str()
            .filter(|name| !name.is_empty())
            .or_else(|| tc["name"].as_str())
            .unwrap_or("")
            .to_lowercase();
        let creation = CREATE_NAME.find(&tool).is_some();
        let id = tc["id"].as_str().unwrap_or("");
        let result = &tc["result"];
        if unsuccessful(&tc["status"]) {
            continue;
        }
        let url = if creation {
            if !truthy(result) {
                continue;
            }
            creation_url(result, id)
        } else {
            if !["powershell", "shell", "bash"].contains(&tool.as_str()) {
                continue;
            }
            let Some(text) = result.as_str().filter(|text| !text.is_empty()) else { continue };
            let cmd = command(&tc["args"]);
            if READ_ONLY.iter().any(|re| re.find(cmd).is_some())
                || !creating_command(cmd)
                || text.to_lowercase().contains("already exists:")
            {
                continue;
            }
            last_url(text).map(Into::into)
        };
        let Some(url) = url else { continue };
        let index = if let Some(index) = results.iter().position(|pr| pr.url == url) {
            index
        } else {
            let Some(pr) = parse_detected(&url, id) else { continue };
            if let Some(scope) = &scope {
                let Some(key) = repo_key(&pr) else { continue };
                if key != *scope
                    && !key.starts_with(&format!("{scope}/"))
                    && !scope.starts_with(&format!("{key}/"))
                {
                    continue;
                }
            }
            results.push(pr);
            results.len() - 1
        };
        if creation {
            if let Some(notice) = auto_merge(result) {
                results[index].auto_merge_notice = notice;
            }
        }
    }
    results
}

/// Merge decisions reference original JS records, preserving unknown host fields.
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ToolCallMergePlan {
    pub sources: Vec<u32>,
    pub name: u32,
    pub tool_name: u32,
    pub args: u32,
    pub result: u32,
    pub status: u32,
}

pub fn collect_plan(turns: &[Vec<Value>]) -> Vec<ToolCallMergePlan> {
    let mut plans = Vec::new();
    let mut offset = 0;
    for turn in turns {
        let mut by_id = HashMap::<&str, usize>::new();
        for (local, tc) in turn.iter().enumerate() {
            let Some(id) = tc["id"].as_str().filter(|id| !id.is_empty()) else { continue };
            let index = (offset + local) as u32;
            if let Some(&plan_index) = by_id.get(id) {
                let plan: &mut ToolCallMergePlan = &mut plans[plan_index];
                let previous = |source: u32| &turn[source as usize - offset];
                if truthy(&tc["name"]) {
                    plan.name = index;
                }
                if truthy(&tc["toolName"]) {
                    plan.tool_name = index;
                }
                if !command(&tc["args"]).is_empty()
                    || (command(&previous(plan.args)["args"]).is_empty() && !tc["args"].is_null())
                {
                    plan.args = index;
                }
                let had_result = truthy(&previous(plan.result)["result"]);
                if truthy(&tc["result"]) {
                    plan.result = index;
                }
                if !((tc["status"] == "running" || tc["status"] == "pending") && had_result)
                    && !tc["status"].is_null()
                {
                    plan.status = index;
                }
                plan.sources.push(index);
            } else {
                by_id.insert(id, plans.len());
                plans.push(ToolCallMergePlan {
                    sources: vec![index],
                    name: index,
                    tool_name: index,
                    args: index,
                    result: index,
                    status: index,
                });
            }
        }
        offset += turn.len();
    }
    plans
}

/// The tool calls of stored turns, each once, with what [`detect`] reads of
/// them: coc-native's `collectToolCallsFromTurns`.
pub fn calls_of_turns(turns: &Value) -> Vec<Value> {
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let calls = |turn: &Value| {
        let timeline = list(&turn["timeline"]).into_iter().map(|item| item["toolCall"].clone());
        timeline.chain(list(&turn["toolCalls"])).collect()
    };
    let turns: Vec<Vec<Value>> = list(turns).iter().map(calls).collect();
    let plans = collect_plan(&turns);
    let all: Vec<Value> = turns.into_iter().flatten().collect();
    let field = |index: u32, key: &str| all[index as usize][key].clone();
    let merged = plans.iter().map(|plan| {
        json!({
            "id": field(plan.sources[0], "id"),
            "name": field(plan.name, "name"),
            "toolName": field(plan.tool_name, "toolName"),
            "args": field(plan.args, "args"),
            "result": field(plan.result, "result"),
            "status": field(plan.status, "status"),
        })
    });
    merged.collect()
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct PullRequestSortFacts {
    pub created_at_ms: f64,
    pub number: f64,
}

/// Newest valid creation time first, then PR number descending. Invalid dates
/// sort last; equal keys retain input order.
pub fn compare_created_desc(a: &PullRequestSortFacts, b: &PullRequestSortFacts) -> f64 {
    let a_valid = a.created_at_ms.is_finite();
    let b_valid = b.created_at_ms.is_finite();
    if a_valid != b_valid {
        return if a_valid { -1.0 } else { 1.0 };
    }
    if a_valid && a.created_at_ms != b.created_at_ms {
        return b.created_at_ms - a.created_at_ms;
    }
    let number = |value: f64| if value.is_finite() { value } else { 0.0 };
    number(b.number) - number(a.number)
}

pub fn sort_created_desc(prs: &[PullRequestSortFacts]) -> Vec<u32> {
    let mut indices: Vec<_> = (0..prs.len() as u32).collect();
    indices.sort_by(|&a, &b| {
        let delta = compare_created_desc(&prs[a as usize], &prs[b as usize]);
        if delta < 0.0 {
            std::cmp::Ordering::Less
        } else if delta > 0.0 {
            std::cmp::Ordering::Greater
        } else {
            std::cmp::Ordering::Equal
        }
    });
    indices
}
