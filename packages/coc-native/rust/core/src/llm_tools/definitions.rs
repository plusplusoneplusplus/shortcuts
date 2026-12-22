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
/// `send_message` is a project thread's with `options.projectThread`. The three
/// server tools have no description here: coc's `server/servers` words it for
/// them and for its MCP server.
pub fn definition(tool: &str, options: &Js) -> Option<Js> {
    let in_thread = tool == "send_message" && options.prop("projectThread").truthy();
    let tool = if in_thread { "send_message.projectThread" } else { tool };
    let mut definition = DEFINITIONS.get(tool)?.clone();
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
