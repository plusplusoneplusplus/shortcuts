//! What a chat is told about its project: the tagged prompt section naming the
//! repos, instructions and files, and the folders the provider may write or
//! only read. Was the text and access half of coc's
//! `server/workspaces/repo-group-chat-context.ts`; the caller clones missing
//! repos first and decides whether this turn repeats the section.

use super::access::build_policy;
use super::context::{list, pins_section, unlinked};
use super::file::{group_root, members_of, read, string_list};
use super::ops::resolve_members;
use super::values::{is_group_id, strings};
use super::{GroupError, Registry};
use crate::forge_skills::node_path::{basename, join};
use crate::forge_utils::js_trim;
use crate::language_servers::runtimes::native::native_realpath;
use crate::ralph::json::Js;
use crate::workspaces::project_files;

type Outcome = Result<Js, GroupError>;

/// Tag wrapping the section in the outgoing prompt.
pub const CONTEXT_TAG: &str = "repo_group_context";

/// How a sandbox chat opens PRs, and what happens to the sandbox once they
/// merge. After a PR is open, CoC's Auto-fix monitor waits for CI, so the
/// thread must not.
pub const SANDBOX_PULL_REQUESTS: &str =
    "This chat runs in a sandbox. The folders above its own belong to other work and hold no \
    instructions for this chat; its instructions are in its own repos. Before you push or open \
    a pull request, run the repo's lint, typecheck and tests, and push only when each exits 0. \
    Judge them by exit code: piping into `tail` or `head` returns that command's status, so use \
    `set -o pipefail` or check `${PIPESTATUS[0]}`. When you open a pull request, prefer the \
    create_pull_request tool to link the PR to this thread. If unavailable or unsuccessful, you may use `gh pr create`, \
    `az repos pr create`, the provider API or another authorized method. Verify no PR already \
    exists before retrying; report the PR URL and any binding or automation limitations. Once \
    every PR from this sandbox has merged or closed and the thread is idle, CoC closes the \
    sandbox to free its slot (the branch is kept, and a new message brings it back). When \
    create_pull_request reports Auto-fix enabled, CoC watches the PR and wakes this thread if \
    a CI check fails or it gets a merge conflict (not when CI passes or it merges), so do not \
    wait for CI once the PR is open: go on with any remaining work for the task, or end your \
    turn; never sleep or poll `gh pr checks` to wait for CI.";

/// A thread once read "never add commits to the merged branch" next to a repo
/// rule "never switch branches" and stalled, asking for a fresh workspace.
/// Those rules guard a user's own checkout and an open PR's branch; this
/// switch is the expected way on.
pub const SANDBOX_FRESH_BRANCH: &str =
    "This branch switch is expected and needs no approval: rules that say never to switch \
    branches (a repo's AGENTS.md, or an earlier CI-fix or conflict-repair turn) protect a \
    user's own checkout or an open PR's branch, not this sandbox after its PR merged. Do not \
    stop or ask for a fresh workspace; create the branch and carry on, and open the next PR \
    from it.";

fn context(sections: Vec<String>, writable: Js, read_only: Js) -> Js {
    let body = sections.join("\n\n");
    Js::obj(vec![
        ("promptBlock", Js::Str(format!("<{CONTEXT_TAG}>\n{body}\n</{CONTEXT_TAG}>"))),
        ("additionalDirectories", writable),
        ("readOnlyDirectories", read_only),
    ])
}

fn instructions_section(instructions: &Js) -> Option<String> {
    instructions.truthy().then(|| {
        format!(
            "Project instructions (the user's standing rules for every chat in this project; follow them):\n{}",
            js_trim(&instructions.js_string())
        )
    })
}

/// The folder of a project's shared files.
pub fn files_root(data_dir: &str, id: &str) -> String {
    join(&[&group_root(data_dir, id), "files"])
}

fn files_section(root: &str, group: &Js) -> String {
    project_files::context_section(root, &string_list(&group.prop("pinnedFiles")))
}

fn array(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

/// A chat in the project itself. `clone_failures` are the repos (`name`,
/// `error`) that could not be cloned for it. `undefined` when the project
/// does not exist.
pub fn project(
    data_dir: &str,
    registry: &Registry,
    id: &str,
    hostname: &str,
    clone_failures: &Js,
) -> Outcome {
    let Some(group) = read(data_dir, id, false) else { return Ok(Js::Undef) };
    let run_on = group.prop("runOn");
    let not_here: Vec<String> = if run_on.truthy() {
        let line = |entry: Js| {
            let url = entry.prop("url").js_string();
            format!("- {url}: not cloned on this computer; threads in sandboxes check it out")
        };
        unlinked(&group).into_iter().map(line).collect()
    } else {
        let line = |failure: Js| {
            let text = |key: &str| failure.prop(key).js_string();
            format!("- {}: could not be cloned ({})", text("name"), text("error"))
        };
        array(clone_failures.clone()).into_iter().map(line).collect()
    };
    let policy = build_policy(&resolve_members(data_dir, registry, id, false)?)?;
    let members: Vec<String> = array(policy.prop("liveMembers"))
        .iter()
        .map(|member| {
            let text = |key: &str| member.prop(key).js_string();
            let access = if member.prop("readOnly").truthy() { "read-only" } else { "read-write" };
            let line = format!(
                "- {} [{access}]: {} [workspace_id={}]",
                text("name"),
                text("rootPath"),
                text("workspaceId")
            );
            match member.prop("description") {
                Js::Str(note) if !js_trim(&note).is_empty() => {
                    format!("{line} — {}", js_trim(&note))
                }
                _ => line,
            }
        })
        .collect();
    let mut sections = Vec::new();
    if !members.is_empty() {
        let name = group.prop("name").js_string();
        sections.push(format!("Project \"{name}\" members:\n{}", members.join("\n")));
    }
    if !not_here.is_empty() {
        sections
            .push(format!("Project repos not available in this chat:\n{}", not_here.join("\n")));
    }
    if run_on.truthy() {
        let server = run_on.prop("serverId").js_string();
        sections.push(format!("New threads run in sandboxes on server `{server}` (the project's \"Run chats on\"; `local` is this computer)."));
    }
    sections.extend(instructions_section(&group.prop("instructions")));
    // These chats run in the project's folder, which holds the files folder:
    // it needs no extra directory grant.
    sections.push(files_section(&files_root(data_dir, id), &group));
    if group.prop("repoPins").truthy() {
        sections.extend(pins_section(&list(data_dir, registry, id, hostname, &Js::Undef)?));
    }
    Ok(context(sections, policy.prop("writableDirectories"), policy.prop("readOnlyDirectories")))
}

/// A chat opened directly in a repo that belongs to projects: their read-only
/// members stay read-only here too. The chat's own repo is never listed (it
/// was opened to work in), and nothing else of the project is granted.
/// `undefined` when no project marks another repo read-only.
pub fn member_repo(data_dir: &str, registry: &Registry, workspace_id: &str) -> Outcome {
    if registry.get(workspace_id).is_none() {
        return Ok(Js::Undef);
    }
    let mut read_only: Vec<(String, String)> = Vec::new();
    for ws in registry.0.iter().filter(|ws| is_group_id(&ws.id)) {
        let Some(group) = read(data_dir, &ws.id, false) else { continue };
        if !members_of(&group).iter().any(|id| id == workspace_id) {
            continue;
        }
        for member in array(resolve_members(data_dir, registry, &ws.id, false)?) {
            let itself = member.prop("workspaceId") == Js::str(workspace_id);
            if !member.prop("readOnly").truthy() || member.prop("stale").truthy() || itself {
                continue;
            }
            let Some(root) = native_realpath(&member.prop("rootPath").js_string()) else {
                continue;
            };
            if read_only.iter().any(|(known, _)| *known == root) {
                continue;
            }
            let name = match member.prop("name") {
                Js::Str(name) => name,
                _ => basename(&root),
            };
            read_only.push((root, name));
        }
    }
    if read_only.is_empty() {
        return Ok(Js::Undef);
    }
    let lines: Vec<String> =
        read_only.iter().map(|(root, name)| format!("- {name} [read-only]: {root}")).collect();
    let section = format!(
        "Repos this chat must not change (read-only in this repo's project):\n{}",
        lines.join("\n")
    );
    let roots = strings(read_only.into_iter().map(|(root, _)| root));
    Ok(context(vec![section], Js::Arr(Vec::new()), roots))
}

/// The project repos a sandbox has not checked out yet, and how to add one.
fn available_section(sandbox: &Js) -> Option<String> {
    let available = array(sandbox.prop("available"));
    if sandbox.prop("status") != Js::str("ready") || available.is_empty() {
        return None;
    }
    let names: Vec<String> =
        array(sandbox.prop("repos")).iter().map(|repo| repo.prop("name").js_string()).collect();
    let rows: Vec<String> = available
        .iter()
        .map(|repo| {
            let access = if repo.prop("readOnly").truthy() { " [read-only]" } else { "" };
            format!("- {}{access}: {}", repo.prop("name").js_string(), repo.prop("url").js_string())
        })
        .collect();
    Some(format!(
        "This sandbox has checked out {}. The project's other repos are not checked out yet:\n{}\n\
         Call add_sandbox_repo with a repo's name only when the task needs to read or change it; \
         it lands next to the others, on the same branch.",
        names.join(", "),
        rows.join("\n")
    ))
}

/// New work after a sandbox PR merged goes on a fresh branch from the latest
/// base: the merged branch's old commits would show up again in a new PR, or
/// conflict with their squashed copies. Listed while the repo's recorded PR is
/// the merged one, so it leaves once the thread opens another PR.
fn merged_section(sandbox: &Js) -> Option<String> {
    let rows: Vec<String> = array(sandbox.prop("repos"))
        .iter()
        .filter(|repo| {
            let state = repo.prop("pullRequest").prop("state");
            !repo.prop("readOnly").truthy() && state == Js::str("merged")
        })
        .map(|repo| {
            let base = repo.prop("baseRef");
            format!(
                "- {}: {} merged. Before any new change, run `git fetch origin` and \
                 `git switch -c <new-branch> origin/{}` in {} \
                 (then `git submodule update --init --recursive` if it has submodules).",
                repo.prop("name").js_string(),
                repo.prop("pullRequest").prop("url").js_string(),
                if base.is_nullish() { "HEAD".to_owned() } else { base.js_string() },
                repo.prop("path").js_string()
            )
        })
        .collect();
    if rows.is_empty() {
        return None;
    }
    let branch = sandbox.prop("branch").js_string();
    Some(format!(
        "Pull requests from this sandbox's branch `{branch}` have merged. Start new work on a \
         fresh branch from the latest base; never add commits to `{branch}` or reopen its PR:\n\
         {}\n{SANDBOX_FRESH_BRANCH}",
        rows.join("\n")
    ))
}

/// Where the thread was before it moved to this computer. What its session
/// remembers of that place no longer holds.
fn moved_section(sandbox: &Js) -> Option<String> {
    let from = sandbox.prop("movedFrom");
    from.truthy().then(|| {
        format!(
            "This thread moved here from another computer ({}) and works on this one ({}) now. \
             Its files came along, uncommitted changes and Git-ignored files included, unless the \
             user left one out: what was in `{}` is in `{}`. Nothing else of that computer is \
             here: programs that ran there, files outside that folder and installed tools. \
             Dependencies and build output may need to be installed or built again.",
            from.prop("os").js_string(),
            std::env::consts::OS,
            from.prop("rootPath").js_string(),
            sandbox.prop("rootPath").js_string(),
        )
    })
}

/// A sandbox thread's chat: whether it moved here, the repos it can still add, its project's
/// instructions (live when this server made the sandbox for its own project,
/// else the copy sent with the create request) and, when the sandbox is local,
/// the project files folder. `undefined` when there is nothing to tell.
pub fn sandbox(data_dir: &str, sandbox: &Js) -> Js {
    let origin = sandbox.prop("origin");
    let project_id = origin.prop("project");
    let local = sandbox.prop("local").truthy() && project_id.truthy();
    let project_id = if local { project_id.js_string() } else { String::new() };
    let project = read(data_dir, &project_id, false);

    let mut sections: Vec<String> =
        moved_section(sandbox).into_iter().chain(available_section(sandbox)).collect();
    if array(sandbox.prop("repos")).iter().any(|repo| !repo.prop("readOnly").truthy()) {
        sections.push(SANDBOX_PULL_REQUESTS.to_owned());
    }
    sections.extend(merged_section(sandbox));
    let instructions = project.as_ref().unwrap_or(&origin).prop("instructions");
    sections.extend(instructions_section(&instructions));
    let mut writable = Vec::new();
    if let Some(project) = &project {
        let root = files_root(data_dir, &project_id);
        if std::fs::create_dir_all(&root).is_ok() {
            sections.push(files_section(&root, project));
            writable.push(root);
        }
    }
    if sections.is_empty() {
        return Js::Undef;
    }
    context(sections, strings(writable), Js::Arr(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_thread_that_moved_is_told_its_old_and_new_folder() {
        let stayed = Js::parse(r#"{"rootPath":"/b/new"}"#).unwrap();
        assert_eq!(moved_section(&stayed), None);
        let moved = r#"{"rootPath":"/b/new","movedFrom":{"rootPath":"/a/old","os":"macos"}}"#;
        let said = moved_section(&Js::parse(moved).unwrap()).unwrap();
        assert!(said.contains("another computer (macos)"), "{said}");
        assert!(said.contains("in `/a/old` is in `/b/new`"), "{said}");
    }
}
