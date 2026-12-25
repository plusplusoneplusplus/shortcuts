//! What the model reads about each tool: `definitions.json`, with the parts
//! that depend on the turn filled in from `options`.

use std::sync::LazyLock;

use crate::ralph::json::Js;

static DEFINITIONS: LazyLock<Js> = LazyLock::new(|| {
    Js::parse(include_str!("definitions.json")).expect("definitions.json is valid")
});

/// `{ description?, parameters }` of a tool; `None` when there is none.
///
/// `add_sandbox_repo` takes `options.repos`, the names it may add; `ask_user`
/// offers `sensitive-input` questions with `options.sensitive`;
/// `send_message` is a project thread's with `options.projectThread`, and
/// `set_thread_resolved` the thread's own with `options.ownThread`;
/// `run_tool_script` lists `options.toolNames` and `options.mcpServers` and
/// names `options.limits` (`calls`, `inFlight`, `depth`). `options.withoutIntl`
/// says that its engine has no `Intl`.
pub fn definition(tool: &str, options: &Js) -> Option<Js> {
    let tool = match tool {
        "send_message" if options.prop("projectThread").truthy() => "send_message.projectThread",
        "set_thread_resolved" if options.prop("ownThread").truthy() => {
            "set_thread_resolved.ownThread"
        }
        tool => tool,
    };
    if tool == "browser" {
        let constants = &crate::shared_helpers::data()["constants"];
        return Some(Js::obj(vec![
            ("description", Js::from_value(&constants["BROWSER_TOOL_DESCRIPTION"])),
            ("parameters", Js::from_value(&constants["BROWSER_TOOL_PARAMETERS"])),
        ]));
    }
    let mut definition = DEFINITIONS.get(tool)?.clone();
    if tool == "run_tool_script" {
        let description = script_description(&definition.prop("description").js_string(), options);
        definition.set("description", Js::Str(description));
    }
    if tool == "add_sandbox_repo" {
        let repos = options.prop("repos");
        let names = match &repos {
            Js::Arr(names) => names.iter().map(Js::js_string).collect::<Vec<_>>().join(", "),
            _ => String::new(),
        };
        let description = definition.prop("description").js_string().replace("{repos}", &names);
        definition.set("description", Js::Str(description));
        set_at(&mut definition, &["parameters", "properties", "repo", "enum"], repos);
    }
    if tool == "ask_user" {
        let extra = definition.prop("sensitive");
        definition.remove("sensitive");
        if options.prop("sensitive").truthy() {
            let description =
                definition.prop("description").js_string() + &extra.prop("description").js_string();
            definition.set("description", Js::Str(description));
            for (key, value) in extra.prop("questionProperties").spread_entries() {
                let path =
                    ["parameters", "properties", "questions", "items", "properties", key.as_str()];
                set_at(&mut definition, &path, value);
            }
        }
    }
    Some(definition)
}

/// What a script may call, and how much of it.
fn script_description(template: &str, options: &Js) -> String {
    let names = |key: &str| match options.prop(key) {
        Js::Arr(names) => names.iter().map(Js::js_string).collect(),
        _ => Vec::new(),
    };
    let (mut tools, servers): (Vec<String>, Vec<String>) =
        (names("toolNames"), names("mcpServers"));
    let call = if tools.iter().any(|name| name == "mcp_call") {
        " and tools.mcp_call({ server, tool, args }) to call one (resolves to its text, parsed as JSON when possible)"
    } else {
        ""
    };
    let mcp = if servers.is_empty() {
        String::new()
    } else {
        let servers = servers.join(", ");
        format!("MCP servers: {servers}; use tools.mcp_list_tools({{ server }}) to see their tools{call}. ")
    };
    tools.push("run_tool_script".into());
    let callable: Vec<String> = tools.iter().map(|name| format!("tools.{name}")).collect();
    let limit = |key: &str| options.prop("limits").prop(key).js_string();
    let missing = if options.prop("withoutIntl").truthy() {
        "process, timers or Intl (toLocaleString ignores locales)"
    } else {
        "process or timers"
    };
    template
        .replace("{missing}", missing)
        .replace("{calls}", &limit("calls"))
        .replace("{inFlight}", &limit("inFlight"))
        .replace("{depth}", &limit("depth"))
        .replace("{mcp}", &mcp)
        .replace("{callable}", &callable.join(", "))
}

/// `value[path[0]][path[1]]… = new`.
fn set_at(value: &mut Js, path: &[&str], new: Js) {
    let Some((key, rest)) = path.split_first() else { return };
    if rest.is_empty() {
        value.set(key, new);
    } else if let Js::Obj(entries) = value {
        if let Some((_, child)) = entries.iter_mut().find(|(k, _)| k == key) {
            set_at(child, rest, new);
        }
    }
}
