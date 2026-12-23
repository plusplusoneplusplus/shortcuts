//! Adding a repo or folder to a project on the AI's request: what was asked
//! for, resolved into the approval its card shows. Was coc's
//! `server/workspaces/project-access.ts`.

use super::context::{cwd, list, parse_url, try_parse};
use super::file::{compact, members_of, read};
use super::values::{is_safe_branch_name, DESCRIPTION_MAX};
use super::{GroupError, Registry, Workspace};
use crate::devtunnel::js::utf16_len;
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::{basename, is_absolute, join, relative, resolve};
use crate::forge_utils::js_trim;
use crate::language_servers::runtimes::native::{native_realpath, strip_verbatim};
use crate::ralph::json::Js;

/// The computer the request is answered on.
pub struct Machine {
    pub hostname: String,
    pub home: String,
}

/// The question for clients that only show text and options.
pub fn question(approval: &Js) -> String {
    let text = |key: &str| approval.prop(key).js_string();
    let what = if text("item") == "folder" { "folder" } else { "repository" };
    let mut place = vec![text("location")];
    if approval.prop("machine").truthy() {
        place.push(format!("on {}", text("machine")));
    }
    if approval.prop("branch").truthy() {
        place.push(format!("branch {}", text("branch")));
    }
    let place: Vec<String> = place.into_iter().filter(|part| !part.is_empty()).collect();
    format!(
        "Add the {what} {} to {}?\n\n{} ({})",
        text("name"),
        text("projectName"),
        place.join(", "),
        if approval.prop("readOnly").truthy() { "read only" } else { "read and write" }
    )
}

fn is_within(child: &str, parent: &str) -> bool {
    let rel = relative(&cwd(), parent, child);
    let up = format!("..{}", std::path::MAIN_SEPARATOR);
    rel.is_empty() || (rel != ".." && !rel.starts_with(&up) && !is_absolute(&rel))
}

fn realpath(path: &str) -> Result<String, GroupError> {
    std::fs::canonicalize(path)
        .map(|real| strip_verbatim(&real.to_string_lossy()))
        .map_err(|e| GroupError::fs(&e, "realpath", path))
}

/// The folder's real path, so the card shows where a link leads.
fn resolve_folder(machine: &Machine, input: &str, data_dir: &str) -> Result<String, GroupError> {
    let expanded = match input.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with(['/', '\\']) => {
            join(&[&machine.home, rest])
        }
        _ => input.to_owned(),
    };
    if !is_absolute(&expanded) {
        return GroupError::invalid("path must be the folder's full path");
    }
    if !node_fs::is_directory(&expanded) {
        return GroupError::invalid(format!("{expanded} is not a folder on {}", machine.hostname));
    }
    let real = realpath(&expanded)?;
    let home = realpath(&machine.home)?;
    let data =
        if node_fs::exists(data_dir) { realpath(data_dir)? } else { resolve(&cwd(), &[data_dir]) };
    if is_within(&home, &real) || is_within(&data, &real) || is_within(&real, &data) {
        return GroupError::invalid(format!(
            "{real} is too broad or holds CoC's own data; choose a folder inside it"
        ));
    }
    Ok(real)
}

/// Checks a request and describes it for the card; changes nothing.
pub fn resolve_access(
    data_dir: &str,
    registry: &Registry,
    machine: &Machine,
    project_id: &str,
    request: &Js,
) -> Result<Js, GroupError> {
    let Some(group) = read(data_dir, project_id, false) else {
        return GroupError::invalid("Project not found");
    };
    let text = |key: &str| match request.prop(key) {
        Js::Str(text) => js_trim(&text).to_owned(),
        _ => String::new(),
    };
    let (note, branch) = (text("note"), text("branch"));
    if utf16_len(&note) > DESCRIPTION_MAX {
        return GroupError::invalid(format!("description exceeds {DESCRIPTION_MAX} characters"));
    }
    let by_url = request.prop("url").truthy();
    if !branch.is_empty() && !by_url {
        return GroupError::invalid("branch goes with url only");
    }
    if !branch.is_empty() && !is_safe_branch_name(&branch) {
        return GroupError::invalid(format!("\"{branch}\" is not a valid branch name"));
    }
    let set = |text: String| if text.is_empty() { Js::Undef } else { Js::Str(text) };
    let mut approval = vec![
        ("kind", Js::str("project-access")),
        ("projectId", Js::str(project_id)),
        ("projectName", group.prop("name")),
        ("readOnly", Js::Bool(request.prop("readOnly") == Js::Bool(true))),
        ("note", set(note)),
    ];
    if by_url {
        let url = text("url");
        let repo = parse_url(&url)?;
        if let Js::Arr(items) = list(data_dir, registry, project_id, "", &Js::Undef)? {
            if items.iter().any(|i| try_parse(&i.prop("url")).is_some_and(|r| r.key == repo.key)) {
                return GroupError::invalid(format!("{} is already in this project", repo.name));
            }
        }
        approval.extend([
            ("item", Js::str(repo.kind)),
            ("name", Js::Str(repo.name)),
            ("location", Js::Str(url)),
            ("branch", set(branch)),
        ]);
        return Ok(compact(approval));
    }

    let (workspace, folder): (Option<&Workspace>, String) = if request.prop("path").truthy() {
        let folder = resolve_folder(machine, &text("path"), data_dir)?;
        let real = |root: &str| native_realpath(root).unwrap_or_else(|| resolve(&cwd(), &[root]));
        let workspace = registry
            .0
            .iter()
            .find(|ws| !ws.is_virtual && !ws.root_path.is_empty() && real(&ws.root_path) == folder);
        (workspace, folder)
    } else {
        let id = request.prop("workspaceId").js_string();
        match registry.0.iter().find(|ws| ws.id == id) {
            Some(ws) if !ws.is_virtual => (Some(ws), ws.root_path.clone()),
            _ => return GroupError::invalid(format!("\"{id}\" is not a repo workspace")),
        }
    };
    if let Some(ws) = workspace.filter(|ws| members_of(&group).contains(&ws.id)) {
        return GroupError::invalid(format!("\"{}\" is already in this project", ws.name));
    }
    // A registered clone reads as its repo; the card still shows its folder.
    let repo = try_parse(&Js::opt_str(workspace.and_then(|ws| ws.remote_url.as_deref())));
    let name = match (&repo, workspace) {
        (Some(repo), _) => repo.name.clone(),
        (None, Some(ws)) if !ws.name.is_empty() => ws.name.clone(),
        _ => basename(&folder),
    };
    approval.extend([
        ("item", Js::str(repo.map_or("folder", |repo| repo.kind))),
        ("name", Js::Str(name)),
        ("location", Js::Str(folder)),
        ("machine", Js::str(&machine.hostname)),
        ("workspaceId", Js::opt_str(workspace.map(|ws| ws.id.as_str()))),
    ]);
    Ok(compact(approval))
}

/// Whether CoC already has this repo or folder, so adding it to a project
/// needs no approval.
pub fn is_registered(registry: &Registry, approval: &Js) -> bool {
    if approval.prop("workspaceId").truthy() {
        return true;
    }
    if approval.prop("item") == Js::str("folder") {
        return false;
    }
    let Some(repo) = try_parse(&approval.prop("location")) else { return false };
    registry.0.iter().any(|ws| {
        let remote = try_parse(&Js::opt_str(ws.remote_url.as_deref()));
        !ws.is_virtual && remote.is_some_and(|remote| remote.key == repo.key)
    })
}
