//! Durable references and server prompt policy, shared with generated browser contracts.
use crate::transcripts::js_trim;
use regress::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use url::{form_urlencoded, Url};

static DATA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("shared_reference_data.json"))
        .expect("reference data is valid")
});
pub fn constants() -> &'static Value {
    &DATA
}
fn units(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}
fn js_space(unit: u16) -> bool {
    char::from_u32(u32::from(unit)).is_some_and(|c| js_trim(&c.to_string()).is_empty())
}
fn trim_units(value: &[u16]) -> &[u16] {
    let start = value.iter().position(|unit| !js_space(*unit)).unwrap_or(value.len());
    let end = value.iter().rposition(|unit| !js_space(*unit)).map_or(start, |at| at + 1);
    &value[start..end]
}
pub fn validate_style_facts(facts: &Value, keys: &[Vec<u16>]) -> Option<Vec<u16>> {
    if facts.is_null() {
        return None;
    }
    let Some(entries) = facts.as_array() else {
        return Some(units("features.chatStylePrompts must be an object keyed by chat style"));
    };
    for (index, facts) in entries.iter().enumerate() {
        let key = &keys[index];
        let suffix = if !String::from_utf16(key).is_ok_and(|key| editable(&key)) {
            Some(" is not an editable chat style \u{2014} expected one of: human, direct, terse, structured")
        } else if facts["nullish"] == true {
            None
        } else if facts["string"] != true {
            Some(" must be a string, or null to clear")
        } else if facts["length"].as_u64().unwrap_or(0) > 4000 {
            Some(" must be at most 4000 characters")
        } else {
            None
        };
        if let Some(suffix) = suffix {
            return Some(
                units("features.chatStylePrompts.")
                    .into_iter()
                    .chain(key.iter().copied())
                    .chain(units(suffix))
                    .collect(),
            );
        }
    }
    None
}
pub fn normalize_style_units(entries: Vec<(String, Vec<u16>)>) -> Vec<(String, Vec<u16>)> {
    DATA["EDITABLE_CHAT_STYLES"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|style| {
            let style = string(style);
            let (_, value) = entries.iter().find(|(key, _)| key == style)?;
            let trimmed = trim_units(value);
            (!trimmed.is_empty() && trimmed.len() <= 4000)
                .then(|| (style.to_owned(), trimmed.to_vec()))
        })
        .collect()
}
pub fn resolve_style_units(style: &[u16], entries: Vec<(String, Vec<u16>)>) -> Option<Vec<u16>> {
    let style = String::from_utf16(style).ok()?;
    if !editable(&style) {
        return None;
    }
    Some(
        normalize_style_units(entries).into_iter().find(|(key, _)| key == &style).map_or_else(
            || units(string(&DATA["CHAT_STYLE_FOCUS_LINES"][&style])),
            |(_, value)| value,
        ),
    )
}
pub fn thread_json(content: &[u16]) -> Option<Vec<u16>> {
    let prefix = units(string(&DATA["THREAD_RESULT_PREFIX"]));
    let at = content.windows(prefix.len()).position(|part| part == prefix)?;
    let payload = &content[at + prefix.len()..];
    let mut safe = String::new();
    // Validate raw JSON without losing JavaScript's legal unpaired surrogate code units.
    for decoded in char::decode_utf16(payload.iter().copied()) {
        match decoded {
            Ok(c) => safe.push(c),
            Err(error) => {
                if safe.chars().rev().take_while(|c| *c == '\\').count() % 2 != 0 {
                    return None;
                }
                safe.push_str(&format!("\\u{:04x}", error.unpaired_surrogate()));
            }
        }
    }
    if !safe.trim_start_matches([' ', '\t', '\r', '\n']).starts_with('{') {
        return None;
    }
    serde_json::from_str::<&serde_json::value::RawValue>(&safe).ok()?;
    Some(payload.to_vec())
}
pub fn thread_search_units(title: &[u16], reason: &[u16], summary: &[u16]) -> Vec<u16> {
    fn trim(value: &[u16]) -> &[u16] {
        let space = |unit: &u16| matches!(unit, 9..=13 | 32);
        let start = value.iter().position(|unit| !space(unit)).unwrap_or(value.len());
        let end = value.iter().rposition(|unit| !space(unit)).map_or(start, |at| at + 1);
        &value[start..end]
    }
    let title = trim(title);
    let reason = trim(reason);
    let shown = if reason.is_empty() { trim(summary) } else { reason };
    title
        .iter()
        .copied()
        .chain((!title.is_empty() && !shown.is_empty()).then_some(10))
        .chain(shown.iter().copied())
        .collect()
}
fn re(source: &str) -> Regex {
    Regex::new(source).expect("reference patterns are valid JavaScript regexes")
}
fn string(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn len(value: &str) -> usize {
    value.encode_utf16().count()
}
fn encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
fn artifact_path(value: &Value) -> bool {
    let Some(path) = value.as_str() else { return false };
    len(path) > 1
        && len(path) <= 2000
        && !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        && (path.starts_with('/')
            || re(r"^[a-zA-Z]:[\\/]").find(path).is_some()
            || re(r"^\\\\[^\\]").find(path).is_some())
        && !path.replace('\\', "/").split('/').any(|part| part == "." || part == "..")
}
pub fn artifact_path_units(value: &[u16]) -> bool {
    // Path syntax uses ASCII; keep its length in the original UTF-16 units.
    value.len() > 1 && value.len() <= 2000 && artifact_path(&json!(String::from_utf16_lossy(value)))
}
fn identity_units(value: &[u16]) -> bool {
    !trim_units(value).is_empty() && value.len() <= 512
}
fn decode_units(value: &[u16]) -> Option<Vec<u16>> {
    let mut result = Vec::new();
    let mut index = 0;
    while index < value.len() {
        if value[index] != 37 {
            result.push(value[index]);
            index += 1;
            continue;
        }
        let mut bytes = Vec::new();
        while index < value.len() && value[index] == 37 {
            let high = char::from_u32(u32::from(*value.get(index + 1)?))?.to_digit(16)?;
            let low = char::from_u32(u32::from(*value.get(index + 2)?))?.to_digit(16)?;
            bytes.push((high * 16 + low) as u8);
            index += 3;
        }
        result.extend(units(&String::from_utf8(bytes).ok()?));
    }
    Some(result)
}
pub fn parse_chat_units(hash: &[u16]) -> Option<Vec<Vec<u16>>> {
    let parts = hash.split(|unit| *unit == 47).collect::<Vec<_>>();
    if hash.contains(&63)
        || parts[0] != units("#chat-references")
        || parts.len() != 4 && (parts.len() != 6 || parts[4] != units("artifacts"))
    {
        return None;
    }
    let mut result =
        parts[1..4].iter().map(|value| decode_units(value)).collect::<Option<Vec<_>>>()?;
    if !result.iter().all(|value| identity_units(value)) {
        return None;
    }
    if parts.len() == 6 {
        let path = decode_units(parts[5])?;
        if hash.len() > 2000 || !artifact_path_units(&path) {
            return None;
        }
        result.push(path);
    }
    Some(result)
}
pub fn chat_link_units(
    server: &[u16],
    workspace: &[u16],
    process: &[u16],
    artifact: Option<&[u16]>,
) -> Result<Vec<u16>, &'static str> {
    if artifact.is_some_and(|path| !artifact_path_units(path)) {
        return Err("Artifact link unavailable: invalid file path.");
    }
    if ![server, workspace, process].into_iter().all(identity_units) {
        return Err("Chat link unavailable: owning server/workspace/process identity is required.");
    }
    let mut link = String::from("#chat-references");
    for value in [server, workspace, process] {
        link.push('/');
        link.push_str(&encode(&String::from_utf16(value).map_err(|_| "URI malformed")?));
    }
    if let Some(path) = artifact {
        link.push_str("/artifacts/");
        link.push_str(&encode(&String::from_utf16(path).map_err(|_| "URI malformed")?));
        if len(&link) > 2000 {
            return Err("Artifact link unavailable: file reference is too long.");
        }
    }
    Ok(units(&link))
}
pub fn remote_base_units(
    base: &[u16],
    page_origin: Option<&[u16]>,
) -> Result<Vec<u16>, &'static str> {
    let end = base.iter().rposition(|unit| *unit != 47).map_or(0, |index| index + 1);
    let base = &base[..end];
    let Some(page_origin) = page_origin.filter(|value| !value.is_empty()) else {
        return Ok(base.to_vec());
    };
    let page = Url::parse(&String::from_utf16_lossy(page_origin))
        .map_err(|_| "Invalid page origin URL")?;
    let origin = page.origin().ascii_serialization();
    if ["localhost", "127.0.0.1", "[::1]"].contains(&page.host_str().unwrap_or(""))
        || base == units(&origin)
        || base.starts_with(&units(&format!("{origin}/remote/")))
    {
        return Ok(base.to_vec());
    }
    Ok(units(&format!(
        "{origin}/remote/{}",
        encode(&String::from_utf16(base).map_err(|_| "URI malformed")?)
    )))
}
pub fn remote_path_units(value: &[u16]) -> Option<(Vec<u16>, Vec<u16>)> {
    let prefix = units("/remote/");
    if !value.starts_with(&prefix) {
        return None;
    }
    let rest = &value[prefix.len()..];
    let slash = rest.iter().position(|unit| *unit == 47)?;
    if slash == 0 {
        return None;
    }
    let path = &rest[slash..];
    re(r"^/(?:rpc/coc\.v1\.[A-Za-z]+Service/[A-Za-z]+|api/[^?#]*|ws(?:/[^?#]*)?)(?:\?[^#]*)?$")
        .find(&String::from_utf16_lossy(path))?;
    let endpoint = decode_units(&rest[..slash])?;
    let target = Url::parse(&String::from_utf16_lossy(&endpoint)).ok()?;
    if !["http", "https"].contains(&target.scheme())
        || !target.username().is_empty()
        || target.password().is_some()
        || target.query().is_some_and(|value| !value.is_empty())
        || target.fragment().is_some_and(|value| !value.is_empty())
    {
        return None;
    }
    let pathname = path.split(|unit| *unit == 63).next().unwrap();
    let decoded = decode_units(pathname)?;
    if decoded.contains(&92)
        || decoded.split(|unit| *unit == 47).any(|part| part == units(".") || part == units(".."))
    {
        return None;
    }
    let url =
        Url::parse(&format!("http://relay.invalid{}", String::from_utf16_lossy(path))).ok()?;
    if units(url.path()) != pathname {
        return None;
    }
    Some((endpoint, path.to_vec()))
}
pub fn is_receipt(value: &[u16]) -> bool {
    String::from_utf16(value)
        .is_ok_and(|value| re(r"^thread-report-[0-9a-f]{64}$").find(&value).is_some())
}
pub fn parse_canvas(href: &str) -> Value {
    let Some(hit) = Regex::with_flags(r"^(canvas|artifact)://([^?]+)(?:\?(.+))?$", "i")
        .expect("valid reference")
        .find(href)
    else {
        return Value::Null;
    };
    let id = &href[hit.group(2).unwrap()];
    if re(r"^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$").find(id).is_none() {
        return Value::Null;
    }
    let mut result = json!({"canvasId":id,"artifact":href[hit.group(1).unwrap()].eq_ignore_ascii_case("artifact")});
    if let Some(range) = hit.group(3) {
        let pairs: Vec<_> = form_urlencoded::parse(href[range].as_bytes()).collect();
        let mut keys: Vec<_> = pairs.iter().map(|(key, _)| key.as_ref()).collect();
        keys.sort_unstable();
        if keys != ["chat", "server", "workspace"] {
            return Value::Null;
        }
        let get = |key| {
            pairs.iter().find(|(k, _)| k == key).map(|(_, value)| value.as_ref()).unwrap_or("")
        };
        let values = [get("server"), get("workspace"), get("chat")];
        if !values.iter().all(|v| re(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,511}$").find(v).is_some()) {
            return Value::Null;
        }
        result["owner"] =
            json!({"serverIdentity":values[0],"workspaceId":values[1],"processId":values[2]});
    }
    result
}
fn editable(style: &str) -> bool {
    DATA["EDITABLE_CHAT_STYLES"].as_array().unwrap().iter().any(|v| v == style)
}
pub fn is_style(value: &[u16], only_editable: bool) -> bool {
    String::from_utf16(value).is_ok_and(|style| {
        if only_editable {
            editable(&style)
        } else {
            DATA["CHAT_STYLES"].as_array().unwrap().iter().any(|v| v == &style)
        }
    })
}
pub fn validate_chat_style_prompt_overrides(value: &Value) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let Some(object) = value.as_object() else {
        return Some("features.chatStylePrompts must be an object keyed by chat style".into());
    };
    let keys = object.keys().map(|key| units(key)).collect::<Vec<_>>();
    let facts=json!(object.values().map(|prompt|json!({"nullish":prompt.is_null(),"string":prompt.is_string(),"length":prompt.as_str().map_or(0,|value|value.encode_utf16().count())})).collect::<Vec<_>>());
    validate_style_facts(&facts, &keys)
        .map(|message| String::from_utf16(&message).expect("JSON text is valid Unicode"))
}
pub fn normalize_chat_style_prompt_overrides(value: &Value) -> Value {
    let entries = DATA["EDITABLE_CHAT_STYLES"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|style| {
            let key = string(style);
            value.get(key).and_then(Value::as_str).map(|value| (key.to_owned(), units(value)))
        })
        .collect();
    Value::Object(
        normalize_style_units(entries)
            .into_iter()
            .map(|(key, value)| {
                (key, json!(String::from_utf16(&value).expect("JSON text is valid Unicode")))
            })
            .collect(),
    )
}
pub fn is_pull_request_settled(state: &[u16]) -> bool {
    state == units("merged") || state == units("closed")
}
pub fn grilling(prompt: &[u16], mut skills: Vec<Vec<u16>>) -> (Vec<u16>, Vec<Vec<u16>>) {
    skills.push(units("grill-me"));
    let mut unique = Vec::new();
    for skill in skills {
        if !unique.contains(&skill) {
            unique.push(skill);
        }
    }
    let prompt=prompt.iter().copied().chain(units("\n\nWhen you've finished grilling me and have a clear understanding of the goal, write the final goal specification to a `.goal.md` file (e.g. `feature-name.goal.md`).")).collect();
    (prompt, unique)
}
pub fn build_canvas(reference: &Value) -> Result<String, &'static str> {
    let mut href = format!(
        "{}://{}",
        if reference["artifact"] == true { "artifact" } else { "canvas" },
        string(&reference["canvasId"])
    );
    if !reference["owner"].is_null() {
        let owner = &reference["owner"];
        href.push('?');
        href.push_str(
            &form_urlencoded::Serializer::new(String::new())
                .append_pair("server", string(&owner["serverIdentity"]))
                .append_pair("workspace", string(&owner["workspaceId"]))
                .append_pair("chat", string(&owner["processId"]))
                .finish(),
        );
    }
    if parse_canvas(&href).is_null() {
        return Err("Invalid artifact or canvas reference");
    }
    Ok(href)
}
pub fn ralph_context_index(payload: bool, metadata: bool) -> i32 {
    if payload {
        0
    } else if metadata {
        1
    } else {
        -1
    }
}
pub fn thread_entry_indices(is_null: bool, is_batch: bool, flags: &[bool]) -> Vec<i32> {
    if is_null {
        Vec::new()
    } else if !is_batch {
        vec![-1]
    } else {
        flags
            .iter()
            .enumerate()
            .filter(|(_, valid)| **valid)
            .map(|(index, _)| index as i32)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_and_relay_paths_remain_strict() {
        let href = chat_link_units(
            &units("server/one"),
            &units("workspace"),
            &units("chat"),
            Some(&units("/work/a.md")),
        )
        .unwrap();
        assert_eq!(parse_chat_units(&href).unwrap()[0], units("server/one"));
        assert!(remote_path_units(&units("/remote/https%3A%2F%2Fhost/api/x")).is_some());
        assert!(remote_path_units(&units("/remote/https%3A%2F%2Fhost/api/x/%2e%2e/y")).is_none());
        assert!(remote_path_units(&units("/remote/https%3A%2F%2Fuser%40host/api/x")).is_none());
    }
    #[test]
    fn raw_result_validation_preserves_surrogates_and_rejects_malformed_json() {
        let prefix = units(string(&constants()["THREAD_RESULT_PREFIX"]));
        let raw = units(r#"{"summary":"\ud800"}"#);
        assert_eq!(thread_json(&[prefix.clone(), raw.clone()].concat()), Some(raw));
        let raw = [units(r#"{"summary":""#), vec![0xd800], units(r#""}"#)].concat();
        assert_eq!(thread_json(&[prefix.clone(), raw.clone()].concat()), Some(raw));
        assert_eq!(thread_json(&[prefix, units(r#"{"summary":"\z"}"#)].concat()), None);
        assert_eq!(
            thread_search_units(&units(" title\t"), &[32, 0xd800, 32], &units("ignored")),
            [units("title\n"), vec![0xd800]].concat()
        );
    }
    #[test]
    fn style_limits_use_code_units_and_normalization_does_not_destroy_text() {
        let raw = [vec![0xfeff], vec![0xd800; 4000], vec![32]].concat();
        assert_eq!(
            normalize_style_units(vec![("human".into(), raw)]),
            vec![("human".into(), vec![0xd800; 4000])]
        );
        assert!(normalize_style_units(vec![("human".into(), vec![0xd800; 4001])]).is_empty());
        assert_eq!(ralph_context_index(true, true), 0);
        assert_eq!(thread_entry_indices(false, true, &[true, false, true]), vec![0, 2]);
    }
}
