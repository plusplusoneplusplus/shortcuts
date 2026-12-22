//! `plugins/state.json`: marketplaces, installed-plugin records, where each
//! plugin is on, and settings. Read tolerantly (anything unreadable is the
//! empty state), written as `JSON.stringify(state, null, 2)` through a temp
//! file and a rename. Records keep the key order the TypeScript built.

use std::fs;

use super::manifest::{is_valid_plugin_name, PLUGIN_JSON_FILES, PLUGIN_MAX_DEPTH};
use super::spec::{adds_risk, GLOBAL_SKILLS_PLUGIN_ID};
use super::{
    defined, delete_key, get_mut, is_js_object, js_string, obj, set_key, truthy, Json, PluginError,
};
use crate::forge_skills::node_fs::node_error;
use crate::forge_skills::node_path;
use crate::notes_sync::reconcile::stringify_pretty;

fn empty_object() -> Json {
    Json::Obj(Vec::new())
}

pub fn empty_state() -> Json {
    obj(vec![
        ("version", Json::Num(1.0)),
        ("marketplaces", Json::Arr(Vec::new())),
        ("plugins", Json::Arr(Vec::new())),
        (
            "enablement",
            obj(vec![
                ("global", empty_object()),
                ("projects", empty_object()),
                ("chats", empty_object()),
            ]),
        ),
        ("settings", obj(vec![("autoUpdate", Json::Bool(false))])),
    ])
}

/// The state with every part a reader relies on present.
pub fn normalize_state(raw: Option<&Json>) -> Json {
    let mut s = empty_state();
    let Some(r) = raw.filter(|r| is_js_object(Some(r))) else { return s };
    for key in ["marketplaces", "plugins"] {
        if let Some(list @ Json::Arr(_)) = r.get(key) {
            set_key(&mut s, key, list.clone());
        }
    }
    if let Some(e) = r.get("enablement").filter(|e| truthy(Some(e)) && is_js_object(Some(e))) {
        let enablement = get_mut(&mut s, "enablement").expect("empty state has enablement");
        for key in ["global", "projects", "chats"] {
            if let Some(v) = defined(e.get(key)) {
                set_key(enablement, key, v.clone());
            }
        }
    }
    if let Some(auto @ Json::Bool(_)) =
        r.get("settings").filter(|v| truthy(Some(v))).and_then(|v| v.get("autoUpdate"))
    {
        set_key(
            get_mut(&mut s, "settings").expect("empty state has settings"),
            "autoUpdate",
            auto.clone(),
        );
    }
    s
}

fn state_path(root: &str) -> String {
    node_path::join(&[root, "state.json"])
}

/// `<root>/state.json`, normalized; the empty state when it is missing or unreadable.
pub fn read_state(root: &str) -> Json {
    let parsed = fs::read(state_path(root))
        .ok()
        .and_then(|bytes| Json::parse(&String::from_utf8_lossy(&bytes)));
    normalize_state(parsed.as_ref())
}

/// Write the state through `<state.json>.<pid>.<uuid>.tmp` and a rename.
pub fn write_state(root: &str, state: &Json) -> Result<(), String> {
    fs::create_dir_all(root).map_err(|e| node_error(&e, "mkdir", Some(root), None))?;
    let target = state_path(root);
    let tmp = format!("{target}.{}.{}.tmp", std::process::id(), uuid::Uuid::new_v4());
    fs::write(&tmp, stringify_pretty(state))
        .map_err(|e| node_error(&e, "open", Some(&tmp), None))?;
    fs::rename(&tmp, &target).map_err(|e| node_error(&e, "rename", Some(&tmp), Some(&target)))
}

// ---------------------------------------------------------------------------
// Enablement
// ---------------------------------------------------------------------------

/// Whether a plugin is on for a chat: chat beats project beats global; default on.
pub fn is_enabled(
    enablement: &Json,
    id: &str,
    project_id: Option<&str>,
    chat_id: Option<&str>,
) -> bool {
    let scoped = |scope: &str, key: Option<&str>| {
        key.filter(|k| !k.is_empty())
            .and_then(|k| enablement.get(scope).and_then(|m| m.get(k)))
            .and_then(|m| m.get(id))
    };
    if let Some(chat) = scoped("chats", chat_id) {
        return truthy(Some(chat));
    }
    if let Some(project) = scoped("projects", project_id) {
        return truthy(Some(project));
    }
    defined(enablement.get("global").and_then(|g| g.get(id))).is_none_or(|v| truthy(Some(v)))
}

/// Turn a plugin on or off at a scope (`global`, `project`, `chat`); `None`
/// removes the override. `installed` says whether `id` has an install record.
pub fn set_enabled(
    enablement: &mut Json,
    id: &str,
    scope: &str,
    enabled: Option<bool>,
    key: Option<&str>,
    installed: bool,
    allow_uninstalled: bool,
) -> Result<(), PluginError> {
    if id != GLOBAL_SKILLS_PLUGIN_ID && !installed && !(allow_uninstalled && scope != "global") {
        return Err(PluginError::not_found(&format!("Plugin {id}")));
    }
    let apply = |map: &mut Json| match enabled {
        None => delete_key(map, id),
        Some(on) => set_key(map, id, Json::Bool(on)),
    };
    if scope == "global" {
        if !enablement.get("global").is_some_and(Json::is_object) {
            set_key(enablement, "global", empty_object());
        }
        apply(get_mut(enablement, "global").expect("set above"));
        return Ok(());
    }
    let Some(key) = key.filter(|k| !k.is_empty()) else {
        return Err(PluginError::input(format!("A {scope} id is required")));
    };
    let all_key = if scope == "project" { "projects" } else { "chats" };
    if !enablement.get(all_key).is_some_and(Json::is_object) {
        set_key(enablement, all_key, empty_object());
    }
    let all = get_mut(enablement, all_key).expect("set above");
    if !all.get(key).is_some_and(Json::is_object) {
        set_key(all, key, empty_object());
    }
    let map = get_mut(all, key).expect("set above");
    apply(map);
    if matches!(map, Json::Obj(entries) if entries.is_empty()) {
        delete_key(all, key);
    }
    Ok(())
}

/// Drop every enablement override for a removed plugin, and project or chat
/// maps left empty.
pub fn drop_plugin(enablement: &mut Json, id: &str) {
    if let Some(global) = get_mut(enablement, "global") {
        delete_key(global, id);
    }
    for all_key in ["projects", "chats"] {
        let Some(Json::Obj(entries)) = get_mut(enablement, all_key) else { continue };
        for (_, map) in entries.iter_mut() {
            delete_key(map, id);
        }
        entries.retain(|(_, map)| match map {
            Json::Obj(e) => !e.is_empty(),
            Json::Arr(a) => !a.is_empty(),
            Json::Str(s) => !s.is_empty(),
            _ => false,
        });
    }
}

// ---------------------------------------------------------------------------
// Catalog and records
// ---------------------------------------------------------------------------

fn list<'a>(state: &'a Json, key: &str) -> &'a [Json] {
    state.get(key).and_then(Json::as_array).unwrap_or_default()
}

fn name_of(value: &Json) -> String {
    js_string(value.get("name"))
}

/// Catalog entries of one or every marketplace, each with `marketplace`,
/// `id`, `installed` and `supported`.
pub fn browse(state: &Json, marketplace: Option<&str>) -> Result<Json, PluginError> {
    let only = marketplace.filter(|m| !m.is_empty());
    let markets: Vec<&Json> = list(state, "marketplaces")
        .iter()
        .filter(|m| only.is_none_or(|name| m.get("name").and_then(Json::as_str) == Some(name)))
        .collect();
    if let Some(name) = only {
        if markets.is_empty() {
            return Err(PluginError::not_found(&format!("Marketplace \"{name}\"")));
        }
    }
    let installed: Vec<String> =
        list(state, "plugins").iter().map(|p| js_string(p.get("id"))).collect();
    let mut out = Vec::new();
    for m in markets {
        let market_name = name_of(m);
        for e in m.get("catalog").and_then(Json::as_array).unwrap_or_default() {
            let id = format!("{}@{market_name}", name_of(e));
            let mut entry = if e.is_object() { e.clone() } else { empty_object() };
            let supported = e.get("source").and_then(|s| s.get("kind")).and_then(Json::as_str)
                != Some("unsupported");
            set_key(&mut entry, "marketplace", m.get("name").cloned().unwrap_or(Json::Null));
            set_key(&mut entry, "installed", Json::Bool(installed.contains(&id)));
            set_key(&mut entry, "id", Json::Str(id));
            // `{ ...e, marketplace, id, installed, supported }`: a key `e`
            // already had keeps its place, new ones follow in that order.
            reorder_new_keys(&mut entry, e, &["marketplace", "id", "installed"]);
            set_key(&mut entry, "supported", Json::Bool(supported));
            out.push(entry);
        }
    }
    Ok(Json::Arr(out))
}

/// Put the keys in `order` that `original` lacked at the end, in that order.
fn reorder_new_keys(entry: &mut Json, original: &Json, order: &[&str]) {
    let Json::Obj(entries) = entry else { return };
    let mut moved = Vec::new();
    for key in order {
        if original.get(key).is_none() {
            if let Some(at) = entries.iter().position(|(k, _)| k == key) {
                moved.push(entries.remove(at));
            }
        }
    }
    entries.extend(moved);
}

/// A new installed-plugin record `{ id, name, marketplace, source, version?,
/// dir, installedAt, updatedAt, manifest }`; the manifest's version wins
/// over the catalog entry's.
pub fn plugin_record(
    name: &str,
    marketplace: &str,
    source: Json,
    dir: &str,
    manifest: Json,
    entry_version: Option<&str>,
    now: &str,
) -> Result<Json, PluginError> {
    if !is_valid_plugin_name(name) {
        return Err(PluginError::input(format!("Invalid plugin name \"{name}\"")));
    }
    let version = defined(manifest.get("version"))
        .cloned()
        .or_else(|| entry_version.map(|v| Json::Str(v.to_owned())));
    let mut out = vec![
        ("id", Json::Str(format!("{name}@{marketplace}"))),
        ("name", Json::Str(name.to_owned())),
        ("marketplace", Json::Str(marketplace.to_owned())),
        ("source", source),
    ];
    if let Some(v) = version.filter(|v| truthy(Some(v))) {
        out.push(("version", v));
    }
    out.push(("dir", Json::Str(dir.to_owned())));
    out.push(("installedAt", Json::Str(now.to_owned())));
    out.push(("updatedAt", Json::Str(now.to_owned())));
    out.push(("manifest", manifest));
    Ok(obj(out))
}

/// What to do with a freshly fetched version of an installed plugin:
/// `{ changed, from, to, pending, apply }`. A plugin that declares a version
/// only updates when the version changes; with no version, when the commit
/// changes. An update is applied when asked for (`manual`) or when
/// auto-update is on and it adds nothing risky; otherwise `pending` is what
/// to record (`needsConfirm` when it adds hooks, MCP, LSP or `bin/`).
pub fn update_plan(plugin: &Json, fresh: &Json, auto_update: bool, manual: bool) -> Json {
    let source = plugin.get("source");
    let fresh_source = fresh.get("source");
    let mut from = Vec::new();
    let from_sha = source.and_then(|s| s.get("sha")).cloned();
    if let Some(sha) = &from_sha {
        from.push(("sha", sha.clone()));
    }
    let version = plugin.get("version").filter(|v| truthy(Some(v)));
    if let Some(v) = version {
        from.push(("version", v.clone()));
    }
    let fresh_sha = fresh_source.and_then(|s| s.get("sha")).cloned();
    let fresh_version = fresh.get("version").filter(|v| truthy(Some(v)));
    let changed = match (version, fresh_version) {
        (Some(a), Some(b)) => a != b,
        _ => fresh_sha != from_sha,
    };
    let mut to = Vec::new();
    if let Some(sha) = fresh_sha.filter(|s| truthy(Some(s))) {
        to.push(("sha", sha));
    }
    if let Some(v) = fresh_version {
        to.push(("version", v.clone()));
    }
    let empty = empty_object();
    let risky = adds_risk(
        plugin.get("manifest").unwrap_or(&empty),
        fresh.get("manifest").unwrap_or(&empty),
    );
    let apply = manual || (auto_update && !risky);
    let mut pending = to.clone();
    if risky {
        pending.push(("needsConfirm", Json::Bool(true)));
    }
    obj(vec![
        ("changed", Json::Bool(changed)),
        ("from", obj(from)),
        ("to", obj(to)),
        ("pending", obj(pending)),
        ("apply", Json::Bool(apply)),
    ])
}

// ---------------------------------------------------------------------------
// Preview outline
// ---------------------------------------------------------------------------

/// Lay out under `dest` just what the manifest reader looks at, from a
/// GitHub tree listing (`[{ path, mode, type }]`): folders, and empty files
/// for every blob. Answers the `[repoPath, localPath]` pairs of the JSON
/// files the reader parses, to be fetched and written by the caller, or
/// `None` when the outline can't stand in for the files (nothing there, or
/// symlinks to follow).
pub fn stage_outline(
    tree: &[Json],
    subdir: Option<&str>,
    dest: &str,
) -> Result<Option<Vec<(String, String)>>, String> {
    let prefix = subdir.filter(|s| !s.is_empty()).map(|s| format!("{s}/")).unwrap_or_default();
    let entries: Vec<(&Json, String)> = tree
        .iter()
        .filter_map(|e| {
            let path = e.get("path")?.as_str()?;
            let rel = path.strip_prefix(prefix.as_str())?;
            (rel.split('/').count() <= PLUGIN_MAX_DEPTH).then(|| (e, rel.to_owned()))
        })
        .collect();
    let unsafe_entry = |(e, rel): &(&Json, String)| {
        e.get("mode").and_then(Json::as_str) == Some("120000")
            || rel.split(['\\', '/']).any(|s| s == "..")
    };
    if entries.is_empty() || entries.iter().any(unsafe_entry) {
        return Ok(None);
    }
    let mkdir =
        |dir: &str| fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None));
    mkdir(dest)?;
    let mut fetch = Vec::new();
    for (e, rel) in entries {
        let mut parts = vec![dest];
        parts.extend(rel.split('/'));
        let target = node_path::join(&parts);
        match e.get("type").and_then(Json::as_str) {
            Some("tree") => mkdir(&target)?,
            Some("blob") => {
                mkdir(&node_path::dirname(&target))?;
                fs::write(&target, b"")
                    .map_err(|err| node_error(&err, "open", Some(&target), None))?;
                if PLUGIN_JSON_FILES.contains(&rel.as_str()) {
                    fetch.push((js_string(e.get("path")), target));
                }
            }
            _ => {}
        }
    }
    Ok(Some(fetch))
}
