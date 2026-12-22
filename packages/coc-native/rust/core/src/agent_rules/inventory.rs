//! The tools a turn's agent really had, as stored and shown: descriptors only,
//! within fixed limits, so a provider's catalog can never carry secrets or
//! grow without bound.

use std::collections::HashSet;

use super::{head, list, text};
use crate::claude::options::COC_LLM_TOOLS_MCP_SERVER_NAME;
use crate::devtunnel::js::utf16_len;
use crate::ralph::json::Js;

const SOURCES: [&str; 3] = ["builtin", "coc", "mcp"];
const MAX_TOOLS: usize = 512;
const MAX_BYTES: usize = 1024 * 1024;
const MAX_SCHEMA_BYTES: usize = 64 * 1024;
const MAX_SCHEMA_NODES: usize = 10_000;
const MAX_SCHEMA_DEPTH: usize = 32;
const MAX_NAME: usize = 512;
const MAX_DESCRIPTION: usize = 16_384;
const TRUNCATED: &str = "Some descriptors were omitted or truncated by inventory safety limits.";

fn schema_is_safe(value: &Js, nodes: &mut usize, depth: usize) -> bool {
    *nodes += 1;
    if *nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH {
        return false;
    }
    match value {
        Js::Str(text) => utf16_len(text) <= MAX_SCHEMA_BYTES,
        Js::Arr(items) => {
            items.len() <= MAX_SCHEMA_NODES
                && items.iter().all(|item| schema_is_safe(item, nodes, depth + 1))
        }
        Js::Obj(entries) => entries.iter().all(|(key, value)| {
            !matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                && utf16_len(key) <= MAX_SCHEMA_BYTES
                && schema_is_safe(value, nodes, depth + 1)
        }),
        _ => true,
    }
}

fn name(value: &Js) -> Option<Js> {
    text(value)
        .is_some_and(|name| !name.is_empty() && utf16_len(name) <= MAX_NAME)
        .then(|| value.clone())
}

/// One descriptor with only the known fields, and whether its description was
/// cut. `None` for one that is not valid.
fn descriptor(raw: &Js, source: &str) -> Option<(Js, bool)> {
    let mut cut = false;
    let mut entries = vec![("name", name(&raw.prop("name"))?), ("source", Js::str(source))];
    if source == "mcp" {
        entries.push(("serverName", name(&raw.prop("serverName"))?));
    }
    match raw.prop("description") {
        Js::Undef => {}
        Js::Str(description) => {
            let kept = head(&description, MAX_DESCRIPTION);
            cut = kept.len() != description.len();
            entries.push(("description", Js::str(kept)));
        }
        _ => return None,
    }
    match raw.prop("inputSchema") {
        Js::Undef => {}
        schema @ (Js::Bool(_) | Js::Obj(_)) => {
            if !schema_is_safe(&schema, &mut 0, 0) || schema.to_json().len() > MAX_SCHEMA_BYTES {
                return None;
            }
            entries.push(("inputSchema", schema));
        }
        _ => return None,
    }
    Some((Js::obj(entries), cut))
}

fn category(source: &str, status: &str, reason: Option<&str>) -> Js {
    let mut entries = vec![("source", Js::str(source)), ("status", Js::str(status))];
    entries.extend(reason.map(|reason| ("reason", Js::str(reason))));
    Js::obj(entries)
}

/// The inventory of `tools`. A source that lost a tool or part of one is
/// marked partial.
pub fn create(provider: &Js, captured_at: &Js, tools: &[Js], categories: &Js) -> Js {
    let mut categories: Vec<Js> = list(categories)
        .iter()
        .map(|c| {
            let mut entries = vec![("source", c.prop("source")), ("status", c.prop("status"))];
            if c.prop("reason").truthy() {
                entries.push(("reason", c.prop("reason")));
            }
            Js::obj(entries)
        })
        .collect();
    let inventory = |tools: Vec<Js>, categories: Vec<Js>, truncated: bool| {
        Js::obj(vec![
            ("version", Js::Num(1.0)),
            ("provider", provider.clone()),
            ("capturedAt", captured_at.clone()),
            ("tools", Js::Arr(tools)),
            ("categories", Js::Arr(categories)),
            ("truncated", Js::Bool(truncated)),
        ])
    };
    // Room for the list's commas and for categories turning partial.
    let mut bytes =
        inventory(Vec::new(), categories.clone(), false).stringify().map_or(0, |s| s.len())
            + MAX_TOOLS
            + 1024;
    let mut kept = Vec::new();
    let mut truncated = false;
    for raw in tools {
        let source = raw.prop("source");
        let mut partial = true;
        if let Some(known) = SOURCES.into_iter().find(|s| text(&source) == Some(s)) {
            if name(&raw.prop("name")).is_some() && kept.len() < MAX_TOOLS {
                if let Some((tool, cut)) = descriptor(raw, known) {
                    let size = tool.to_json().len();
                    partial = cut;
                    if bytes + size > MAX_BYTES {
                        partial = true;
                    } else {
                        kept.push(tool);
                        bytes += size;
                    }
                }
            }
        }
        if partial {
            truncated = true;
            if let Some(category) = categories.iter_mut().find(|c| c.prop("source") == source) {
                if text(&category.prop("status")) != Some("unavailable") {
                    category.set("status", Js::str("partial"));
                    category.set("reason", Js::str(TRUNCATED));
                }
            }
        }
    }
    inventory(kept, categories, truncated)
}

pub fn unavailable(provider: &Js, captured_at: &Js) -> Js {
    let reason = Some("The provider could not report its initialized runtime catalog.");
    let categories = SOURCES.map(|source| category(source, "unavailable", reason));
    create(provider, captured_at, &[], &Js::Arr(categories.into()))
}

/// Claude's inventory, from the running turn's `system`/`init` frame. It names
/// tools only, so CoC's own (`cocTools`) bring their descriptions.
pub fn claude(args: &Js) -> Js {
    let provider = Js::str("claude");
    let captured_at = args.prop("capturedAt");
    let Js::Arr(names) = args.prop("tools") else {
        return unavailable(&provider, &captured_at);
    };
    let mut servers: Vec<String> = list(&args.prop("mcpServers"))
        .iter()
        .filter_map(|server| {
            text(&server.prop("name")).filter(|n| !n.is_empty()).map(str::to_owned)
        })
        .collect();
    // Longest first: a server name can start with another one's.
    servers.sort_by_key(|name| std::cmp::Reverse(utf16_len(name)));
    let coc_tools = list(&args.prop("cocTools"));
    let coc_names: HashSet<&str> = coc_tools
        .iter()
        .filter_map(|t| match t.get("name") {
            Some(Js::Str(name)) => Some(name.as_str()),
            _ => None,
        })
        .collect();
    let mut confirmed = HashSet::new();
    let mut seen = HashSet::new();
    let mut tools = Vec::new();
    let mut malformed = false;
    for name in &names {
        let Some(name) = text(name).filter(|name| !name.is_empty()) else {
            malformed = true;
            continue;
        };
        if !seen.insert(name) {
            continue;
        }
        let Some(rest) = name.strip_prefix("mcp__") else {
            tools.push(Js::obj(vec![("name", Js::str(name)), ("source", Js::str("builtin"))]));
            continue;
        };
        let owner = servers.iter().find_map(|server| {
            rest.strip_prefix(server.as_str())?.strip_prefix("__").map(|bare| (server, bare))
        });
        let Some((server, bare)) = owner else {
            malformed = true;
            continue;
        };
        if server == COC_LLM_TOOLS_MCP_SERVER_NAME && coc_names.contains(bare) {
            confirmed.insert(bare);
            // The last definition of a name wins.
            let tool = coc_tools.iter().rfind(|t| text(&t.prop("name")) == Some(bare)).unwrap();
            tools.push(tool.spread(vec![("source", Js::str("coc"))]));
        } else {
            tools.push(Js::obj(vec![
                ("name", Js::str(name)),
                ("source", Js::str("mcp")),
                ("serverName", Js::str(server.as_str())),
            ]));
        }
    }
    let coc = if !malformed && confirmed.len() == coc_names.len() {
        category("coc", "complete", None)
    } else {
        category(
            "coc",
            "partial",
            Some("Some CoC bridge tools could not be confirmed in the startup catalog."),
        )
    };
    let categories = Js::Arr(vec![
        category("builtin", "partial", Some("Claude reports startup tool names without descriptions or input schemas.")),
        coc,
        category("mcp", "partial", Some("Claude startup discovery may omit deferred or disconnected MCP tools and does not report their descriptions or input schemas.")),
    ]);
    create(&provider, &captured_at, &tools, &categories)
}

/// Copilot's inventory, from the session's tool metadata. CoC's tools arrive
/// through its MCP server and are listed by their own names.
pub fn copilot(args: &Js) -> Js {
    let provider = Js::str("copilot");
    let captured_at = args.prop("capturedAt");
    let Js::Arr(metadata) = args.prop("tools") else {
        return unavailable(&provider, &captured_at);
    };
    let tools: Vec<Js> = metadata
        .iter()
        .map(|tool| {
            let server = tool.prop("mcpServerName");
            let is_coc = text(&server) == Some(COC_LLM_TOOLS_MCP_SERVER_NAME);
            let bare = tool.prop("mcpToolName");
            let name = if is_coc && bare.truthy() { bare } else { tool.prop("name") };
            let source = match (is_coc, server.truthy()) {
                (true, _) => "coc",
                (_, true) => "mcp",
                _ => "builtin",
            };
            Js::obj(vec![
                ("name", name),
                ("source", Js::str(source)),
                ("serverName", if source == "mcp" { server } else { Js::Undef }),
                ("description", tool.prop("description")),
                ("inputSchema", tool.prop("input_schema")),
            ])
        })
        .collect();
    let categories = Js::Arr(vec![
        category("builtin", "complete", None),
        category("coc", "complete", None),
        // Metadata lists callable tools, not whether every server finished.
        category("mcp", "partial", Some("Initialized MCP tools are shown; the runtime does not confirm discovery completeness.")),
    ]);
    create(&provider, &captured_at, &tools, &categories)
}
