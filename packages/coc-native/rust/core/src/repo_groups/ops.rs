//! The operations on a group, one per call (`run`). Each reads `group.json`,
//! changes it and writes it back in one go; the caller serialises operations
//! on one data directory, since some also change its workspace registry.

use super::access::{admit, build_policy, snapshot, Admission};
use super::context::{self, PinChange};
use super::file::{
    compact, group_root, members_of, prune_descriptions, prune_read_only, read, string_list, write,
};
use super::project_access::{self, Machine};
use super::values::{
    date_parse, dedupe, is_appearance_key, is_environment_id, is_group_id, non_empty,
    normalize_name, parse_model_choice, parse_notifications, parse_run_on,
    parse_sandbox_setup_entry, slugify, strings, DESCRIPTION_MAX, GROUP_ID_PREFIX,
    INSTRUCTIONS_MAX, PINNED_FILES_MAX, PINNED_THREADS_MAX,
};
use super::{chat_context, extensions, order, remote_refs, GroupError, Registry};
use crate::devtunnel::js::utf16_len;
use crate::forge_skills::node_fs;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

type Outcome = Result<Js, GroupError>;

/// Runs one operation: `op` names it, `groupId` the group, `workspaces` the
/// registry where it needs one. `now_iso` stamps the change. A group that
/// does not exist answers `undefined`.
pub fn run(data_dir: &str, op: &Js, now_iso: &str) -> Outcome {
    let group_id = op.prop("groupId").js_string();
    let id = group_id.as_str();
    let registry = || Registry::from_js(&op.prop("workspaces"));
    let name = op.prop("op").js_string();
    let text = |key: &str| match op.get(key) {
        Some(Js::Str(value)) => value.clone(),
        _ => String::new(),
    };
    match name.as_str() {
        "read" => Ok(read(data_dir, id, op.prop("strict").truthy()).unwrap_or(Js::Undef)),
        "write" => write(data_dir, id, &op.prop("file")).map(|()| Js::Undef),
        "create" => create(data_dir, &registry(), &op.prop("input"), exclusive(op)),
        "resolveMembers" => resolve_members(data_dir, &registry(), id, op.prop("strict").truthy()),
        "access" => {
            let group = op.prop("groupId").truthy().then_some(id);
            snapshot(data_dir, &registry(), group)
        }
        "policy" => build_policy(&op.prop("members")),
        "readOrder" => Ok(strings(order::read(data_dir))),
        "writeOrder" => order::write(data_dir, string_list(&op.prop("ids"))).map(|()| Js::Undef),
        "chatOwners" => Ok(chat_owners(data_dir, &registry())),
        "readExtensions" => Ok(extensions::read_saved(data_dir, &text("workspaceId"))),
        "mergeProjectServers" => {
            Ok(extensions::merge_servers(&op.prop("servers"), &op.prop("project")))
        }
        "remoteRepoHandles" => Ok(remote_refs::handles_js(&text("prompt"))),
        "remoteRepoRefs" => {
            let block = remote_refs::block(&text("prompt"), &op.prop("entries"));
            Ok(Js::opt_str(block.as_deref()))
        }
        "chatContext" => {
            let failures = op.prop("cloneFailures");
            chat_context::project(data_dir, &registry(), id, &text("hostname"), &failures)
        }
        "memberChatContext" => {
            chat_context::member_repo(data_dir, &registry(), &text("workspaceId"))
        }
        "sandboxChatContext" => Ok(chat_context::sandbox(data_dir, &op.prop("sandbox"))),
        "parseContextUrl" => context::parse_url(&text("url")).map(|repo| repo.to_js()),
        "contextItems" => {
            context::list(data_dir, &registry(), id, &text("hostname"), &op.prop("clones"))
        }
        "setContextPins" => {
            let change = match (op.get("pins"), op.prop("pinned").truthy()) {
                (Some(pins), _) => PinChange::Replace(string_list(pins)),
                (None, true) => PinChange::Pin(text("path")),
                (None, false) => PinChange::Unpin(text("path")),
            };
            context::set_pins(data_dir, &registry(), id, &text("itemId"), change)
        }
        "addContextRepos" => {
            context::add(data_dir, &registry(), id, &text("hostname"), &op.prop("inputs"))
        }
        "updateContextItem" => {
            context::update(data_dir, &registry(), id, &text("itemId"), &op.prop("input"))
        }
        "removeContextItem" => context::remove(data_dir, &registry(), id, &text("itemId")),
        "clonePlan" => context::clone_plan(data_dir, &registry(), id, &text("url")),
        "linkClone" => context::link_clone(data_dir, id, &text("key"), &text("workspaceId")),
        "cleanFailedClone" => context::clean_failed_clone(data_dir, &text("dest")),
        "resolveAccess" => {
            let machine = Machine { hostname: text("hostname"), home: text("home") };
            let request = op.prop("request");
            project_access::resolve_access(data_dir, &registry(), &machine, id, &request)
        }
        "isRegisteredAccess" => {
            Ok(Js::Bool(project_access::is_registered(&registry(), &op.prop("approval"))))
        }
        "accessQuestion" => Ok(Js::Str(project_access::question(&op.prop("approval")))),
        _ => {
            let Some(current) = read(data_dir, id, false) else { return Ok(Js::Undef) };
            let group = Group { data_dir, id, current, now: now_iso };
            match name.as_str() {
                "update" => group.update(&registry(), &op.prop("updates"), exclusive(op)),
                "claimOrchestrator" => group.claim_orchestrator(op.prop("processId")),
                "pinnedFiles" => group.pinned_files(&op.prop("change")),
                "threads" => group.threads(&op.prop("input")),
                "threadPins" => group.thread_pins(&op.prop("pins")),
                "clearDueReminders" => group.clear_due_reminders(),
                "setPaused" => group.set_paused(&op.prop("input")),
                other => Err(GroupError::Plain(format!("unknown repo group operation {other}"))),
            }
        }
    }
}

/// `[repo, project]` for each registered repo whose chats a project owns: the
/// repo is in exactly one project, and that project keeps its members' chats
/// (no `memberChatsInRepos`).
fn chat_owners(data_dir: &str, registry: &Registry) -> Js {
    let mut projects_of: Vec<(String, Vec<(&str, bool)>)> = Vec::new();
    for ws in &registry.0 {
        let Some(file) = read(data_dir, &ws.id, false) else { continue };
        let keeps_chats = !file.prop("memberChatsInRepos").truthy();
        for member in dedupe(members_of(&file)) {
            if is_group_id(&member) || registry.get(&member).is_none() {
                continue;
            }
            match projects_of.iter_mut().find(|(repo, _)| *repo == member) {
                Some((_, projects)) => projects.push((&ws.id, keeps_chats)),
                None => projects_of.push((member, vec![(&ws.id, keeps_chats)])),
            }
        }
    }
    let owned = projects_of.into_iter().filter_map(|(repo, projects)| match projects[..] {
        [(project, true)] => Some(strings([repo, project.to_owned()])),
        _ => None,
    });
    Js::Arr(owned.collect())
}

fn exclusive(op: &Js) -> bool {
    op.prop("exclusiveWriter").truthy()
}

/// The member list checked against the registry: only registered, non-virtual
/// workspaces, or ids in `retained` whose workspace is gone. Duplicates
/// collapse to the first.
fn normalize_members(
    registry: &Registry,
    members: Vec<String>,
    retained: &[String],
) -> Result<Vec<String>, GroupError> {
    let members = dedupe(members);
    for id in &members {
        match registry.get(id) {
            None if retained.contains(id) => {}
            None => {
                return GroupError::invalid(format!(
                    "Project member \"{id}\" is not a registered workspace"
                ))
            }
            Some(ws) if ws.is_virtual => {
                return GroupError::invalid(format!(
                    "Project member \"{id}\" is not a repo workspace"
                ))
            }
            Some(_) => {}
        }
    }
    Ok(members)
}

/// A caller's descriptions, trimmed, empty ones dropped. A key that is not a
/// member is the caller's mistake and refused.
fn normalize_descriptions(descriptions: &Js, members: &[String]) -> Result<Js, GroupError> {
    let mut out = Vec::new();
    for (id, value) in descriptions.spread_entries() {
        let Js::Str(text) = value else {
            return GroupError::invalid(format!("Description for \"{id}\" must be a string"));
        };
        if utf16_len(&text) > DESCRIPTION_MAX {
            return GroupError::invalid(format!(
                "Description for \"{id}\" exceeds {DESCRIPTION_MAX} characters"
            ));
        }
        if !members.contains(&id) {
            return GroupError::invalid(format!(
                "Description key \"{id}\" is not a member of this project"
            ));
        }
        let trimmed = js_trim(&text);
        if !trimmed.is_empty() {
            out.push((id, Js::str(trimmed)));
        }
    }
    Ok(Js::Obj(out))
}

fn apply_read_only(
    current: Vec<String>,
    patch: &Js,
    members: &[String],
) -> Result<Vec<String>, GroupError> {
    let mut next = current;
    for (id, value) in patch.spread_entries() {
        let Js::Bool(read_only) = value else {
            return GroupError::invalid(format!("Read-only value for \"{id}\" must be a boolean"));
        };
        if !members.contains(&id) {
            return GroupError::invalid(format!(
                "Read-only key \"{id}\" is not a member of this project"
            ));
        }
        next.retain(|kept| *kept != id);
        if read_only {
            next.push(id);
        }
    }
    Ok(prune_read_only(&next, members))
}

/// `group-<slug>`, numbered when a workspace or folder already has the name.
fn mint_id(data_dir: &str, registry: &Registry, name: &str) -> String {
    let base = format!("{GROUP_ID_PREFIX}{}", slugify(name));
    let taken = |id: &str| registry.get(id).is_some() || node_fs::exists(&group_root(data_dir, id));
    let mut candidate = base.clone();
    let mut n = 2;
    while taken(&candidate) {
        candidate = format!("{base}-{n}");
        n += 1;
    }
    candidate
}

/// Writes a new group and returns the virtual workspace to register for it.
fn create(data_dir: &str, registry: &Registry, input: &Js, exclusive: bool) -> Outcome {
    let name = normalize_name(&input.prop("name").js_string())?;
    let members = normalize_members(registry, string_list(&input.prop("members")), &[])?;
    let descriptions = normalize_descriptions(&input.prop("descriptions"), &members)?;
    let explicit = input.prop("readOnly");
    let mut read_only = apply_read_only(Vec::new(), &explicit, &members)?;
    if exclusive {
        let request = Admission {
            members: &members,
            read_only,
            explicit: &explicit,
            group_id: None,
            current: None,
        };
        read_only = admit(data_dir, registry, request)?;
    }
    let id = mint_id(data_dir, registry, &name);
    let file = Js::obj(vec![
        ("name", Js::str(&name)),
        ("members", strings(members)),
        ("descriptions", descriptions),
        ("readOnlyMembers", strings(read_only)),
        ("runOn", parse_run_on(&input.prop("runOn"))),
    ]);
    write(data_dir, &id, &file)?;
    Ok(Js::obj(vec![
        ("rootPath", Js::Str(group_root(data_dir, &id))),
        ("id", Js::Str(id)),
        ("name", Js::Str(name)),
        ("virtual", Js::Bool(true)),
    ]))
}

/// The members against the registry. One whose workspace was removed, or
/// whose folder is missing, is marked stale. `strict` refuses an unreadable
/// membership file instead of answering no members.
pub(super) fn resolve_members(
    data_dir: &str,
    registry: &Registry,
    id: &str,
    strict: bool,
) -> Outcome {
    let Some(file) = read(data_dir, id, strict) else {
        return if strict {
            Err(GroupError::Plain("Project membership is unavailable.".into()))
        } else {
            Ok(Js::Arr(Vec::new()))
        };
    };
    let read_only = string_list(&file.prop("readOnlyMembers"));
    let descriptions = file.prop("descriptions");
    let member = |id: String| {
        let workspace = registry.get(&id);
        let reason = match workspace {
            None => Js::str("workspace-removed"),
            Some(ws) if !node_fs::exists(&ws.root_path) => Js::str("path-missing"),
            Some(_) => Js::Undef,
        };
        compact(vec![
            ("workspaceId", Js::str(&id)),
            ("stale", Js::Bool(reason != Js::Undef)),
            ("staleReason", reason),
            ("name", workspace.map_or(Js::Undef, |ws| Js::str(&ws.name))),
            ("rootPath", workspace.map_or(Js::Undef, |ws| Js::str(&ws.root_path))),
            ("readOnly", Js::Bool(read_only.contains(&id))),
            ("description", descriptions.prop(&id)),
        ])
    };
    Ok(Js::Arr(members_of(&file).into_iter().map(member).collect()))
}

fn check_appearance(field: &str, value: Js) -> Outcome {
    match &value {
        Js::Str(s) if is_appearance_key(s) => Ok(value),
        _ => GroupError::invalid(format!("{field} must be a short lowercase key")),
    }
}

fn check_instructions(value: Js) -> Outcome {
    match &value {
        Js::Str(s) if !js_trim(s).is_empty() => {
            if utf16_len(s) > INSTRUCTIONS_MAX {
                return GroupError::invalid(format!(
                    "instructions must be at most {INSTRUCTIONS_MAX} characters"
                ));
            }
            Ok(value)
        }
        _ => Ok(Js::Undef),
    }
}

fn check_environment(value: Js) -> Outcome {
    match &value {
        Js::Null => Ok(Js::Undef),
        Js::Str(s) if s.is_empty() => Ok(Js::Undef),
        Js::Str(s) if is_environment_id(s) => Ok(value),
        _ => GroupError::invalid("environmentId is not a valid environment id"),
    }
}

/// Replaces the entries `patch` names; one that parses to nothing is removed.
fn patch_entries(current: Js, patch: Vec<(String, Js)>, parse: fn(&Js) -> Js) -> Js {
    let mut next = Js::Obj(current.spread_entries());
    for (key, value) in patch {
        match parse(&value) {
            Js::Undef => next.remove(&key),
            parsed => next.set(&key, parsed),
        }
    }
    non_empty(next.spread_entries())
}

/// One existing group and the time of the change.
struct Group<'a> {
    data_dir: &'a str,
    id: &'a str,
    current: Js,
    now: &'a str,
}

impl Group<'_> {
    fn save(&self, patch: Vec<(&str, Js)>) -> Result<(), GroupError> {
        write(self.data_dir, self.id, &self.current.spread(patch))
    }

    /// The settings dialog's save. Descriptions, read-only flags, sandbox
    /// setups and models are partial patches. Returns the new file.
    fn update(&self, registry: &Registry, updates: &Js, exclusive: bool) -> Outcome {
        let current = &self.current;
        let saved = members_of(current);
        let members = match updates.prop("members") {
            Js::Undef => saved,
            next => {
                let retained = if exclusive { saved.as_slice() } else { &[] };
                normalize_members(registry, string_list(&next), retained)?
            }
        };
        let mut descriptions = prune_descriptions(&current.prop("descriptions"), &members);
        let patch = updates.prop("descriptions");
        let normalized = normalize_descriptions(&patch, &members)?;
        for (id, _) in patch.spread_entries() {
            descriptions.remove(&id);
        }
        for (id, text) in normalized.spread_entries() {
            descriptions.set(&id, text);
        }
        let explicit = updates.prop("readOnly");
        let read_only = string_list(&current.prop("readOnlyMembers"));
        let mut read_only = apply_read_only(read_only, &explicit, &members)?;
        if exclusive {
            let request = Admission {
                members: &members,
                read_only,
                explicit: &explicit,
                group_id: Some(self.id),
                current: Some(current),
            };
            read_only = admit(self.data_dir, registry, request)?;
        }
        let name = match updates.prop("name") {
            Js::Undef => current.prop("name"),
            name => Js::Str(normalize_name(&name.js_string())?),
        };
        // Unset: keep. Otherwise the new value, `Undef` clearing the field.
        let or_keep = |key: &str, change: &dyn Fn(Js) -> Outcome| match updates.prop(key) {
            Js::Undef => Ok(current.prop(key)),
            value => change(value),
        };
        let appearance = |key: &str| {
            or_keep(key, &|value| match value {
                Js::Null => Ok(Js::Undef),
                value => check_appearance(key, value),
            })
        };
        let stamp = |switch: &str, key: &str| match updates.prop(switch) {
            Js::Undef => current.prop(key),
            on if !on.truthy() => Js::Undef,
            _ => match current.prop(key) {
                Js::Undef => Js::str(self.now),
                kept => kept,
            },
        };
        let models = match updates.prop("models") {
            patch if !patch.truthy() => current.prop("models"),
            patch => {
                let roles = ["orchestrator", "threads"].map(|role| (role, patch.prop(role)));
                let named = roles.into_iter().filter(|(_, choice)| *choice != Js::Undef);
                patch_entries(
                    current.prop("models"),
                    named.map(|(role, choice)| (role.to_owned(), choice)).collect(),
                    parse_model_choice,
                )
            }
        };
        let sandbox_setup = match updates.prop("sandboxSetup") {
            patch if !patch.truthy() => current.prop("sandboxSetup"),
            patch => patch_entries(
                current.prop("sandboxSetup"),
                patch.spread_entries(),
                parse_sandbox_setup_entry,
            ),
        };
        let next = compact(vec![
            ("name", name),
            ("members", strings(members)),
            ("descriptions", non_empty(descriptions.spread_entries())),
            ("readOnlyMembers", if read_only.is_empty() { Js::Undef } else { strings(read_only) }),
            ("runOn", or_keep("runOn", &|value| Ok(parse_run_on(&value)))?),
            ("orchestratorProcessId", current.prop("orchestratorProcessId")),
            ("adoptedAt", current.prop("adoptedAt")),
            ("threadMarks", current.prop("threadMarks")),
            ("pinnedThreads", current.prop("pinnedThreads")),
            ("sandboxSetup", sandbox_setup),
            ("icon", appearance("icon")?),
            ("color", appearance("color")?),
            ("archivedAt", stamp("archived", "archivedAt")),
            ("pinnedAt", stamp("pinned", "pinnedAt")),
            ("instructions", or_keep("instructions", &check_instructions)?),
            ("pinnedFiles", current.prop("pinnedFiles")),
            ("models", models),
            (
                "usageLimitAutoRetry",
                or_keep("usageLimitAutoRetry", &|value| {
                    Ok(if value == Js::Null { Js::Undef } else { value })
                })?,
            ),
            (
                "memberChatsInRepos",
                or_keep("memberChatsInRepos", &|value| {
                    Ok(if value.truthy() { value } else { Js::Undef })
                })?,
            ),
            ("environmentId", or_keep("environmentId", &check_environment)?),
            ("pausedAt", current.prop("pausedAt")),
            ("pausedChats", current.prop("pausedChats")),
            ("notifications", or_keep("notifications", &|v| Ok(parse_notifications(&v)))?),
            ("remoteRepos", current.prop("remoteRepos")),
            ("repoPins", current.prop("repoPins")),
        ]);
        write(self.data_dir, self.id, &next)?;
        Ok(next)
    }

    fn claim_orchestrator(&self, process_id: Js) -> Outcome {
        let adopted_at = match self.current.prop("adoptedAt") {
            Js::Undef => Js::str(self.now),
            at => at,
        };
        self.save(vec![("orchestratorProcessId", process_id.clone()), ("adoptedAt", adopted_at)])?;
        Ok(process_id)
    }

    /// Pins or unpins one path (`pin`, `pinned`), or follows a move (`from`,
    /// `to`) or a delete (`removed`); a folder carries the pins under it.
    fn pinned_files(&self, change: &Js) -> Outcome {
        let pins = string_list(&self.current.prop("pinnedFiles"));
        // What follows `base` in a pin at or under it.
        let under = |pin: &str, base: &str| {
            pin.strip_prefix(base)
                .filter(|rest| rest.is_empty() || rest.starts_with('/'))
                .map(str::to_owned)
        };
        let next: Vec<String> = if change.get("pin").is_some() {
            let pin = change.prop("pin").js_string();
            let mut next: Vec<String> = pins.iter().filter(|p| **p != pin).cloned().collect();
            if change.prop("pinned").truthy() {
                next.push(pin);
            }
            if next.len() > PINNED_FILES_MAX {
                return GroupError::invalid(format!(
                    "A project can pin at most {PINNED_FILES_MAX} files"
                ));
            }
            next
        } else if change.get("from").is_some() {
            let (from, to) = (change.prop("from").js_string(), change.prop("to").js_string());
            let moved = |p: &String| under(p, &from).map_or(p.clone(), |rest| to.clone() + &rest);
            pins.iter().map(moved).collect()
        } else {
            let removed = change.prop("removed").js_string();
            pins.iter().filter(|p| under(p, &removed).is_none()).cloned().collect()
        };
        let next = dedupe(next);
        if next != pins {
            let value = if next.is_empty() { Js::Undef } else { strings(next.clone()) };
            self.save(vec![("pinnedFiles", value)])?;
        }
        Ok(strings(next))
    }

    /// Stamps `adoptedAt` once, and resolves or reopens one thread as of now.
    fn threads(&self, input: &Js) -> Outcome {
        let mark = input.prop("mark");
        let mut adopted_at = self.current.prop("adoptedAt");
        let adopt = adopted_at == Js::Undef && (input.prop("adopt").truthy() || mark.truthy());
        if adopt {
            adopted_at = Js::str(self.now);
        }
        let mut thread_marks = self.current.prop("threadMarks");
        if mark.truthy() {
            let resolved = mark.prop("resolved");
            let remind_at = mark.prop("remindAt");
            // A reminder only sets an open thread aside; resolving drops it.
            let aside = remind_at.truthy() && !resolved.truthy();
            let entry = compact(vec![
                ("resolved", resolved),
                ("at", Js::str(self.now)),
                ("remindAt", if aside { remind_at } else { Js::Undef }),
            ]);
            let thread_id = mark.prop("threadId").js_string();
            thread_marks = Js::Obj(thread_marks.spread_entries()).spread(vec![(&thread_id, entry)]);
        }
        if adopt || mark.truthy() {
            self.save(vec![
                ("adoptedAt", adopted_at.clone()),
                ("threadMarks", thread_marks.clone()),
            ])?;
        }
        Ok(compact(vec![("adoptedAt", adopted_at), ("threadMarks", thread_marks)]))
    }

    /// Pins (stamped now) or unpins threads. A pinned thread keeps its first
    /// pin time, and past the cap the oldest pins drop.
    fn thread_pins(&self, pins: &Js) -> Outcome {
        let before = Js::Obj(self.current.prop("pinnedThreads").spread_entries());
        let mut next = before.clone();
        for (thread_id, pinned) in pins.spread_entries() {
            if thread_id.is_empty() {
                continue;
            }
            if !pinned.truthy() {
                next.remove(&thread_id);
            } else if !next.prop(&thread_id).truthy() {
                next.set(&thread_id, Js::str(self.now));
            }
        }
        let mut kept = next.spread_entries();
        let time = |at: &Js| date_parse(&at.js_string());
        kept.sort_by(|a, b| time(&b.1).total_cmp(&time(&a.1)));
        kept.truncate(PINNED_THREADS_MAX);
        let changed = kept.len() != before.spread_entries().len()
            || kept.iter().any(|(id, at)| before.prop(id) != *at);
        let kept = Js::Obj(kept);
        if changed {
            self.save(vec![("pinnedThreads", kept.clone())])?;
        }
        Ok(kept)
    }

    /// Clears the reminders due now and returns the threads that came back.
    fn clear_due_reminders(&self) -> Outcome {
        let now = date_parse(self.now);
        let mut marks = self.current.prop("threadMarks").spread_entries();
        let mut due = Vec::new();
        for (thread_id, mark) in &mut marks {
            let remind_at = mark.prop("remindAt");
            if remind_at.truthy() && date_parse(&remind_at.js_string()) <= now {
                due.push(thread_id.clone());
                *mark = Js::obj(vec![("resolved", Js::Bool(false)), ("at", mark.prop("at"))]);
            }
        }
        if !due.is_empty() {
            self.save(vec![("threadMarks", Js::Obj(marks))])?;
        }
        Ok(strings(due))
    }

    /// Pauses (keeping the first pause time and adding the stopped chats) or,
    /// with null, resumes. Returns the pause state before the change.
    fn set_paused(&self, input: &Js) -> Outcome {
        let paused_at = self.current.prop("pausedAt");
        let paused_chats = self.current.prop("pausedChats");
        if input.truthy() {
            let mut chats = string_list(&paused_chats);
            chats.extend(string_list(&input.prop("pausedChats")));
            let at =
                if paused_at == Js::Undef { input.prop("pausedAt") } else { paused_at.clone() };
            self.save(vec![("pausedAt", at), ("pausedChats", strings(dedupe(chats)))])?;
        } else if paused_at.truthy() {
            self.save(vec![("pausedAt", Js::Undef), ("pausedChats", Js::Undef)])?;
        }
        Ok(compact(vec![("pausedAt", paused_at), ("pausedChats", paused_chats)]))
    }
}
