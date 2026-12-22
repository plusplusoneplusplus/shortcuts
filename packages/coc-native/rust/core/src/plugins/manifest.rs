//! Plugin folders and marketplace catalogs in the formats Claude Code, GitHub
//! Copilot CLI, Codex and the portable Agent Plugins 1.0 spec use. CoC only
//! reads them to list what a plugin contains and where to fetch it; each
//! provider still loads the plugin folder with its own loader.

use std::fs;

use super::{
    is_js_object, is_js_space, js_trim, obj, parse_record, sort_utf16, str_of, truthy, Json,
    PluginError,
};
use crate::forge_skills::node_path;

/// Marketplace file locations, in the order Copilot CLI checks them, then Codex's.
pub const MARKETPLACE_FILES: [&str; 5] = [
    "marketplace.json",
    ".plugin/marketplace.json",
    ".github/plugin/marketplace.json",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
];

/// JSON files [`read_plugin_manifest`] reads. Everything it looks at is at most
/// [`PLUGIN_MAX_DEPTH`] levels deep.
pub const PLUGIN_JSON_FILES: [&str; 8] = [
    "plugin.json",
    ".claude-plugin/plugin.json",
    ".plugin/plugin.json",
    ".github/plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".mcp.json",
    "mcp.json",
    ".github/mcp.json",
];
pub const PLUGIN_MAX_DEPTH: usize = 3;

/// Plugin and marketplace names: what all three providers accept
/// (`/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/i`, no `..`).
pub fn is_valid_plugin_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 || name.contains("..") {
        return false;
    }
    let edge = |b: u8| b.is_ascii_alphanumeric();
    let inner = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-');
    edge(bytes[0])
        && edge(bytes[bytes.len() - 1])
        && bytes[1..bytes.len().saturating_sub(1).max(1)].iter().all(|b| inner(*b))
}

/// [`is_valid_plugin_name`] for any JSON value (only strings can be valid).
pub fn is_valid_plugin_name_value(name: Option<&Json>) -> bool {
    name.and_then(Json::as_str).is_some_and(is_valid_plugin_name)
}

/// Normalize a repo-relative path to forward slashes with no leading `./` or trailing `/`.
pub fn normalize_repo_path(p: &str) -> String {
    p.replace('\\', "/")
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect::<Vec<_>>()
        .join("/")
}

fn owner_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-'
}

fn repo_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')
}

/// `owner/repo` with each part a non-empty run of its characters.
fn split_owner_repo(text: &str) -> Option<(String, String)> {
    let (owner, repo) = text.split_once('/')?;
    (!owner.is_empty()
        && owner.chars().all(owner_char)
        && !repo.is_empty()
        && repo.chars().all(repo_char))
    .then(|| (owner.to_owned(), repo.to_owned()))
}

/// `owner/repo`, `https://github.com/owner/repo(.git)` -> parts; anything else -> `None`.
pub fn parse_github_repo(value: &str) -> Option<(String, String)> {
    let trimmed = js_trim(value);
    let v = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    if let Some(parts) = split_owner_repo(v) {
        return Some(parts);
    }
    let rest = ["https://", "http://", "git@"].iter().find_map(|p| v.strip_prefix(p))?;
    let rest = rest.strip_prefix("github.com")?;
    let rest = rest.strip_prefix('/').or_else(|| rest.strip_prefix(':'))?;
    split_owner_repo(rest.strip_suffix('/').unwrap_or(rest))
}

fn has_dotdot_segment(p: &str) -> bool {
    p.split(['\\', '/']).any(|s| s == "..")
}

fn unsupported(kind: &str) -> Json {
    obj(vec![("kind", Json::Str("unsupported".into())), ("type", Json::Str(kind.into()))])
}

/// Normalize a marketplace entry's `source` (string path or object).
pub fn parse_plugin_source(source: Option<&Json>, plugin_root: &str) -> Json {
    if let Some(Json::Str(source)) = source {
        return parse_string_source(source, plugin_root);
    }
    if !truthy(source) || !is_js_object(source) {
        return unsupported("missing");
    }
    let s = source.expect("checked above");
    let kind = str_of(s.get("source")).unwrap_or_else(|| "unknown".into());
    let reference = str_of(s.get("ref"));
    let sha = str_of(s.get("sha"));
    let sub_path = str_of(s.get("path"));
    if sub_path.as_deref().is_some_and(has_dotdot_segment) {
        return unsupported(&kind);
    }
    if kind == "local" {
        return parse_string_source(&sub_path.unwrap_or_default(), plugin_root);
    }
    let field = match kind.as_str() {
        "github" => "repo",
        "url" | "git-subdir" => "url",
        _ => return unsupported(&kind),
    };
    let Some((owner, repo)) = str_of(s.get(field)).and_then(|v| parse_github_repo(&v)) else {
        return unsupported(&kind);
    };
    let mut entries = vec![
        ("kind", Json::Str("github".into())),
        ("owner", Json::Str(owner)),
        ("repo", Json::Str(repo)),
    ];
    if let Some(reference) = reference {
        entries.push(("ref", Json::Str(reference)));
    }
    if let Some(sha) = sha {
        entries.push(("sha", Json::Str(sha)));
    }
    if let Some(p) = sub_path.map(|p| normalize_repo_path(&p)).filter(|p| !p.is_empty()) {
        entries.push(("path", Json::Str(p)));
    }
    obj(entries)
}

fn parse_string_source(source: &str, plugin_root: &str) -> Json {
    let gh = if source.starts_with('.') || source.starts_with('/') {
        None
    } else {
        parse_github_repo(source)
    };
    if let Some((owner, repo)) = gh {
        return obj(vec![
            ("kind", Json::Str("github".into())),
            ("owner", Json::Str(owner)),
            ("repo", Json::Str(repo)),
        ]);
    }
    let joined = if !plugin_root.is_empty() && !source.starts_with("./") {
        format!("{plugin_root}/{source}")
    } else {
        source.to_owned()
    };
    if has_dotdot_segment(source) {
        return unsupported("path-outside-marketplace");
    }
    obj(vec![("kind", Json::Str("path".into())), ("path", Json::Str(normalize_repo_path(&joined)))])
}

/// `JSON.parse(readFile(file, 'utf8'))` when it is an object, else `None`.
fn read_json(file: &str) -> Option<Json> {
    let bytes = fs::read(file).ok()?;
    parse_record(&String::from_utf8_lossy(&bytes))
}

fn exists(p: &str) -> bool {
    fs::metadata(p).is_ok()
}

struct DirEntry {
    name: String,
    is_file: bool,
    is_dir: bool,
}

/// `readdir(dir, { withFileTypes: true })` (links not followed), `[]` on error.
fn list_dir(dir: &str) -> Vec<DirEntry> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    read.filter_map(Result::ok)
        .map(|e| {
            let kind = e.file_type().ok();
            DirEntry {
                name: e.file_name().to_string_lossy().into_owned(),
                is_file: kind.is_some_and(|k| k.is_file()),
                is_dir: kind.is_some_and(|k| k.is_dir()),
            }
        })
        .collect()
}

fn https_url(url: &str) -> bool {
    url.len() > 8
        && url.is_char_boundary(8)
        && url[..8].eq_ignore_ascii_case("https://")
        && !url[8..].chars().any(is_js_space)
}

/// Display-only fields plugin manifests and marketplace entries share.
fn display_fields(raw: Option<&Json>, out: &mut Vec<(&'static str, Json)>) {
    let get = |key: &str| raw.and_then(|r| r.get(key));
    let author =
        str_of(get("author")).or_else(|| str_of(get("author").and_then(|a| a.get("name"))));
    let homepage = [str_of(get("homepage")), str_of(get("repository"))]
        .into_iter()
        .flatten()
        .find(|u| https_url(u));
    if let Some(v) = str_of(get("displayName")) {
        out.push(("displayName", Json::Str(v)));
    }
    if let Some(v) = author {
        out.push(("author", Json::Str(v)));
    }
    if let Some(v) = homepage {
        out.push(("homepage", Json::Str(v)));
    }
}

/// Find and parse the marketplace file under an extracted marketplace root.
pub fn read_marketplace(root: &str) -> Result<Json, PluginError> {
    for rel in MARKETPLACE_FILES {
        let Some(json) = read_json(&node_path::join(&[root, rel])) else { continue };
        let name = str_of(json.get("name"));
        let Some(name) = name.filter(|n| is_valid_plugin_name(n)) else {
            return Err(PluginError::input(format!("{rel} has no valid \"name\"")));
        };
        let metadata = json.get("metadata").filter(|m| truthy(Some(m)) && is_js_object(Some(m)));
        let plugin_root = normalize_repo_path(
            &str_of(metadata.and_then(|m| m.get("pluginRoot"))).unwrap_or_default(),
        );
        let mut plugins = Vec::new();
        for raw in json.get("plugins").and_then(Json::as_array).unwrap_or_default() {
            if !is_js_object(Some(raw)) || !is_valid_plugin_name_value(raw.get("name")) {
                continue;
            }
            let mut entry = vec![("name", raw.get("name").cloned().expect("validated"))];
            for key in ["description", "version", "category"] {
                if let Some(v) = str_of(raw.get(key)) {
                    entry.push((key, Json::Str(v)));
                }
            }
            display_fields(Some(raw), &mut entry);
            entry.push(("source", parse_plugin_source(raw.get("source"), &plugin_root)));
            plugins.push(obj(entry));
        }
        let description = str_of(json.get("description"))
            .or_else(|| str_of(metadata.and_then(|m| m.get("description"))));
        let mut out = vec![("name", Json::Str(name))];
        if let Some(d) = description {
            out.push(("description", Json::Str(d)));
        }
        out.push(("plugins", Json::Arr(plugins)));
        return Ok(obj(out));
    }
    Err(PluginError::input(format!(
        "No marketplace file found (looked for {})",
        MARKETPLACE_FILES.join(", ")
    )))
}

fn md_names(dir: &str) -> Vec<String> {
    let mut names: Vec<String> = list_dir(dir)
        .into_iter()
        .filter(|d| d.is_file && d.name.ends_with(".md"))
        .map(|d| d.name[..d.name.len() - 3].to_owned())
        .collect();
    sort_utf16(&mut names);
    names
}

fn skill_names(dir: &str) -> Vec<String> {
    let mut names: Vec<String> = list_dir(dir)
        .into_iter()
        .filter(|d| d.is_dir && exists(&node_path::join(&[dir, &d.name, "SKILL.md"])))
        .map(|d| d.name)
        .collect();
    sort_utf16(&mut names);
    names
}

/// `[...new Set(items)]`.
fn unique(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

/// `Object.keys(value)` for an object or array.
fn keys_of(value: &Json) -> Vec<String> {
    match value {
        Json::Obj(entries) => entries.iter().map(|(k, _)| k.clone()).collect(),
        Json::Arr(items) => (0..items.len()).map(|i| i.to_string()).collect(),
        _ => Vec::new(),
    }
}

fn mcp_names(files: &[String], inline: Option<&Json>) -> Vec<String> {
    let mut names = Vec::new();
    for file in files {
        if let Some(servers) = read_json(file).and_then(|j| j.get("mcpServers").cloned()) {
            if truthy(Some(&servers)) {
                names.extend(keys_of(&servers));
            }
        }
    }
    if let Some(inline @ Json::Obj(_)) = inline {
        names.extend(keys_of(inline));
    }
    let mut names = unique(names);
    sort_utf16(&mut names);
    names
}

fn is_agent_plugins_schema(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://agent-plugins.org/schemas/") else { return false };
    let Some(version) = rest.strip_suffix("/plugin.schema.json") else { return false };
    let parts: Vec<&str> = version.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Detect a plugin folder's format and list its components. Fails when the
/// folder holds no manifest and no component at all (not a plugin).
/// `fallback_name` is used when the manifest has no name or one that is no
/// folder name, such as "github/advanced-security".
pub fn read_plugin_manifest(dir: &str, fallback_name: Option<&str>) -> Result<Json, PluginError> {
    let at = |parts: &[&str]| {
        let mut all = vec![dir];
        all.extend_from_slice(parts);
        node_path::join(&all)
    };
    let root = read_json(&at(&["plugin.json"]));
    let claude = read_json(&at(&[".claude-plugin", "plugin.json"]));
    let copilot = read_json(&at(&[".plugin", "plugin.json"]))
        .or_else(|| read_json(&at(&[".github", "plugin", "plugin.json"])));
    let codex = read_json(&at(&[".codex-plugin", "plugin.json"]));

    let schema = root.as_ref().and_then(|r| r.get("$schema")).and_then(Json::as_str);
    let (format, manifest) = if schema.is_some_and(is_agent_plugins_schema) {
        ("agent-plugins", root)
    } else if claude.is_some() {
        ("claude", claude)
    } else if root.is_some() || copilot.is_some() {
        ("copilot", root.or(copilot))
    } else if codex.is_some() {
        ("codex", codex)
    } else {
        ("none", None)
    };
    let field = |key: &str| manifest.as_ref().and_then(|m| m.get(key));

    let mut skills = skill_names(&at(&["skills"]));
    let mut agents: Vec<String> = unique(
        md_names(&at(&["agents"]))
            .into_iter()
            .chain(md_names(&at(&["com.github.copilot", "agents"]))),
    )
    .into_iter()
    .map(|n| n.strip_suffix(".agent").map(str::to_owned).unwrap_or(n))
    .collect();
    sort_utf16(&mut agents);
    let mut commands = unique(
        md_names(&at(&["commands"]))
            .into_iter()
            .chain(md_names(&at(&["com.github.copilot", "commands"]))),
    );
    sort_utf16(&mut commands);
    let mcp_files: Vec<String> =
        [".mcp.json", "mcp.json", ".github/mcp.json"].iter().map(|f| at(&[f])).collect();
    let mcp_servers = mcp_names(&mcp_files, field("mcpServers"));
    let hooks = truthy(field("hooks"))
        || exists(&at(&["hooks", "hooks.json"]))
        || exists(&at(&["hooks.json"]))
        || exists(&at(&["com.github.copilot", "hooks", "hooks.json"]));
    let lsp_servers =
        truthy(field("lspServers")) || exists(&at(&[".lsp.json"])) || exists(&at(&["lsp.json"]));
    let bin = exists(&at(&["bin"]));
    if skills.is_empty() && exists(&at(&["SKILL.md"])) && format != "agent-plugins" {
        skills.push(node_path::basename(dir));
    }

    let has_any = !skills.is_empty()
        || !agents.is_empty()
        || !commands.is_empty()
        || !mcp_servers.is_empty()
        || hooks
        || lsp_servers;
    if format == "none" && !has_any {
        return Err(PluginError::input(
            "Not a plugin: no plugin.json and no skills, agents, commands, hooks or MCP servers",
        ));
    }

    let own = str_of(field("name"));
    let fallback_falsy = fallback_name.is_none_or(str::is_empty);
    let name = match own {
        Some(own) if is_valid_plugin_name(&own) || fallback_falsy => own,
        _ => fallback_name.map(str::to_owned).unwrap_or_else(|| node_path::basename(dir)),
    };
    if !is_valid_plugin_name(&name) {
        return Err(PluginError::input(format!("Invalid plugin name \"{name}\"")));
    }
    let strings = |items: Vec<String>| Json::Arr(items.into_iter().map(Json::Str).collect());
    let mut out = vec![("name", Json::Str(name))];
    for key in ["version", "description"] {
        if let Some(v) = str_of(field(key)) {
            out.push((key, Json::Str(v)));
        }
    }
    display_fields(manifest.as_ref(), &mut out);
    out.push(("format", Json::Str(format.into())));
    out.push((
        "components",
        obj(vec![
            ("skills", strings(skills)),
            ("agents", strings(agents)),
            ("commands", strings(commands)),
            ("mcpServers", strings(mcp_servers)),
            ("hooks", Json::Bool(hooks)),
            ("lspServers", Json::Bool(lsp_servers)),
            ("bin", Json::Bool(bin)),
        ]),
    ));
    // Copilot reads `.claude-plugin/` too; neither CLI reads a Codex-only manifest.
    let providers =
        if format == "codex" { vec![] } else { vec!["claude".to_owned(), "copilot".to_owned()] };
    out.push(("providers", strings(providers)));
    Ok(obj(out))
}

/// Skill folders of plugins that have skills: `<dir>/skills` when it exists,
/// else the plugin folder itself when it holds a `SKILL.md`.
pub fn skill_directories(plugins: &[(String, bool)]) -> Vec<String> {
    let mut dirs = Vec::new();
    for (dir, has_skills) in plugins {
        if !has_skills {
            continue;
        }
        let skills = node_path::join(&[dir, "skills"]);
        if exists(&skills) {
            dirs.push(skills);
        } else if exists(&node_path::join(&[dir, "SKILL.md"])) {
            dirs.push(dir.clone());
        }
    }
    dirs
}
