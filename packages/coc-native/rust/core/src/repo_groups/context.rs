//! Project context: what a project's chats work on, as one typed list of
//! folders and GitHub, Azure DevOps or other git repos. Repos are members
//! whose workspace has a remote URL, and `remoteRepos` entries added by URL;
//! an entry is linked to a member once a checkout exists on this computer.
//! Was coc's `server/workspaces/project-context.ts`; the caller still runs
//! `git clone` between `clone_plan` and `link_clone`.

use std::fs;

use super::file::{members_of, read, string_list, write};
use super::ops::resolve_members;
use super::values::{
    dedupe, is_safe_branch_name, non_empty, normalize_file_path, strings, url_has_credentials,
    DESCRIPTION_MAX, PINNED_FILES_MAX,
};
use super::{GroupError, Registry, Workspace};
use crate::devtunnel::js::utf16_len;
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::{dirname, is_absolute, join, relative};
use crate::forge_utils::js_trim;
use crate::github::request::encode_uri_component;
use crate::language_servers::runtimes::native::native_realpath;
use crate::ralph::json::Js;
use crate::workspaces::project_files;

type Outcome = Result<Js, GroupError>;

const ADO_HOST: &str = "dev.azure.com";

/// A repo a user typed or a picker returned.
#[derive(Clone, Debug, PartialEq)]
pub struct ContextRepo {
    /// `github`, `ado` or `git`.
    pub kind: &'static str,
    /// Lowercased `host/path` with Azure DevOps forms folded together; equal
    /// for clones of one repo.
    pub key: String,
    pub name: String,
    pub web_url: Option<String>,
    pub host: String,
    /// Path segments as given (case kept), for the clone folder.
    pub segments: Vec<String>,
}

impl ContextRepo {
    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("kind", Js::str(self.kind)),
            ("host", Js::str(&self.host)),
            ("segments", strings(self.segments.clone())),
            ("name", Js::str(&self.name)),
            ("key", Js::str(&self.key)),
            ("webUrl", Js::opt_str(self.web_url.as_deref())),
        ])
    }
}

pub fn parse_url(url: &str) -> Result<ContextRepo, GroupError> {
    if url_has_credentials(url) {
        return GroupError::invalid(
            "Remove the user name and password from the URL: CoC signs in with your connected account",
        );
    }
    let parsed = crate::sandbox_repo_url::parse(url).map_err(GroupError::Validation)?;
    let (mut host, mut segments) = (parsed.host, parsed.segments);
    let organization = host
        .strip_suffix(".visualstudio.com")
        .filter(|org| !org.is_empty() && !org.contains('.') && *org != "vs-ssh")
        .map(str::to_owned);
    if let Some(organization) = organization {
        host = ADO_HOST.into();
        segments.insert(0, organization);
    } else if host == "ssh.dev.azure.com" || host == "vs-ssh.visualstudio.com" {
        host = ADO_HOST.into();
        if segments.first().is_some_and(|s| s == "v3") {
            segments.remove(0);
        }
    }
    let key_of =
        |host: &str, parts: &[String]| format!("{host}/{}", parts.join("/")).to_lowercase();
    if host == ADO_HOST {
        // org/project/_git/repo (https) or org/project/repo (ssh).
        segments.retain(|s| s != "_git");
        let [org, project, repo] = segments.as_slice() else {
            return GroupError::invalid(
                "Azure DevOps repo URLs look like https://dev.azure.com/org/project/_git/repo",
            );
        };
        let encoded = |s: &str| encode_uri_component(s);
        return Ok(ContextRepo {
            kind: "ado",
            key: key_of(&host, &segments),
            name: segments.join("/"),
            web_url: Some(format!(
                "https://{ADO_HOST}/{}/{}/_git/{}",
                encoded(org),
                encoded(project),
                encoded(repo)
            )),
            host,
            segments,
        });
    }
    if host == "github.com" && segments.len() != 2 {
        return GroupError::invalid("GitHub repo URLs look like https://github.com/owner/repo");
    }
    let name = segments.join("/");
    let github = segments.len() == 2 && host.contains("github");
    Ok(ContextRepo {
        kind: if github { "github" } else { "git" },
        key: key_of(&host, &segments),
        web_url: github.then(|| format!("https://{host}/{name}")),
        name,
        host,
        segments,
    })
}

/// The repo `url` names, or `None` when it names none.
pub(super) fn try_parse(url: &Js) -> Option<ContextRepo> {
    match url {
        Js::Str(url) if !url.is_empty() => parse_url(url).ok(),
        _ => None,
    }
}

/// The item id of a `remoteRepos` entry with no checkout here.
pub fn unlinked_id(entry: &Js) -> Option<String> {
    let linked = entry.prop("workspaceId").truthy();
    let repo = try_parse(&entry.prop("url")).filter(|_| !linked)?;
    Some(format!("repo:{}", repo.key))
}

fn key_is(url: &Js, key: &str) -> bool {
    try_parse(url).is_some_and(|repo| repo.key == key)
}

fn array(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

/// The project's `remoteRepos` entries.
fn entries(file: &Js) -> Vec<Js> {
    array(file.prop("remoteRepos"))
}

/// Entries with no checkout on this computer.
pub(super) fn unlinked(file: &Js) -> Vec<Js> {
    entries(file).into_iter().filter(|e| !e.prop("workspaceId").truthy()).collect()
}

fn position(entries: &[Js], entry: impl Fn(&Js) -> bool) -> Option<usize> {
    entries.iter().position(entry)
}

pub(super) fn cwd() -> String {
    std::env::current_dir().map_or_else(|_| "/".into(), |dir| dir.to_string_lossy().into_owned())
}

fn is_inside(child: &str, parent: &str) -> bool {
    let rel = relative(&cwd(), parent, child);
    !rel.is_empty() && !rel.starts_with("..") && !is_absolute(&rel)
}

fn clones_root(data_dir: &str) -> String {
    join(&[data_dir, "clones"])
}

/// What an item copies from a value only when it is set.
fn set_if(item: &mut Vec<(&'static str, Js)>, key: &'static str, value: Js) {
    if value.truthy() {
        item.push((key, value));
    }
}

/// The project's context items: members first (in member order), then repos
/// with no checkout here, whose clone state is `clones[key]`. `undefined`
/// when the project does not exist.
pub fn list(data_dir: &str, registry: &Registry, id: &str, hostname: &str, clones: &Js) -> Outcome {
    let Some(group) = read(data_dir, id, false) else { return Ok(Js::Undef) };
    let entries = entries(&group);
    let clones_root = clones_root(data_dir);
    let mut items: Vec<Vec<(&str, Js)>> = Vec::new();
    for member in array(resolve_members(data_dir, registry, id, false)?) {
        let workspace_id = member.prop("workspaceId");
        let entry = entries.iter().find(|e| e.prop("workspaceId") == workspace_id);
        let url = entry.map_or_else(
            || {
                let workspace = registry.get(&workspace_id.js_string());
                Js::opt_str(workspace.and_then(|ws| ws.remote_url.as_deref()))
            },
            |entry| entry.prop("url"),
        );
        let root = member.prop("rootPath");
        let mut item = vec![("id", workspace_id.clone()), ("workspaceId", workspace_id.clone())];
        set_if(&mut item, "rootPath", root.clone());
        item.push(("readOnly", member.prop("readOnly")));
        set_if(&mut item, "note", member.prop("description"));
        set_if(&mut item, "missing", member.prop("stale"));
        let Some(repo) = try_parse(&url) else {
            let name = member.prop("name");
            item.extend([
                ("kind", Js::str("folder")),
                ("name", if name.is_nullish() { workspace_id } else { name }),
                ("checkout", Js::str("own")),
                ("machine", Js::str(hostname)),
            ]);
            items.push(item);
            continue;
        };
        item.extend([
            ("kind", Js::str(repo.kind)),
            ("name", Js::Str(repo.name)),
            ("url", url),
            ("webUrl", Js::opt_str(repo.web_url.as_deref())),
        ]);
        set_if(&mut item, "branch", entry.map_or(Js::Undef, |e| e.prop("branch")));
        let managed = root.truthy() && is_inside(&root.js_string(), &clones_root);
        item.push(("checkout", Js::str(if managed { "managed" } else { "own" })));
        items.push(item);
    }
    for entry in unlinked(&group) {
        let Some(repo) = try_parse(&entry.prop("url")) else { continue };
        let state = clones.prop(&repo.key);
        let mut item = vec![
            ("id", Js::Str(format!("repo:{}", repo.key))),
            ("kind", Js::str(repo.kind)),
            ("name", Js::Str(repo.name)),
            ("url", entry.prop("url")),
            ("webUrl", Js::opt_str(repo.web_url.as_deref())),
        ];
        set_if(&mut item, "branch", entry.prop("branch"));
        item.push(("readOnly", Js::Bool(entry.prop("readOnly") == Js::Bool(true))));
        set_if(&mut item, "note", entry.prop("note"));
        let status = state.prop("status");
        item.push(("checkout", if status.is_nullish() { Js::str("none") } else { status }));
        set_if(&mut item, "checkoutError", state.prop("error"));
        items.push(item);
    }
    let pins = group.prop("repoPins");
    let with_pins = |item: Vec<(&str, Js)>| {
        let mut item = super::file::compact(item);
        let pins = pin_key(&item).map_or(Js::Undef, |key| pins.prop(&key));
        if matches!(&pins, Js::Arr(list) if !list.is_empty()) {
            item.set("pinnedFiles", pins);
        }
        item
    };
    Ok(Js::Arr(items.into_iter().map(with_pins).collect()))
}

/// Where an item's pins are stored: its repo identity (kept across linking),
/// or `ws:<id>` for a folder.
fn pin_key(item: &Js) -> Option<String> {
    if let Some(repo) = try_parse(&item.prop("url")) {
        return Some(repo.key);
    }
    let id = item.prop("workspaceId");
    id.truthy().then(|| format!("ws:{}", id.js_string()))
}

/// A pin's path, normalized; refuses one that can't be inside a repo.
pub fn check_pin_path(path: &str) -> Result<String, GroupError> {
    let value = js_trim(path);
    let mut chars = value.chars();
    let absolute = match chars.next() {
        Some('/' | '\\') => true,
        Some(c) => c.is_ascii_alphabetic() && chars.next() == Some(':'),
        None => false,
    };
    if absolute {
        return GroupError::invalid(
            "Give a path inside the repo, like docs/plan.md, not an absolute path",
        );
    }
    normalize_file_path(value).map_or_else(
        || GroupError::invalid("Give a file path inside the repo, like docs/plan.md"),
        Ok,
    )
}

/// The pin as the file's real path inside the checkout; refuses missing files
/// and paths that leave the repo.
fn canonical_pin(root: &str, name: &str, pin: &str) -> Result<String, GroupError> {
    let outside = || GroupError::Validation(format!("{pin} is outside {name}"));
    let target = project_files::resolve(root, pin).map_err(|error| {
        if error.message.contains("outside") {
            outside()
        } else {
            GroupError::Validation("Invalid path".into())
        }
    })?;
    if !fs::metadata(&target.absolute).is_ok_and(|meta| meta.is_file()) {
        return GroupError::invalid(format!("{pin} is not a file in {name}"));
    }
    let (Some(real_root), Some(real)) = (native_realpath(root), native_realpath(&target.absolute))
    else {
        return Err(outside());
    };
    let rel = relative(&cwd(), &real_root, &real);
    if rel.is_empty() || rel.starts_with("..") || is_absolute(&rel) {
        return Err(outside());
    }
    Ok(if cfg!(windows) { rel.replace('\\', "/") } else { rel })
}

/// What a change to an item's pins does.
pub enum PinChange {
    /// The whole new list.
    Replace(Vec<String>),
    Pin(String),
    Unpin(String),
}

/// Changes an item's pinned files. Paths are relative to the checkout; new
/// pins in a checkout here must exist. `false` when the item is not in the
/// project, `undefined` when the project does not exist.
pub fn set_pins(
    data_dir: &str,
    registry: &Registry,
    id: &str,
    item_id: &str,
    change: PinChange,
) -> Outcome {
    let items = list(data_dir, registry, id, "", &Js::Undef)?;
    let (Js::Arr(items), Some(file)) = (items, read(data_dir, id, false)) else {
        return Ok(Js::Undef);
    };
    let item = items.iter().find(|item| item.prop("id") == Js::str(item_id));
    let Some((item, key)) = item.and_then(|item| Some((item, pin_key(item)?))) else {
        return Ok(Js::Bool(false));
    };
    let mut all = Js::Obj(file.prop("repoPins").spread_entries());
    let before = string_list(&all.prop(&key));
    let next = match change {
        PinChange::Replace(next) => next,
        PinChange::Pin(path) => {
            let path = check_pin_path(&path)?;
            before.iter().filter(|p| **p != path).cloned().chain([path.clone()]).collect()
        }
        PinChange::Unpin(path) => {
            let path = check_pin_path(&path)?;
            before.iter().filter(|p| **p != path).cloned().collect()
        }
    };
    let checked = next.iter().map(|pin| check_pin_path(pin)).collect::<Result<Vec<_>, _>>()?;
    // New pins in a checkout here are stored as the file's real path, so case
    // or symlink spellings of one file pin it once.
    let root = item.prop("rootPath");
    let name = item.prop("name").js_string();
    let canonical = checked
        .into_iter()
        .map(|pin| {
            if root.truthy() && !before.contains(&pin) {
                canonical_pin(&root.js_string(), &name, &pin)
            } else {
                Ok(pin)
            }
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mine = dedupe(canonical);
    let grew = mine.len() > before.len();
    if mine.is_empty() {
        all.remove(&key);
    } else {
        all.set(&key, strings(mine));
    }
    let total: usize = all.spread_entries().iter().map(|(_, pins)| string_list(pins).len()).sum();
    if grew && total > PINNED_FILES_MAX {
        return GroupError::invalid(format!(
            "A project can pin at most {PINNED_FILES_MAX} repo files"
        ));
    }
    write(data_dir, id, &file.spread(vec![("repoPins", non_empty(all.spread_entries()))]))?;
    Ok(Js::Bool(true))
}

/// The chat context lines for files pinned from the project's repos: absolute
/// paths where the item has a checkout, else the repo name and path.
pub(super) fn pins_section(items: &Js) -> Option<String> {
    let mut lines = vec![
        "Pinned repo files (the user pinned these for every chat; read them before you start):"
            .to_owned(),
    ];
    for item in array(items.clone()) {
        let root = item.prop("rootPath");
        for pin in string_list(&item.prop("pinnedFiles")) {
            lines.push(if root.truthy() {
                let root = root.js_string();
                let parts: Vec<&str> =
                    std::iter::once(root.as_str()).chain(pin.split('/')).collect();
                format!("- {}", join(&parts))
            } else {
                format!("- {}: {pin}", item.prop("name").js_string())
            });
        }
    }
    (lines.len() > 1).then(|| lines.join("\n"))
}

/// A field that is unset (or blank) or a checked, trimmed text.
fn trimmed(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(js_trim(text).to_owned()).filter(|text| !text.is_empty()),
        _ => None,
    }
}

fn check_branch(value: &Js) -> Result<Option<String>, GroupError> {
    match trimmed(value) {
        Some(branch) if !is_safe_branch_name(&branch) => {
            GroupError::invalid(format!("\"{branch}\" is not a valid branch name"))
        }
        branch => Ok(branch),
    }
}

fn check_note(value: &Js) -> Result<Option<String>, GroupError> {
    match trimmed(value) {
        Some(note) if utf16_len(&note) > DESCRIPTION_MAX => {
            GroupError::invalid(format!("A note must be at most {DESCRIPTION_MAX} characters"))
        }
        note => Ok(note),
    }
}

/// The registered (non-virtual) workspace whose remote is this repo, if any.
fn own_clone<'a>(registry: &'a Registry, key: &str) -> Option<&'a Workspace> {
    registry.0.iter().find(|ws| {
        !ws.is_virtual
            && key_is(&Js::opt_str(ws.remote_url.as_deref()), key)
            && node_fs::exists(&ws.root_path)
    })
}

/// Links the entry at `index` to a member checkout: the member joins, and the
/// read-only flag, note and sandbox setup move to the member maps.
fn link_entry(file: &Js, index: usize, workspace_id: &str) -> Js {
    let mut entries = entries(file);
    let entry = entries[index].clone();
    let mut members = members_of(file);
    if !members.iter().any(|id| id == workspace_id) {
        members.push(workspace_id.to_owned());
    }
    let mut linked = Js::obj(vec![("url", entry.prop("url"))]);
    if entry.prop("branch").truthy() {
        linked.set("branch", entry.prop("branch"));
    }
    linked.set("workspaceId", Js::str(workspace_id));
    entries[index] = linked;
    let mut next =
        file.spread(vec![("members", strings(members)), ("remoteRepos", Js::Arr(entries))]);
    if entry.prop("readOnly").truthy() {
        let read_only = string_list(&file.prop("readOnlyMembers"));
        let read_only = dedupe(read_only.into_iter().chain([workspace_id.to_owned()]));
        next.set("readOnlyMembers", strings(read_only));
    }
    let mut setups = Js::Obj(file.prop("sandboxSetup").spread_entries());
    if let Some(id) = unlinked_id(&entry) {
        if let Some(setup) = setups.get(&id).cloned() {
            setups.remove(&id);
            setups.set(workspace_id, setup);
            next.set("sandboxSetup", setups);
        }
    }
    if entry.prop("note").truthy() {
        let descriptions = file.prop("descriptions");
        next.set("descriptions", descriptions.spread(vec![(workspace_id, entry.prop("note"))]));
    }
    next
}

/// Adds repos by URL. A repo already in the project is skipped; one already
/// cloned and registered on this computer is linked to that clone straight
/// away. Answers the project's items afterwards.
pub fn add(data_dir: &str, registry: &Registry, id: &str, hostname: &str, inputs: &Js) -> Outcome {
    let mut parsed = Vec::new();
    for input in array(inputs.clone()) {
        let url = input.prop("url").js_string();
        let repo = parse_url(&url)?;
        let branch = check_branch(&input.prop("branch"))?;
        let note = check_note(&input.prop("note"))?;
        let mut entry = Js::obj(vec![("url", Js::str(js_trim(&url)))]);
        if let Some(branch) = branch {
            entry.set("branch", Js::Str(branch));
        }
        if input.prop("readOnly").truthy() {
            entry.set("readOnly", Js::Bool(true));
        }
        if let Some(note) = note {
            entry.set("note", Js::Str(note));
        }
        parsed.push((repo.key, entry));
    }
    let Some(mut file) = read(data_dir, id, false) else { return Ok(Js::Undef) };
    let mut have: Vec<String> = members_of(&file)
        .iter()
        .filter_map(|id| registry.0.iter().find(|ws| ws.id == *id)?.remote_url.clone())
        .map(Js::Str)
        .chain(entries(&file).iter().map(|entry| entry.prop("url")))
        .filter_map(|url| try_parse(&url).map(|repo| repo.key))
        .collect();
    for (key, entry) in parsed {
        if have.contains(&key) {
            continue;
        }
        let mut entries = entries(&file);
        entries.push(entry);
        let index = entries.len() - 1;
        file.set("remoteRepos", Js::Arr(entries));
        if let Some(own) = own_clone(registry, &key) {
            file = link_entry(&file, index, &own.id);
        }
        have.push(key);
    }
    write(data_dir, id, &file)?;
    list(data_dir, registry, id, hostname, &Js::Undef)
}

/// Which item an id names: a member (perhaps with an entry), or an unlinked
/// entry by repo key.
struct Item {
    member: Option<String>,
    entry: Option<usize>,
}

fn find_item(file: &Js, item_id: &str) -> Option<Item> {
    let entries = entries(file);
    if let Some(key) = item_id.strip_prefix("repo:") {
        let entry =
            position(&entries, |e| !e.prop("workspaceId").truthy() && key_is(&e.prop("url"), key))?;
        return Some(Item { member: None, entry: Some(entry) });
    }
    members_of(file).iter().any(|id| id == item_id).then(|| Item {
        member: Some(item_id.to_owned()),
        entry: position(&entries, |e| e.prop("workspaceId") == Js::str(item_id)),
    })
}

fn remote_url(registry: &Registry, id: &str) -> Js {
    let workspace = registry.0.iter().find(|ws| ws.id == id);
    Js::opt_str(workspace.and_then(|ws| ws.remote_url.as_deref()))
}

/// Changes one item's branch, read-only flag or note; a null or blank branch
/// or note clears it. `false` when the item is not in the project.
pub fn update(data_dir: &str, registry: &Registry, id: &str, item_id: &str, input: &Js) -> Outcome {
    let given = |key: &str| input.get(key).filter(|value| **value != Js::Undef);
    let branch = given("branch").map(check_branch).transpose()?;
    let note = given("note").map(check_note).transpose()?;
    let read_only = given("readOnly").map(Js::truthy);
    let Some(mut file) = read(data_dir, id, false) else { return Ok(Js::Undef) };
    let Some(item) = find_item(&file, item_id) else { return Ok(Js::Bool(false)) };
    let mut entries = entries(&file);
    let text = |value: Option<String>| value.map_or(Js::Undef, Js::Str);
    if let Some(member) = &item.member {
        if let Some(read_only) = read_only {
            let mut ids = string_list(&file.prop("readOnlyMembers"));
            if !read_only {
                ids.retain(|id| id != member);
            } else if !ids.contains(member) {
                ids.push(member.clone());
            }
            file.set("readOnlyMembers", strings(ids));
        }
        if let Some(note) = note {
            let mut descriptions = Js::Obj(file.prop("descriptions").spread_entries());
            match note {
                Some(note) => descriptions.set(member, Js::Str(note)),
                None => descriptions.remove(member),
            }
            file.set("descriptions", descriptions);
        }
        if let Some(branch) = branch {
            if let Some(index) = item.entry {
                entries[index].set("branch", text(branch));
            } else if let Some(branch) = branch {
                // A member added as a folder that has a remote: remember the
                // branch on a linked entry.
                let url = remote_url(registry, member);
                if !url.truthy() {
                    return GroupError::invalid("A folder has no branch to choose");
                }
                entries.push(Js::obj(vec![
                    ("url", url),
                    ("branch", Js::Str(branch)),
                    ("workspaceId", Js::str(member)),
                ]));
            }
        }
    } else if let Some(index) = item.entry {
        let entry = &mut entries[index];
        if let Some(branch) = branch {
            entry.set("branch", text(branch));
        }
        if let Some(read_only) = read_only {
            entry.set("readOnly", if read_only { Js::Bool(true) } else { Js::Undef });
        }
        if let Some(note) = note {
            entry.set("note", text(note));
        }
    }
    file.set("remoteRepos", Js::Arr(entries));
    write(data_dir, id, &file)?;
    Ok(Js::Bool(true))
}

/// Takes an item out of the project. Clones stay on disk. `false` when the
/// item is not in the project.
pub fn remove(data_dir: &str, registry: &Registry, id: &str, item_id: &str) -> Outcome {
    let Some(mut file) = read(data_dir, id, false) else { return Ok(Js::Undef) };
    let Some(item) = find_item(&file, item_id) else { return Ok(Js::Bool(false)) };
    let mut entries = entries(&file);
    let url = match (item.entry, &item.member) {
        (Some(index), _) => entries.remove(index).prop("url"),
        (None, Some(member)) => remote_url(registry, member),
        (None, None) => Js::Undef,
    };
    let workspace_id = Js::opt_str(item.member.as_deref());
    let key = pin_key(&Js::obj(vec![("url", url), ("workspaceId", workspace_id)]));
    let mut pins = Js::Obj(file.prop("repoPins").spread_entries());
    if let Some(key) = key {
        pins.remove(&key);
    }
    if let Some(member) = &item.member {
        let members = members_of(&file).into_iter().filter(|id| id != member);
        file.set("members", strings(members));
    }
    file.set("remoteRepos", Js::Arr(entries));
    file.set("repoPins", non_empty(pins.spread_entries()));
    write(data_dir, id, &file)?;
    Ok(Js::Bool(true))
}

/// Links the unlinked entry of the repo `key` to its checkout, if the project
/// still names it.
pub fn link_clone(data_dir: &str, id: &str, key: &str, workspace_id: &str) -> Outcome {
    let Some(item) = read(data_dir, id, false)
        .and_then(|file| find_item(&file, &format!("repo:{key}")).map(|item| (file, item)))
    else {
        return Ok(Js::Undef);
    };
    if let (file, Item { entry: Some(index), .. }) = item {
        write(data_dir, id, &link_entry(&file, index, workspace_id))?;
    }
    Ok(Js::Undef)
}

/// How to get a checkout of the repo at `url` on this computer: `workspaceId`
/// of one already registered (the user's own clone, or an earlier managed
/// one), else the managed folder `dest`, with the `git` arguments in `clone`
/// when nothing is there yet.
pub fn clone_plan(data_dir: &str, registry: &Registry, id: &str, url: &str) -> Outcome {
    let repo = parse_url(url)?;
    if let Some(own) = own_clone(registry, &repo.key) {
        return Ok(Js::obj(vec![("workspaceId", Js::str(&own.id))]));
    }
    let dest = clone_path(data_dir, &repo);
    let mut plan = Js::obj(vec![
        ("name", Js::opt_str(repo.segments.last().map(String::as_str))),
        ("dest", Js::str(&dest)),
    ]);
    if !node_fs::exists(&join(&[&dest, ".git"])) {
        if node_fs::exists(&dest) {
            let entries =
                node_fs::read_dir(&dest).map_err(|e| GroupError::fs(&e, "scandir", &dest))?;
            if !entries.is_empty() {
                return Err(GroupError::Plain(format!("{dest} exists and is not a git clone")));
            }
        }
        let parent = dirname(&dest);
        fs::create_dir_all(&parent).map_err(|e| GroupError::fs(&e, "mkdir", &parent))?;
        let entry = read(data_dir, id, false).map(|file| entries(&file)).unwrap_or_default();
        let entry = entry.into_iter().find(|e| e.prop("url") == Js::str(url));
        let branch = entry.map_or(Js::Undef, |e| e.prop("branch"));
        let mut args = vec!["clone".to_owned()];
        if branch.truthy() {
            args.extend(["--branch".to_owned(), branch.js_string()]);
        }
        args.extend(["--".to_owned(), url.to_owned(), dest.clone()]);
        plan.set("clone", strings(args));
    }
    let resolved = |path: &str| crate::forge_skills::node_path::resolve(&cwd(), &[path]);
    let target = resolved(&dest);
    if let Some(existing) = registry.0.iter().find(|ws| resolved(&ws.root_path) == target) {
        plan.set("workspaceId", Js::str(&existing.id));
    }
    Ok(plan)
}

/// The folder CoC clones a repo into: `<dataDir>/clones/<host>/<path>`.
pub fn clone_path(data_dir: &str, repo: &ContextRepo) -> String {
    let mut parts = vec![data_dir, "clones", repo.host.as_str()];
    parts.extend(repo.segments.iter().map(String::as_str));
    join(&parts)
}

/// Removes what a failed clone left in `dest`, and its parents while they are
/// empty, up to the clones folder (kept).
pub fn clean_failed_clone(data_dir: &str, dest: &str) -> Outcome {
    node_fs::remove_all(dest).map_err(GroupError::Plain)?;
    let clones_root = clones_root(data_dir);
    let mut current = dirname(dest);
    while is_inside(&current, &clones_root) && fs::remove_dir(&current).is_ok() {
        current = dirname(&current);
    }
    Ok(Js::Undef)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The TypeScript took `vs-ssh` for an organization and refused the URL.
    #[test]
    fn old_azure_ssh_urls_name_the_same_repo() {
        let ssh = parse_url("contoso@vs-ssh.visualstudio.com:v3/contoso/Platform/api").unwrap();
        let https = parse_url("https://dev.azure.com/contoso/Platform/_git/api").unwrap();
        assert_eq!(ssh, https);
    }
}
