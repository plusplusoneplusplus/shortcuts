use super::*;

fn servers_json(servers: &McpServers) -> String {
    Json::Obj(servers.clone()).stringify()
}

fn parse(text: &str, source: McpSource) -> (String, Vec<(String, SkipReason)>) {
    let (servers, skipped) = parse_config(text, source).expect("parses");
    (servers_json(&servers), skipped)
}

#[test]
fn global_servers_pass_through_with_tools_defaulted() {
    let (json, skipped) = parse(
        r#"{"mcpServers":{
            "b":{"command":"node","args":["x"],"tools":["read"]},
            "a":{"type":"http","url":"https://h","tools":[]},
            "c":{"command":"c","extra":{"z":1,"y":2}},
            "d":{"command":"d","tools":null}
        }}"#,
        McpSource::Global,
    );
    assert!(skipped.is_empty());
    assert_eq!(
        json,
        r#"{"b":{"command":"node","args":["x"],"tools":["read"]},"a":{"type":"http","url":"https://h","tools":["*"]},"c":{"command":"c","extra":{"z":1,"y":2},"tools":["*"]},"d":{"command":"d","tools":["*"]}}"#
    );
}

#[test]
fn global_tools_kept_when_truthy_without_length() {
    let (json, _) = parse(
        r#"{"mcpServers":{"a":{"command":"a","tools":{"x":1}},"b":{"command":"b","tools":"read"}}}"#,
        McpSource::Global,
    );
    assert_eq!(json, r#"{"a":{"command":"a","tools":{"x":1}},"b":{"command":"b","tools":"read"}}"#);
}

#[test]
fn global_without_a_server_map_is_empty() {
    for text in [
        r#"{}"#,
        r#"[]"#,
        r#"{"mcpServers":[]}"#,
        r#"{"mcpServers":null}"#,
        r#""x""#,
        r#"{"servers":{"a":{"command":"a"}}}"#,
    ] {
        assert_eq!(parse(text, McpSource::Global).0, "{}", "{text}");
    }
}

#[test]
fn global_non_object_server_fails_the_file() {
    for text in
        [r#"{"mcpServers":{"a":null}}"#, r#"{"mcpServers":{"a":5}}"#, r#"{"mcpServers":{"a":"x"}}"#]
    {
        let error = parse_config(text, McpSource::Global).unwrap_err();
        assert_eq!(error, "server \"a\" is not an object", "{text}");
    }
    assert_eq!(
        parse(r#"{"mcpServers":{"a":["q"]}}"#, McpSource::Global).0,
        r#"{"a":{"0":"q","tools":["*"]}}"#
    );
}

#[test]
fn workspace_stdio_servers_normalize() {
    let (json, skipped) = parse(
        r#"{"servers":{"s":{
            "enabled":false,"timeout":30,"cwd":"/w","env":{"A":"1"},"args":["--x"],"type":"stdio","command":"npx","extra":true
        }}}"#,
        McpSource::Workspace,
    );
    assert!(skipped.is_empty());
    assert_eq!(
        json,
        r#"{"s":{"command":"npx","type":"stdio","args":["--x"],"env":{"A":"1"},"cwd":"/w","tools":["*"],"timeout":30,"enabled":false}}"#
    );
}

#[test]
fn workspace_drops_malformed_optional_fields() {
    let (json, _) = parse(
        r#"{"servers":{"s":{"command":"c","type":"http","args":["a",1],"env":{"A":2},"cwd":5,"tools":"x","timeout":"9","enabled":"yes"}}}"#,
        McpSource::Workspace,
    );
    assert_eq!(json, r#"{"s":{"command":"c","tools":["*"]}}"#);
    let (json, _) = parse(
        r#"{"servers":{"s":{"command":"c","type":"local","tools":[]}}}"#,
        McpSource::Workspace,
    );
    assert_eq!(json, r#"{"s":{"command":"c","type":"local","tools":[]}}"#);
}

#[test]
fn workspace_remote_servers_normalize() {
    let (json, skipped) = parse(
        r#"{"servers":{
            "h":{"url":"https://a","type":"http","headers":{"X":"y"},"tools":["t"],"timeout":1.5},
            "s":{"type":"sse","url":"https://b","headers":{"X":1},"enabled":true}
        }}"#,
        McpSource::Workspace,
    );
    assert!(skipped.is_empty());
    assert_eq!(
        json,
        r#"{"h":{"type":"http","url":"https://a","headers":{"X":"y"},"tools":["t"],"timeout":1.5},"s":{"type":"sse","url":"https://b","tools":["*"],"enabled":true}}"#
    );
}

#[test]
fn workspace_skips_unsupported_entries_in_order() {
    let (json, skipped) = parse(
        r#"{"servers":{"a":5,"b":{"url":"https://x"},"c":{"url":"https://x","type":"ws"},"d":[],"e":{"command":"ok"},"f":{}}}"#,
        McpSource::Workspace,
    );
    assert_eq!(json, r#"{"e":{"command":"ok","tools":["*"]}}"#);
    assert_eq!(
        skipped,
        vec![
            ("a".to_owned(), SkipReason::NotAnObject),
            ("b".to_owned(), SkipReason::Unsupported),
            ("c".to_owned(), SkipReason::Unsupported),
            ("d".to_owned(), SkipReason::NotAnObject),
            ("f".to_owned(), SkipReason::Unsupported),
        ]
    );
}

#[test]
fn workspace_without_a_servers_map_is_empty() {
    for text in [r#"{}"#, r#"{"servers":[]}"#, r#"{"mcpServers":{"a":{"command":"a"}}}"#, "null"] {
        assert_eq!(parse(text, McpSource::Workspace).0, "{}", "{text}");
    }
}

#[test]
fn duplicate_names_keep_first_position_and_last_value() {
    let (json, _) = parse(
        r#"{"servers":{"a":{"command":"1"},"b":{"command":"2"},"a":{"command":"3"}}}"#,
        McpSource::Workspace,
    );
    assert_eq!(json, r#"{"a":{"command":"3","tools":["*"]},"b":{"command":"2","tools":["*"]}}"#);
}

#[test]
fn bad_json_is_an_error() {
    assert!(parse_config("{ not json", McpSource::Global).is_err());
    assert!(parse_config("", McpSource::Workspace).is_err());
    assert!(parse_config("\u{feff}{}", McpSource::Workspace).is_err());
}

fn layer(text: &str) -> McpServers {
    match serde_json::from_str::<Json>(text).unwrap() {
        Json::Obj(entries) => entries,
        _ => unreachable!(),
    }
}

#[test]
fn merge_later_layers_win_and_explicit_empty_disables() {
    let global = layer(r#"{"a":1,"b":2}"#);
    let workspace = layer(r#"{"b":3,"c":4}"#);
    let merged = merge_servers(&[global.clone(), workspace.clone()], None);
    assert_eq!(servers_json(&merged), r#"{"a":1,"b":3,"c":4}"#);
    let explicit = layer(r#"{"c":5,"d":6}"#);
    let merged = merge_servers(&[global.clone(), workspace.clone()], Some(&explicit));
    assert_eq!(servers_json(&merged), r#"{"a":1,"b":3,"c":5,"d":6}"#);
    assert!(merge_servers(&[global, workspace], Some(&Vec::new())).is_empty());
    assert!(merge_servers(&[], None).is_empty());
}

#[test]
fn files_load_and_cache_per_path() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mcp.json");
    let path_str = path.to_str().unwrap().to_owned();
    let mut cache = McpConfigCache::new();

    let (missing, from_cache) = cache.load(&path_str, McpSource::Workspace, false);
    assert!(!from_cache);
    assert_eq!(missing, McpConfigLoad::missing(&path_str));
    assert!(missing.success && !missing.file_exists);

    std::fs::write(&path, r#"{"servers":{"a":{"command":"a"},"b":1}}"#).unwrap();
    let (cached, from_cache) = cache.load(&path_str, McpSource::Workspace, false);
    assert!(from_cache, "a missing file is cached too");
    assert!(!cached.file_exists);

    let (fresh, from_cache) = cache.load(&path_str, McpSource::Workspace, true);
    assert!(!from_cache);
    assert!(fresh.success && fresh.file_exists && fresh.error.is_none());
    assert_eq!(servers_json(&fresh.servers), r#"{"a":{"command":"a","tools":["*"]}}"#);
    assert_eq!(fresh.skipped, vec![("b".to_owned(), SkipReason::NotAnObject)]);
    assert_eq!(cache.cached(&path_str), Some(&fresh));

    std::fs::write(&path, "{ broken").unwrap();
    cache.invalidate(&path_str);
    assert!(cache.cached(&path_str).is_none());
    let (broken, _) = cache.load(&path_str, McpSource::Workspace, false);
    assert!(!broken.success && broken.file_exists && broken.servers.is_empty());
    assert!(broken.error.as_deref().unwrap().starts_with("Failed to parse MCP config: "));

    cache.clear();
    assert!(cache.cached(&path_str).is_none());
}

#[test]
fn a_directory_in_place_of_the_file_is_a_read_error() {
    let dir = tempfile::tempdir().unwrap();
    let loaded = load_file(dir.path().to_str().unwrap(), McpSource::Global);
    assert!(!loaded.success && loaded.file_exists);
    assert!(loaded.error.unwrap().starts_with("Failed to parse MCP config: "));
}
