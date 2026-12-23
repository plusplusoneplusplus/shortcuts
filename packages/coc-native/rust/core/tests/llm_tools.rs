//! Replays `fixtures/llm_tools/golden.json` (what coc's TypeScript LLM tools
//! answered, and which host operations they called) against `llm_tools`.

use std::sync::{LazyLock, Mutex};

use coc_native_core::llm_tools::{definitions, run, run_ready, Host, HostFuture, ToolError};
use coc_native_core::ralph::json::Js;
use regex::{Captures, Regex};

/// Answers operations from a golden case and records the calls.
struct GoldenHost<'a> {
    answers: &'a Js,
    /// Lookups that may repeat, which are not recorded.
    reads: &'a [Js],
    calls: Mutex<Vec<Js>>,
}

impl Host for GoldenHost<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let mut answer = self.answers.prop(op);
        if let Some(by) = answer.get("$by") {
            answer =
                args.iter().find_map(|arg| by.get(&arg.js_string())).cloned().unwrap_or(Js::Undef);
        }
        if !self.reads.contains(&Js::str(op)) {
            let call = Js::obj(vec![("op", Js::str(op)), ("args", Js::Arr(args))]);
            self.calls.lock().unwrap().push(call);
        }
        let result = match answer.get("$throw") {
            Some(message) => Err(ToolError {
                message: message.js_string(),
                name: answer.get("name").map(Js::js_string),
                host_id: Some(0.0),
            }),
            None => Ok(answer),
        };
        Box::pin(std::future::ready(result))
    }
}

fn golden() -> Js {
    let text = include_str!("fixtures/llm_tools/golden.json");
    let runs = Regex::new(r"<x\*(\d+)>").unwrap();
    let text = runs.replace_all(text, |run: &Captures| "x".repeat(run[1].parse().unwrap()));
    Js::parse(&text).expect("golden.json is valid")
}

fn items(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        other => panic!("not a list: {other:?}"),
    }
}

/// JSON text with sorted keys and random ids written as the golden does.
fn canonical(value: &Js) -> String {
    static IDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b(dec_|cron_|wakeup_)[0-9a-f]{12,16}\b").unwrap());
    static UUIDS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b").unwrap());
    let text = value.stringify().unwrap_or_default();
    let text = IDS.replace_all(&text, "$1<id>");
    let text = UUIDS.replace_all(&text, "<id>");
    serde_json::from_str::<serde_json::Value>(&text).map(|v| v.to_string()).unwrap_or_default()
}

#[test]
fn calls_match_the_typescript_tools() {
    let golden = golden();
    let ctx = Js::obj(vec![
        ("nowMs", golden.prop("now")),
        ("processId", golden.prop("processId")),
        ("maxLength", golden.prop("maxCommentLength")),
    ]);
    let reads = items(golden.prop("reads"));
    let cases = items(golden.prop("cases"));
    assert!(cases.len() > 100);
    let mut wrong = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let tool = case.prop("tool").js_string();
        let at = format!("case {index}: {tool} {}", canonical(&case.prop("args")));
        let answers = case.prop("host");
        let host = GoldenHost { answers: &answers, reads: &reads, calls: Mutex::default() };
        let mut ctx = ctx.clone();
        for (key, value) in case.prop("context").spread_entries() {
            ctx.set(&key, value);
        }
        let result =
            run_ready(&tool, &case.prop("args"), &ctx, &host).expect("golden hosts answer at once");
        let (value, error) = match result {
            Ok(value) => (value, Js::Undef),
            Err(err) => (Js::Undef, Js::Str(err.message)),
        };
        let calls = Js::Arr(host.calls.into_inner().unwrap());
        for (what, got, expected) in [
            ("result", canonical(&value), canonical(&case.prop("result"))),
            ("error", canonical(&error), canonical(&case.prop("error"))),
            ("calls", canonical(&calls), canonical(&case.prop("calls"))),
        ] {
            if got != expected {
                wrong.push(format!("{what} of {at}\n  got {got}\n  was {expected}"));
            }
        }
    }
    let first = wrong.iter().take(10).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} differ:\n{first}", wrong.len());
}

/// A chat whose reads and writes take a turn of the event loop each.
struct SlowChat(Mutex<Vec<Js>>);

impl Host for SlowChat {
    fn call<'a>(&'a self, op: &'a str, mut args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move {
            tokio::task::yield_now().await;
            match op {
                "decisions.load" => Ok(Js::Arr(self.0.lock().unwrap().clone())),
                _ => {
                    *self.0.lock().unwrap() = items(args.remove(0));
                    Ok(Js::Undef)
                }
            }
        })
    }
}

#[tokio::test]
async fn changes_to_one_chats_decisions_do_not_overlap() {
    let chat = SlowChat(Mutex::default());
    let ctx = Js::obj(vec![("nowMs", Js::Num(0.0)), ("processId", Js::str("slow-chat"))]);
    let args =
        Js::parse(r#"{"question":"Q?","options":[{"label":"A"},{"label":"B"}],"recommended":0}"#)
            .unwrap();
    let ask = || run("request_decision", &args, &ctx, &chat);
    let _ = tokio::join!(ask(), ask(), ask());
    assert_eq!(chat.0.lock().unwrap().len(), 3);
}

#[test]
fn definitions_fill_in_the_repos_a_sandbox_can_add() {
    let options = Js::parse(r#"{"repos":["docs","web"]}"#).unwrap();
    let tool = definitions::definition("add_sandbox_repo", &options).unwrap();
    assert!(tool.prop("description").js_string().ends_with("Repos you can add: docs, web."));
    let repo = tool.prop("parameters").prop("properties").prop("repo");
    assert_eq!(repo.prop("enum"), options.prop("repos"));
    assert!(definitions::definition("nope", &Js::Undef).is_none());
}

#[test]
fn definitions_offer_secrets_only_where_they_are_on() {
    let ask =
        |options: &str| definitions::definition("ask_user", &Js::parse(options).unwrap()).unwrap();
    let properties = |tool: &Js| {
        tool.prop("parameters")
            .prop("properties")
            .prop("questions")
            .prop("items")
            .prop("properties")
    };
    let (off, on) = (ask("{}"), ask(r#"{"sensitive":true}"#));
    for tool in [&off, &on] {
        assert_eq!(tool.prop("sensitive"), Js::Undef);
    }
    assert!(!off.stringify().unwrap().contains("sensitive-input"));
    assert_eq!(properties(&off).prop("sink"), Js::Undef);
    assert!(on.prop("description").js_string().starts_with(&off.prop("description").js_string()));
    assert_eq!(properties(&on).prop("sink").prop("type"), Js::str("string"));
    assert_eq!(
        items(properties(&on).prop("type").prop("enum")).last(),
        Some(&Js::str("sensitive-input"))
    );
}

#[test]
fn a_scripts_description_lists_what_it_can_call() {
    let described = |options: &str| {
        let options = Js::parse(options).unwrap();
        let tool = definitions::definition("run_tool_script", &options).unwrap();
        tool.prop("description").js_string()
    };
    let limits = r#""limits":{"calls":50,"inFlight":4,"depth":3}"#;
    let plain = described(&format!(r#"{{"toolNames":["grep"],{limits}}}"#));
    assert!(plain.contains(
        "Callable: tools.grep, tools.run_tool_script. Limits: 50 tool calls per script, \
         4 in flight, nested run_tool_script up to depth 3. "
    ));
    let listed = described(&format!(
        r#"{{"toolNames":["mcp_list_tools"],"mcpServers":["docs","web"],{limits}}}"#
    ));
    assert!(listed.contains(
        ". MCP servers: docs, web; use tools.mcp_list_tools({ server }) to see their tools. Limits"
    ));
    let called = described(r#"{"toolNames":["mcp_call"],"mcpServers":["docs"]}"#);
    assert!(called.contains("see their tools and tools.mcp_call({ server, tool, args }) to call"));
}

/// Tools that coc runs itself: scripts and MCP servers through JavaScript
/// engines and clients, canvas extensions through its extension hosts, and pull
/// request queries through `server/git`.
const RUN_BY_COC: [&str; 8] = [
    "query_pull_request",
    "run_tool_script",
    "mcp_list_tools",
    "mcp_call",
    "extension_canvas",
    "list_canvas_capabilities",
    "manage_canvas",
    "invoke_canvas_action",
];

#[test]
fn every_defined_tool_runs() {
    let host = GoldenHost { answers: &Js::Null, reads: &[], calls: Mutex::default() };
    let Js::Obj(tools) = Js::parse(include_str!("../src/llm_tools/definitions.json")).unwrap()
    else {
        panic!("definitions.json is an object");
    };
    for (tool, definition) in tools {
        assert!(matches!(definition.prop("parameters"), Js::Obj(_)), "{tool} has parameters");
        // `send_message.projectThread` is another definition of `send_message`.
        let tool = tool.split('.').next().unwrap();
        if RUN_BY_COC.contains(&tool) {
            continue;
        }
        if let Some(Err(err)) = run_ready(tool, &Js::obj(vec![]), &Js::obj(vec![]), &host) {
            assert!(!err.message.starts_with("unknown LLM tool"), "{tool} is not handled");
        }
    }
}
