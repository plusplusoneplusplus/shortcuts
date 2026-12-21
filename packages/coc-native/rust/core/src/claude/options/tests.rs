use super::*;

fn s(v: &str) -> String {
    v.to_owned()
}

fn base(platform: &str) -> SessionInput {
    SessionInput {
        home_dir: if platform == "win32" { s("C:\\Users\\u") } else { s("/home/u") },
        temp_dir: if platform == "win32" { s("C:\\Temp") } else { s("/tmp") },
        platform: s(platform),
        ..SessionInput::default()
    }
}

#[test]
fn models_map_to_the_cli_forms() {
    let m = |v: &str| normalize_model(Some(v));
    assert_eq!(m("claude-sonnet-4.6").as_deref(), Some("claude-sonnet-4-6"));
    assert_eq!(m(" Claude-Opus-4.10 ").as_deref(), Some("claude-opus-4-10"));
    assert_eq!(m("claude-fable-5.2").as_deref(), Some("claude-fable-5.2"));
    assert_eq!(m("claude-sonnet-4.6.1").as_deref(), Some("claude-sonnet-4.6.1"));
    assert_eq!(m("Opus").as_deref(), Some("Opus"));
    assert_eq!(m("sonnet[1m]").as_deref(), Some("sonnet[1m]"));
    assert_eq!(m("sonnet[]"), None);
    assert_eq!(m("sonnet[1m"), None);
    assert_eq!(m("claude-provider-default"), None);
    assert_eq!(m("PROVIDER-DEFAULT"), None);
    assert_eq!(m("gpt-5"), None);
    assert_eq!(m("   "), None);
    assert_eq!(normalize_model(None), None);
}

#[test]
fn efforts_keep_known_levels_only() {
    assert_eq!(normalize_effort(Some(" HIGH ")).as_deref(), Some("high"));
    assert_eq!(normalize_effort(Some("xhigh")).as_deref(), Some("xhigh"));
    assert_eq!(normalize_effort(Some("max")), None);
    assert_eq!(normalize_effort(None), None);
}

#[test]
fn permissions_follow_the_mode_and_guard() {
    let mut input = base("linux");
    input.mode = Some(s("autopilot"));
    input.dangerous_command_guard = true;
    let plan = plan_session(&input);
    assert_eq!(plan.permission_mode, "bypassPermissions");
    assert!(plan.allow_dangerously_skip_permissions);
    assert!(plan.ask_mode_allowed_tools.is_empty());
    assert!(!plan.guards_ask_mode_shell);

    input.mode = Some(s("ask"));
    let plan = plan_session(&input);
    assert_eq!(plan.permission_mode, "acceptEdits");
    assert!(!plan.allow_dangerously_skip_permissions);
    assert!(plan.guards_ask_mode_shell);
    assert_eq!(plan.ask_mode_allowed_tools, vec![s("WebFetch"), s("WebSearch")]);

    input.dangerous_command_guard = false;
    input.mode = None;
    let plan = plan_session(&input);
    assert_eq!(plan.ask_mode_allowed_tools, vec![s("Bash"), s("WebFetch"), s("WebSearch")]);
}

// Posix resolution goes through `Path`, which prints `\` on Windows.
#[cfg(unix)]
#[test]
fn folders_and_sandbox_on_posix() {
    let mut input = base("linux");
    input.working_directory = Some(s("/w/repo"));
    input.additional_directories = vec![s("/w/extra/"), s("/w/extra"), s("")];
    let plan = plan_session(&input);
    assert_eq!(plan.additional_directories, vec![s("/w/extra"), s("/home/u/.coc"), s("/tmp")]);
    assert_eq!(plan.sandbox, None);

    input.read_only_directories = vec![s("/w/ro/./a/..")];
    let plan = plan_session(&input);
    assert_eq!(plan.additional_directories, vec![s("/w/extra"), s("/home/u/.coc"), s("/tmp")]);
    assert_eq!(plan.read_only_allow_rules, vec![s("Read(//w/ro/**)")]);
    assert_eq!(plan.read_only_deny_rules, vec![s("Edit(//w/ro/**)")]);
    assert_eq!(
        plan.sandbox,
        Some(WriteSandbox {
            allow_write: vec![s("/w/extra"), s("/w/repo"), s("/home/u/.coc"), s("/tmp")],
            deny_write: vec![s("/w/ro/./a/..")],
        })
    );
}

// Posix resolution goes through `Path`, which prints `\` on Windows.
#[cfg(unix)]
#[test]
fn macos_folds_case_only_for_the_write_list() {
    let mut input = base("darwin");
    input.working_directory = Some(s("/W/Repo"));
    input.additional_directories = vec![s("/w/repo"), s("/W/Repo")];
    input.read_only_directories = vec![s("/ro")];
    let plan = plan_session(&input);
    assert_eq!(
        plan.additional_directories,
        vec![s("/w/repo"), s("/W/Repo"), s("/home/u/.coc"), s("/tmp")]
    );
    assert_eq!(plan.sandbox.unwrap().allow_write, vec![s("/w/repo"), s("/home/u/.coc"), s("/tmp")]);
}

#[test]
fn windows_resolves_and_folds_case() {
    let mut input = base("win32");
    input.working_directory = Some(s("C:/W/Repo"));
    input.additional_directories = vec![s("c:\\w\\repo\\"), s("C:/W/Repo")];
    input.read_only_directories = vec![s("D:\\Ro\\B\\"), s("")];
    let plan = plan_session(&input);
    assert_eq!(
        plan.additional_directories,
        vec![s("c:\\w\\repo"), s("C:\\Users\\u\\.coc"), s("C:\\Temp")]
    );
    assert_eq!(plan.read_only_allow_rules, vec![s("Read(//d/Ro/B/**)")]);
    assert_eq!(plan.read_only_deny_rules, vec![s("Edit(//d/Ro/B/**)")]);
    assert_eq!(
        plan.sandbox.unwrap().allow_write,
        vec![s("c:\\w\\repo"), s("C:\\Users\\u\\.coc"), s("C:\\Temp")]
    );
}

#[test]
fn disallowed_tools_block_the_native_question_then_excluded() {
    let tools = vec![s("ask_user"), s("grep")];
    let excluded = vec![s("Bash"), s("AskUserQuestion"), s("Bash")];
    assert_eq!(disallowed_tools(&tools, &excluded), vec![s("AskUserQuestion"), s("Bash")]);
    assert!(disallowed_tools(&[s("grep")], &[]).is_empty());
}

#[test]
fn system_prompt_replaces_or_appends() {
    let mut input = base("linux");
    input.system_message = Some(s("Be brief"));
    assert_eq!(plan_session(&input).system_prompt, Some(SystemPrompt::Append(s("Be brief"))));
    input.system_message_mode = Some(s("replace"));
    assert_eq!(plan_session(&input).system_prompt, Some(SystemPrompt::Replace(s("Be brief"))));
    input.system_message = Some(s("  \n"));
    assert_eq!(plan_session(&input).system_prompt, None);
}

#[test]
fn tool_names_and_the_follow_up_hook() {
    assert_eq!(normalize_tool_name("mcp__coc_llm_tools__ask_user"), "ask_user");
    assert_eq!(normalize_tool_name("mcp__other__ask_user"), "mcp__other__ask_user");
    assert_eq!(normalize_tool_name("Agent"), "task");
    assert_eq!(normalize_tool_name("Task"), "task");
    assert_eq!(normalize_tool_name("TaskOutput"), "read_agent");
    assert_eq!(normalize_tool_name("mcp__coc_llm_tools__Task"), "task");
    assert!(stops_after_tool(Some("mcp__coc_llm_tools__suggest_follow_ups"), false));
    assert!(!stops_after_tool(Some("suggest_follow_ups"), true));
    assert!(!stops_after_tool(Some("Bash"), false));
    assert!(!stops_after_tool(None, false));
}
