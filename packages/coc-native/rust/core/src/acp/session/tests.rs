use super::*;

fn json(text: &str) -> Json {
    Json::parse(text).unwrap()
}

#[test]
fn initialize_reads_capabilities() {
    let caps = read_initialize(
        r#"{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":1},"mcpCapabilities":{"http":true,"sse":false},"sessionCapabilities":{"systemPrompt":{}}}}"#,
    )
    .unwrap();
    assert_eq!(
        caps,
        Capabilities {
            load_session: true,
            images: true,
            mcp_http: true,
            mcp_sse: false,
            system_prompt: true
        }
    );
    assert_eq!(read_initialize(r#"{"protocolVersion":1}"#).unwrap(), Capabilities::default());
    assert_eq!(
        read_initialize(r#"{"protocolVersion":1,"agentCapabilities":null}"#).unwrap(),
        Capabilities::default()
    );
}

#[test]
fn initialize_refuses_other_protocol_versions_like_string_of_them() {
    for (result, shown) in [
        (r#"{"protocolVersion":2}"#, "2"),
        (r#"{}"#, "undefined"),
        (r#"{"protocolVersion":null}"#, "null"),
        (r#"{"protocolVersion":"1"}"#, "1"),
        (r#"{"protocolVersion":1.5}"#, "1.5"),
        (r#"{"protocolVersion":[1,null,2]}"#, "1,,2"),
        (r#"{"protocolVersion":{}}"#, "[object Object]"),
        ("not json", "undefined"),
    ] {
        assert_eq!(
            read_initialize(result),
            Err(format!("unsupported ACP protocol version {shown}"))
        );
    }
}

fn caps(http: bool, sse: bool) -> Capabilities {
    Capabilities { mcp_http: http, mcp_sse: sse, ..Capabilities::default() }
}

#[test]
fn mcp_servers_map_configs_in_order() {
    let configs = vec![
        ("files".to_owned(), r#"{"command":"npx","args":["-y","fs"],"env":{"A":"1"}}"#.to_owned()),
        ("off".to_owned(), r#"{"command":"x","enabled":false}"#.to_owned()),
        (
            "web".to_owned(),
            r#"{"type":"http","url":"https://h/mcp","headers":{"Authorization":"Bearer t"}}"#
                .to_owned(),
        ),
        ("events".to_owned(), r#"{"type":"sse","url":"https://h/sse"}"#.to_owned()),
        ("bare".to_owned(), r#"{"command":"y","args":null}"#.to_owned()),
        ("nothing".to_owned(), r#"{"type":"stdio"}"#.to_owned()),
    ];
    let (servers, skipped) = mcp_servers(&configs, None, &caps(true, false));
    assert_eq!(
        servers,
        r#"[{"name":"files","command":"npx","args":["-y","fs"],"env":[{"name":"A","value":"1"}]},{"type":"http","name":"web","url":"https://h/mcp","headers":[{"name":"Authorization","value":"Bearer t"}]},{"name":"bare","command":"y","args":[],"env":[]}]"#
    );
    assert_eq!(skipped, vec![SkippedServer { name: "events".into(), transport: "sse".into() }]);
}

#[test]
fn the_tool_bridge_goes_over_http_when_the_agent_takes_it() {
    let bridge = ToolBridge {
        http_url: "http://127.0.0.1:9/mcp".into(),
        http_headers: vec![("x-coc-token".into(), "s".into())],
        command: "node".into(),
        args: vec!["bridge.js".into()],
        env: vec![("COC_TOKEN".into(), "s".into())],
    };
    assert_eq!(
        mcp_servers(&[], Some(&bridge), &caps(true, false)).0,
        r#"[{"type":"http","name":"coc_llm_tools","url":"http://127.0.0.1:9/mcp","headers":[{"name":"x-coc-token","value":"s"}]}]"#
    );
    assert_eq!(
        mcp_servers(&[], Some(&bridge), &caps(false, true)).0,
        r#"[{"name":"coc_llm_tools","command":"node","args":["bridge.js"],"env":[{"name":"COC_TOKEN","value":"s"}]}]"#
    );
}

#[test]
fn prompt_blocks_inline_images_and_list_the_rest() {
    let dir = std::env::temp_dir().join(format!("acp-prompt-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let png = dir.join("shot.PNG");
    std::fs::write(&png, [1u8, 2, 3]).unwrap();
    let png = png.to_string_lossy().into_owned();
    let missing = dir.join("gone.jpg").to_string_lossy().into_owned();
    let attachments = vec![
        Attachment { path: png.clone(), kind: "file".into() },
        Attachment { path: "notes.txt".into(), kind: "file".into() },
        Attachment { path: "src".into(), kind: "directory".into() },
        Attachment { path: missing.clone(), kind: "file".into() },
    ];
    let blocks = Json::parse(&prompt_blocks("hi", &attachments, true)).unwrap();
    let items = blocks.as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(
        items[0].get("text").and_then(Json::as_str).unwrap(),
        format!("hi\n\nAttached files/directories:\n- notes.txt\n- src\n- {missing}")
    );
    assert_eq!(items[1].stringify(), r#"{"type":"image","mimeType":"image/png","data":"AQID"}"#);

    let without = prompt_blocks("hi", &attachments[..1], false);
    assert_eq!(
        without,
        format!(
            r#"[{{"type":"text","text":"hi\n\nAttached files/directories:\n- {}"}}]"#,
            png.replace('\\', "\\\\")
        )
    );
    assert_eq!(prompt_blocks("x", &[], true), r#"[{"type":"text","text":"x"}]"#);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn system_text_wraps_the_first_prompt() {
    assert_eq!(with_system("be brief", "hi"), "<system>\nbe brief\n</system>\n\nhi");
}

#[test]
fn permission_requests_take_copilot_shapes() {
    let cases = [
        (
            r#"{"toolCall":{"toolCallId":"t1","title":"Run tests","kind":"execute","rawInput":{"command":"npm test"}}}"#,
            r#"{"kind":"shell","fullCommandText":"npm test","intention":"Run tests","commands":[],"possiblePaths":[],"possibleUrls":[],"hasWriteFileRedirection":false,"canOfferSessionApproval":false,"toolCallId":"t1"}"#,
        ),
        (
            r#"{"toolCall":{"title":"Run","kind":"execute"}}"#,
            r#"{"kind":"shell","fullCommandText":"Run","intention":"Run","commands":[],"possiblePaths":[],"possibleUrls":[],"hasWriteFileRedirection":false,"canOfferSessionApproval":false}"#,
        ),
        (
            r#"{"toolCall":{"toolCallId":"","title":"Edit","kind":"edit","locations":[{"path":"a.ts"}],"rawInput":{"path":"b.ts"}}}"#,
            r#"{"kind":"write","fileName":"a.ts","intention":"Edit","diff":""}"#,
        ),
        (
            r#"{"toolCall":{"title":"Read","kind":"read","locations":[{"path":7}],"rawInput":{"path":"b.ts"}}}"#,
            r#"{"kind":"read","path":"b.ts","intention":"Read"}"#,
        ),
        (
            r#"{"toolCall":{"title":"Get","kind":"fetch","rawInput":{"url":"https://x"}}}"#,
            r#"{"kind":"url","url":"https://x","intention":"Get"}"#,
        ),
        (
            r#"{"toolCall":{"kind":"think","rawInput":[1]}}"#,
            r#"{"kind":"custom-tool","toolName":"tool","toolDescription":"","args":{}}"#,
        ),
        (
            r#"{"toolCall":"x"}"#,
            r#"{"kind":"custom-tool","toolName":"tool","toolDescription":"","args":{}}"#,
        ),
    ];
    for (params, expected) in cases {
        assert_eq!(permission_request(&json(params)).0, expected, "{params}");
    }
    assert_eq!(permission_request(&json(cases[0].0)).1.as_deref(), Some("t1"));
}

#[test]
fn permission_outcomes_pick_the_matching_option() {
    let params = json(
        r#"{"options":[{"optionId":"a1","kind":"allow_once"},{"optionId":"a2","kind":"allow_always"},{"optionId":7,"kind":"reject_once"},"junk"]}"#,
    );
    let pick =
        |approved, lasting| permission_outcome(&params, PermissionVerdict { approved, lasting });
    assert_eq!(pick(true, false), r#"{"outcome":{"outcome":"selected","optionId":"a1"}}"#);
    assert_eq!(pick(true, true), r#"{"outcome":{"outcome":"selected","optionId":"a2"}}"#);
    assert_eq!(pick(false, true), r#"{"outcome":{"outcome":"selected","optionId":7}}"#);
    let only_always =
        json(r#"{"options":[{"optionId":"x","kind":"allow_always"},{"kind":"reject_always"}]}"#);
    assert_eq!(
        permission_outcome(&only_always, PermissionVerdict { approved: true, lasting: false }),
        r#"{"outcome":{"outcome":"selected","optionId":"x"}}"#
    );
    assert_eq!(
        permission_outcome(&only_always, PermissionVerdict { approved: false, lasting: false }),
        r#"{"outcome":{"outcome":"selected"}}"#
    );
    assert_eq!(
        permission_outcome(&json("{}"), PermissionVerdict { approved: true, lasting: false }),
        PERMISSION_CANCELLED
    );
}
