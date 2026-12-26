//! Replays `fixtures/llm_tools/golden.json` (what coc's TypeScript LLM tools
//! answered, and which host operations they called) against `llm_tools`.

use std::sync::{LazyLock, Mutex};

use coc_native_core::linked_prs::plans::Plan;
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

fn thread_context() -> Js {
    Js::parse(
        r#"{"workspaceId":"group-project","parentProcessId":"project-chat",
            "serverIdentity":"local-identity",
            "can":{"threads":true,"remoteThread":true,"cancel":true,"remoteCancel":true}}"#,
    )
    .unwrap()
}

struct ThreadHost {
    link: Js,
    calls: Mutex<Vec<Js>>,
}

impl ThreadHost {
    fn new(server: &str, project: &str) -> Self {
        Self {
            link: Js::obj(vec![
                ("id", Js::str("rc123abc")),
                ("projectId", Js::str(project)),
                ("serverId", Js::str(server)),
                ("workspaceId", Js::str("thread-workspace")),
                ("processId", Js::str("chat-123")),
                ("state", Js::str("running")),
            ]),
            calls: Mutex::default(),
        }
    }

    fn cancel(&self, thread: &str, workspace: Option<&str>) -> Js {
        let args =
            Js::obj(vec![("thread", Js::str(thread)), ("workspaceId", Js::opt_str(workspace))]);
        run_ready("cancel_thread", &args, &thread_context(), self).unwrap().unwrap()
    }

    fn cancellations(&self) -> Vec<Js> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| {
                ["chats.cancel", "directory.cancelChat"]
                    .contains(&call.prop("op").js_string().as_str())
            })
            .cloned()
            .collect()
    }
}

impl Host for ThreadHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        self.calls
            .lock()
            .unwrap()
            .push(Js::obj(vec![("op", Js::str(op)), ("args", Js::Arr(args.clone()))]));
        let answer = match op {
            "threads.list" => Js::Arr(vec![self.link.clone()]),
            "threads.remote" => {
                let target = &args[1];
                let matches = self.link.prop("serverId") != Js::str("local")
                    && self.link.prop("projectId") == args[0]
                    && ["processId", "serverId", "workspaceId"].iter().all(|field| {
                        target.prop(field) == Js::Undef
                            || target.prop(field) == self.link.prop(field)
                    });
                if matches {
                    self.link.clone()
                } else {
                    Js::Undef
                }
            }
            "chats.find"
                if self.link.prop("serverId") == Js::str("local")
                    && args[0] == self.link.prop("processId") =>
            {
                Js::obj(vec![
                    ("id", self.link.prop("processId")),
                    ("workspaceId", self.link.prop("workspaceId")),
                ])
            }
            "chats.find" => Js::Undef,
            "chats.cancel" | "directory.cancelChat" => Js::obj(vec![
                ("processId", self.link.prop("processId")),
                ("workspaceId", self.link.prop("workspaceId")),
                ("serverIdentity", Js::str("remote-identity")),
                ("cancelled", Js::Bool(true)),
                ("outcome", Js::str("stopped")),
                ("status", Js::str("cancelled")),
            ]),
            _ => panic!("unexpected thread operation: {op}"),
        };
        Box::pin(std::future::ready(Ok(answer)))
    }
}

#[test]
fn cancel_thread_routes_thread_and_chat_ids_to_the_owner_once() {
    for server in ["local", "remote-server"] {
        for thread in ["rc123abc", "chat-123"] {
            let workspace = if server == "local" {
                "thread-workspace"
            } else {
                "remote:remote-server:thread-workspace"
            };
            for requested in [None, Some(workspace)] {
                let host = ThreadHost::new(server, "group-project");
                let result = host.cancel(thread, requested);
                assert_eq!(result.prop("thread"), Js::str("chat-123"), "{result:?}");
                assert_eq!(result.prop("cancelled"), Js::Bool(true), "{result:?}");
                let calls = host.cancellations();
                assert_eq!(calls.len(), 1, "{calls:?}");
                let args = items(calls[0].prop("args"));
                if server == "local" {
                    assert_eq!(calls[0].prop("op"), Js::str("chats.cancel"));
                    assert_eq!(args[0], Js::str("chat-123"));
                    assert_eq!(
                        args[1],
                        if thread == "rc123abc" {
                            Js::str(workspace)
                        } else {
                            Js::opt_str(requested)
                        }
                    );
                } else {
                    assert_eq!(calls[0].prop("op"), Js::str("directory.cancelChat"));
                    for field in ["processId", "serverId", "workspaceId"] {
                        assert_eq!(args[0].prop(field), host.link.prop(field));
                    }
                }
            }
        }
    }
}

#[test]
fn cancel_thread_refuses_unknown_and_other_projects_thread_ids() {
    for server in ["local", "remote-server"] {
        for (project, thread) in [("group-project", "rc000000"), ("group-other", "rc123abc")] {
            let host = ThreadHost::new(server, project);
            let result = host.cancel(thread, None);
            assert!(
                result.prop("error").js_string().contains("does not belong to this project"),
                "{result:?}"
            );
            assert!(result.prop("error").js_string().ends_with("Nothing was stopped."));
            assert!(host.cancellations().is_empty());
        }
    }
}

#[test]
fn cancel_thread_refuses_a_thread_ids_mismatched_workspace() {
    for server in ["local", "remote-server"] {
        let host = ThreadHost::new(server, "group-project");
        let result = host.cancel("rc123abc", Some("wrong-workspace"));
        assert!(result.prop("error").js_string().contains("does not match"), "{result:?}");
        assert!(host.cancellations().is_empty());
    }
}

#[test]
fn cancel_thread_does_not_redirect_a_missing_local_thread_to_a_remote_chat() {
    let answers = Js::parse(
        r#"{
            "threads.list":[{"id":"rc123abc","projectId":"group-project","serverId":"local",
                "workspaceId":"local-workspace","processId":"same-chat-id"}],
            "threads.remote":{"serverId":"remote-server","workspaceId":"remote-workspace",
                "processId":"same-chat-id"},
            "chats.cancel":{"failed":{"message":"Conversation not found","code":"NOT_FOUND"}}
        }"#,
    )
    .unwrap();
    let host = GoldenHost { answers: &answers, reads: &[], calls: Mutex::default() };
    let args = Js::parse(r#"{"thread":"rc123abc"}"#).unwrap();
    let result = run_ready("cancel_thread", &args, &thread_context(), &host).unwrap().unwrap();
    assert_eq!(result.prop("code"), Js::str("NOT_FOUND"));
    let calls = host.calls.into_inner().unwrap();
    assert!(!calls.iter().any(|call| {
        ["threads.remote", "directory.cancelChat"].contains(&call.prop("op").js_string().as_str())
    }));
    let cancels: Vec<_> =
        calls.iter().filter(|call| call.prop("op") == Js::str("chats.cancel")).collect();
    assert_eq!(cancels.len(), 1);
    assert_eq!(
        cancels[0].prop("args"),
        Js::parse(r#"["same-chat-id","local-workspace"]"#).unwrap()
    );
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
        // The plan of a question, which coc then carried out.
        let op = if tool == "ask_user" { "askUser.plan" } else { &tool };
        let result =
            run_ready(op, &case.prop("args"), &ctx, &host).expect("golden hosts answer at once");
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

#[test]
fn a_chat_can_search_its_own_earlier_messages() {
    let search = |args: &str, ctx: &str, found: &str| {
        let answers = Js::parse(&format!(r#"{{"chats.search":{found}}}"#)).unwrap();
        let host = GoldenHost { answers: &answers, reads: &[], calls: Mutex::default() };
        let (args, ctx) = (Js::parse(args).unwrap(), Js::parse(ctx).unwrap());
        let result = run_ready("search_conversations", &args, &ctx, &host).unwrap().unwrap();
        (result, host.calls.into_inner().unwrap())
    };
    let chat = r#"{"workspaceId":"ws","currentProcessId":"me","can":{"search":true}}"#;
    let hit = r#"{"results":[{"processId":"me","turnIndex":7,"role":"assistant",
        "timestamp":"2026-01-02","snippet":"Use <mark>Oslo</mark>"}],"total":1}"#;

    let (result, calls) =
        search(r#"{"query":" oslo ","in_this_chat":true,"workspaceId":"other"}"#, chat, hit);
    assert_eq!(
        canonical(&Js::Arr(calls)),
        canonical(
            &Js::parse(
                r#"[{"op":"chats.search","args":[" oslo ",{"limit":10,"offset":0,"earlierIn":"me"}]}]"#
            )
            .unwrap()
        )
    );
    assert_eq!(result.prop("processId"), Js::str("me"));
    let row =
        r#"[{"turnIndex":7,"role":"assistant","timestamp":"2026-01-02","snippet":"Use Oslo"}]"#;
    assert_eq!(canonical(&result.prop("results")), canonical(&Js::parse(row).unwrap()));

    let (none, _) =
        search(r#"{"query":"x","in_this_chat":true}"#, chat, r#"{"results":[],"total":0}"#);
    assert!(none.prop("message").js_string().contains("joined by OR"), "{none:?}");
    for args in [r#"{"in_this_chat":true}"#, r#"{"in_this_chat":true,"query":"x","title":"t"}"#] {
        let (refused, calls) = search(args, chat, hit);
        assert_eq!(refused.prop("code"), Js::str("invalid"));
        assert!(calls.is_empty());
    }
    let nameless = r#"{"can":{"search":true}}"#;
    let (refused, _) = search(r#"{"query":"x","in_this_chat":true}"#, nameless, hit);
    assert_eq!(refused.prop("code"), Js::str("unavailable"));
    // Without it, the chat's own messages stay out of the results.
    let (others, _) = search(r#"{"query":"oslo"}"#, chat, hit);
    assert_eq!(others.prop("results"), Js::Arr(vec![]));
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

/// A project chat's cards, and the plans that were started.
#[derive(Default)]
struct PlanChat {
    cards: Mutex<Vec<Js>>,
    started: Mutex<Vec<Vec<Js>>>,
    /// Why a started plan can't be stored.
    refuses: Mutex<Option<&'static str>>,
}

impl Host for PlanChat {
    fn call<'a>(&'a self, op: &'a str, mut args: Vec<Js>) -> HostFuture<'a> {
        let answer = match op {
            "decisions.load" => Ok(Js::Arr(self.cards.lock().unwrap().clone())),
            "decisions.save" => {
                *self.cards.lock().unwrap() = items(args.remove(0));
                Ok(Js::Undef)
            }
            "linkedPlans.repo" => {
                assert_eq!(args, [Js::str("group-a"), Js::Undef]);
                Ok(Js::parse(r#"{"repoUrl":"https://github.com/acme/app","mainBranch":"trunk"}"#)
                    .unwrap())
            }
            "linkedPlans.add" => match *self.refuses.lock().unwrap() {
                Some(why) => Err(ToolError::new(why)),
                None => {
                    self.started.lock().unwrap().push(args);
                    Ok(Js::Undef)
                }
            },
            _ => panic!("{op}"),
        };
        Box::pin(std::future::ready(answer))
    }
}

impl PlanChat {
    fn run(&self, tool: &str, args: &str) -> Result<Js, String> {
        let ctx = r#"{"nowMs":0,"processId":"project-chat","projectId":"group-a"}"#;
        let (args, ctx) = (Js::parse(args).unwrap(), Js::parse(ctx).unwrap());
        run_ready(tool, &args, &ctx, self).unwrap().map_err(|error| error.message)
    }

    /// Proposes two parts, the second on the first; the card's id.
    fn propose(&self) -> String {
        let args = r#"{"title":" Export ","parts":[{"title":"Schema","brief":"Do the schema"},
            {"title":"Screen","brief":"Do the screen","builds_on":1}]}"#;
        let posted = self.run("propose_linked_pull_requests", args).unwrap();
        assert_eq!(
            posted.prop("question"),
            Js::str("Build \"Export\" in app as 2 linked pull requests?")
        );
        let shown = posted.prop("options").prop("0").prop("consequence").js_string();
        assert!(shown.starts_with("1. Schema\n2. Screen (builds on 1)\n"), "{shown}");
        assert!(shown.contains("into trunk"), "{shown}");
        posted.prop("decision_id").js_string()
    }
}

#[test]
fn proposed_linked_pull_requests_start_only_when_the_user_taps_start() {
    let chat = PlanChat::default();
    let (first, second) = (chat.propose(), chat.propose());
    let tap = |id: &str, option: u8| {
        chat.run("decisions.answer", &format!(r#"{{"id":"{id}","chosen":{option}}}"#))
    };
    tap(&second, 1).unwrap();
    let by_words =
        chat.run("close_decision", &format!(r#"{{"decision_id":"{first}","chose":0}}"#)).unwrap();
    assert_eq!(by_words.prop("error"), Js::str("Only the user can start this, on the card"));
    assert!(chat.started.lock().unwrap().is_empty());

    // The card stays when the plan can't be stored.
    *chat.refuses.lock().unwrap() = Some("it is off");
    assert_eq!(tap(&first, 0), Err("it is off".into()));
    *chat.refuses.lock().unwrap() = None;
    assert!(tap(&first, 0).unwrap().js_string().ends_with("pull requests? → Start"));
    assert!(tap(&first, 0).is_err(), "it is answered");

    let started = chat.started.lock().unwrap();
    let [started] = &started[..] else { panic!("{started:?}") };
    assert_eq!(started[0], Js::str("group-a"));
    let plan: Plan = serde_json::from_str(&started[1].to_json()).unwrap();
    assert_eq!((plan.title.as_str(), plan.main_branch.as_str()), ("Export", "trunk"));
    let parts: Vec<_> =
        plan.parts.iter().map(|p| (&*p.id, &*p.brief, p.builds_on.as_deref())).collect();
    assert_eq!(parts, [("1", "Do the schema", None), ("2", "Do the screen", Some("1"))]);
}

#[test]
fn a_proposal_that_does_not_hold_posts_no_card() {
    let chat = PlanChat::default();
    let part = |more: &str| format!(r#"{{"title":"T","brief":"B"{more}}}"#);
    let (plain, circular) = (part(""), part(r#","builds_on":2"#));
    for (args, why) in [
        (format!(r#"{{"parts":[{plain},{plain}]}}"#), "title is required"),
        (format!(r#"{{"title":"T","parts":[{plain}]}}"#), "Give two parts or more"),
        (r#"{"title":"T"}"#.into(), "Give two parts or more"),
        (format!(r#"{{"title":"T","parts":[{plain},{{"title":"T"}}]}}"#), "Part 2 has no brief"),
        (format!(r#"{{"title":"T","parts":[{plain},{{"brief":"B"}}]}}"#), "Part 2 has no title"),
        (format!(r#"{{"title":"T","parts":[{plain},{circular}]}}"#), "not an earlier part"),
    ] {
        let refused = chat.run("propose_linked_pull_requests", &args).unwrap();
        let error = refused.prop("error").js_string();
        assert!(error.contains(why), "{args}: {error}");
    }
    assert!(chat.cards.lock().unwrap().is_empty());
}

#[test]
fn project_threads_lists_a_remote_thread() {
    let answers = Js::parse(
        r#"{"chats.children":[],"threads.list":[{"id":"link","title":"Tree words",
        "state":"started","serverId":"far","sandboxId":"s1","processId":"remote-chat"}]}"#,
    )
    .unwrap();
    let host = GoldenHost { answers: &answers, reads: &[], calls: Mutex::default() };
    let ctx = Js::parse(r#"{"projectId":"group-app","orchestratorProcessId":"orch"}"#).unwrap();
    let result = run_ready("project_threads", &Js::obj(vec![]), &ctx, &host).unwrap().unwrap();
    let threads = result.prop("threads");
    let row = &items(threads)[0];
    assert_eq!(row.prop("title"), Js::str("Tree words"));
    assert_eq!(row.prop("server"), Js::str("far"));
    assert_eq!(row.prop("processId"), Js::str("remote-chat"));
}

#[test]
fn descriptions_direct_project_thread_title_queries_to_the_cross_server_list() {
    let description =
        |name| definitions::definition(name, &Js::Undef).unwrap().prop("description").js_string();
    let threads = description("project_threads");
    assert!(threads.contains("thread by title") && threads.contains("on other servers"));
    let search = description("search_conversations");
    assert!(search.contains("use project_threads first"));
    assert!(search.contains("default title lookup cover this server's chats only"));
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

/// Tools that coc or coc-server runs itself: the app of a chat, scripts and MCP servers through JavaScript
/// engines and clients, canvas extensions through its extension hosts, and pull
/// request queries through `server/git`.
const RUN_BY_COC: [&str; 9] = [
    "app_preview",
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

#[test]
fn a_conversation_that_is_not_here_is_said_so() {
    let get = |args: &str, answers: &str| {
        let answers = Js::parse(answers).unwrap();
        let host = GoldenHost { answers: &answers, reads: &[], calls: Mutex::default() };
        let ctx = Js::parse(r#"{"can":{"process":true,"turns":true}}"#).unwrap();
        let args = Js::parse(args).unwrap();
        run_ready("get_conversation", &args, &ctx, &host).unwrap().unwrap()
    };
    let note = |result: &Js| result.prop("note").js_string();

    let missing = get(r#"{"processId":"nope"}"#, r#"{"chats.turns":[]}"#);
    assert!(note(&missing).starts_with("No conversation with this id on this server."));
    assert_eq!(missing.prop("totalTurns"), Js::Num(0.0));

    let empty = get(r#"{"processId":"c1"}"#, r#"{"chats.process":{"title":"T"},"chats.turns":[]}"#);
    assert_eq!(empty.prop("note"), Js::Undef);
    assert_eq!(empty.prop("title"), Js::str("T"));

    let plain = get(r#"{"processId":"nope","workspaceId":"sandbox-1"}"#, r#"{"chats.turns":[]}"#);
    assert!(note(&plain).contains("workspaceId is not a remote key"));

    let unnamed = get(r#"{}"#, r#"{"chats.turns":[]}"#);
    assert_eq!(unnamed.prop("note"), Js::Undef);
    assert_eq!(unnamed.prop("totalTurns"), Js::Num(0.0));
}
