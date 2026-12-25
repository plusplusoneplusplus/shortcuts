//! Starting a thread: where it runs, which repos its sandbox gets, what the
//! chat is told, and the link that remembers it.

use super::links::{filled, given, now_iso};
use super::LOCAL_SERVER;
use crate::devtunnel::js::utf16_prefix;
use crate::llm_tools::{is, items, some, trimmed, when, ToolError};
use crate::ralph::json::Js;
use crate::repo_groups::context::unlinked_id;
use crate::sandbox_manager::key_of;
use crate::sandbox_repo_url::parse;

/// The title is the message's first line, at most this long.
const TITLE_MAX: usize = 80;

/// A request the server turns down, with its HTTP status.
fn refusal(status: u16, message: &str) -> Js {
    let refusal = given(vec![("status", Js::Num(status.into())), ("message", Js::str(message))]);
    given(vec![("refusal", refusal)])
}

/// The key two URLs of the same repo share; the trimmed text for anything else.
fn repo_key(url: &str) -> String {
    parse(url).map_or_else(|_| crate::schedules::js_trim(url).to_owned(), |repo| key_of(&repo))
}

/// `{ content, mode, serverId, environmentId? }` for `{ request, group }`.
pub fn place(args: &Js) -> Js {
    let (request, group) = (args.prop("request"), args.prop("group"));
    let content = request.prop("content");
    let content = trimmed(&content);
    if content.is_empty() {
        return refusal(400, "content is required");
    }
    if !group.truthy() {
        return refusal(404, "Project not found");
    }
    let named = request.prop("serverId");
    let named = trimmed(&named);
    let server =
        if named.is_empty() { group.prop("runOn").prop("serverId") } else { Js::str(named) };
    if !server.truthy() {
        return refusal(400, "This project runs its chats in the project folder, not in sandboxes");
    }
    // Environments are this server's own: a remote host gets none.
    let environment = when(is(&server, LOCAL_SERVER), some(group.prop("environmentId")));
    let mode = if is(&request.prop("mode"), "ask") { "ask" } else { "autopilot" };
    given(vec![
        ("content", Js::str(content)),
        ("mode", Js::str(mode)),
        ("serverId", server),
        ("environmentId", environment),
    ])
}

/// One repo of the project, and where its ignored files are copied from.
struct Repo {
    request: Js,
    copy: Js,
}

impl Repo {
    fn by_url(entry: &Js, base_ref: &str) -> Repo {
        let request = given(vec![
            ("url", entry.prop("url")),
            ("baseRef", some(entry.prop(base_ref))),
            ("readOnly", when(entry.prop("readOnly").truthy(), Js::Bool(true))),
        ]);
        Repo { request, copy: Js::Null }
    }
}

fn copy_from(root: Js, patterns: Js) -> Js {
    given(vec![("from", root), ("patterns", patterns)])
}

/// The repos of a new sandbox and the request with the project's default
/// model, for `{ request, group, workspaces, environment?, content }`.
/// `checkoutCopy` has one entry per checked-out repo, null for none.
pub fn repos(args: &Js) -> Js {
    let (request, group) = (args.prop("request"), args.prop("group"));
    let workspaces = args.prop("workspaces");
    let mut repos: Vec<Repo> = Vec::new();
    // Folders with no remote stay on the project's computer: the thread is
    // told they are not in its sandbox.
    let mut folders: Vec<String> = Vec::new();
    // The repo the caller named, checked out first: a member by its id, or any
    // by its URL with the branch to start from (`mainRepo`).
    let mut main: Option<usize> = None;
    let explicit = request.prop("repos");
    if !items(&explicit).is_empty() {
        repos.extend(items(&explicit).iter().map(|repo| Repo::by_url(repo, "baseRef")));
    } else {
        let (setups, remotes) = (group.prop("sandboxSetup"), group.prop("remoteRepos"));
        let read_only = group.prop("readOnlyMembers");
        for member in items(&group.prop("members")) {
            let id = member.js_string();
            let workspace = items(&workspaces)
                .iter()
                .find(|ws| ws.prop("id").strict_eq(member))
                .cloned()
                .unwrap_or(Js::Undef);
            let url = workspace.prop("remoteUrl");
            let url = trimmed(&url);
            if url.is_empty() {
                let name = workspace.prop("name");
                folders.push(if name.is_nullish() { id } else { name.js_string() });
                continue;
            }
            let setup = setups.prop(&id);
            let branch = items(&remotes)
                .iter()
                .find(|entry| entry.prop("workspaceId").strict_eq(member))
                .map_or(Js::Undef, |entry| entry.prop("branch"));
            if member.strict_eq(&request.prop("mainWorkspaceId")) {
                main = Some(repos.len());
            }
            let locked = items(&read_only).iter().any(|other| other.strict_eq(member));
            let mut patterns = setup.prop("copy");
            if patterns.is_nullish() {
                patterns = args.prop("environment").prop("repos").prop(&repo_key(url)).prop("copy");
            }
            let root = workspace.prop("rootPath");
            repos.push(Repo {
                request: given(vec![
                    ("url", Js::str(url)),
                    ("baseRef", some(branch)),
                    ("readOnly", when(locked, Js::Bool(true))),
                    ("setupCommand", some(setup.prop("command"))),
                ]),
                copy: if root.truthy() && !items(&patterns).is_empty() {
                    copy_from(root, patterns)
                } else {
                    Js::Null
                },
            });
        }
        // Repos the project names by URL with no checkout on this computer:
        // the sandbox clones them itself.
        let by_url = items(&remotes).iter().filter(|entry| !entry.prop("workspaceId").truthy());
        repos.extend(by_url.map(|entry| {
            let mut repo = Repo::by_url(entry, "branch");
            let setup = unlinked_id(entry).map_or(Js::Undef, |id| setups.prop(&id));
            if let Js::Str(command) = some(setup.prop("command")) {
                repo.request.set("setupCommand", Js::Str(command));
            }
            repo
        }));
    }
    if repos.is_empty() {
        return if folders.is_empty() {
            refusal(400, "Add a repo to the project first")
        } else {
            refusal(
                400,
                &format!(
                    "Folders stay on this computer, so a sandbox needs a repo with a remote URL. \
                     This project has only: {}",
                    folders.join(", ")
                ),
            )
        };
    }
    // Only the main repo (the one named, else the first writable one) is
    // checked out up front; the chat adds the others when it needs them.
    let named = request.prop("mainRepo");
    if named.truthy() {
        let want = repo_key(&named.prop("url").js_string());
        let is_it = |repo: &Repo| repo_key(&repo.request.prop("url").js_string()) == want;
        main = repos.iter().position(|repo| is_it(repo) && !repo.request.prop("readOnly").truthy());
        let Some(at) = main else {
            return refusal(400, &format!("The project has no writable repo {want}"));
        };
        if named.prop("baseRef").truthy() {
            repos[at].request.set("baseRef", named.prop("baseRef"));
        }
    }
    let main = main
        .or_else(|| repos.iter().position(|repo| !repo.request.prop("readOnly").truthy()))
        .unwrap_or(0);
    let main = repos.remove(main);
    let request = with_default_model(&request, &group.prop("models").prop("threads"));
    let title = request.prop("title");
    let title = match trimmed(&title) {
        "" => args.prop("content").js_string().split('\n').next().unwrap_or_default().to_owned(),
        title => title.to_owned(),
    };
    given(vec![
        ("checkout", Js::Arr(vec![main.request])),
        ("checkoutCopy", Js::Arr(vec![main.copy])),
        ("available", Js::Arr(repos.into_iter().map(|repo| repo.request).collect())),
        ("folders", Js::Arr(folders.into_iter().map(Js::Str).collect())),
        ("title", Js::Str(utf16_prefix(&title, TITLE_MAX))),
        ("request", request),
    ])
}

/// A thread that names no model gets the project's default thread model. Auto
/// routing leaves the provider open but keeps the tier: without it the chat
/// runs the provider's unnamed default model, and Copilot then refuses image
/// attachments.
fn with_default_model(request: &Js, preset: &Js) -> Js {
    let named = ["provider", "model", "effortTier"].iter().any(|key| request.prop(key).truthy());
    if named || !preset.truthy() {
        return request.clone();
    }
    let routed = preset.prop("autoProviderRouting").truthy();
    let mut patch = Vec::new();
    if !routed && preset.prop("provider").truthy() {
        patch.push(("provider", preset.prop("provider")));
    }
    if preset.prop("effortTier").truthy() {
        patch.push(("effortTier", preset.prop("effortTier")));
    } else if !routed && preset.prop("model").truthy() {
        patch.push(("model", preset.prop("model")));
        patch.push(("reasoningEffort", preset.prop("reasoningEffort")));
    }
    request.spread(patch)
}

/// What every chat of the sandbox is told, for `{ folders, pins, instructions? }`
/// with `pins` as `{ name, files }` per repo; `""` for nothing.
pub fn instructions(args: &Js) -> Js {
    let folders: Vec<String> = items(&args.prop("folders")).iter().map(Js::js_string).collect();
    // Named by repo: the sandbox checks the repos out at its own paths.
    let pins: Vec<String> = items(&args.prop("pins"))
        .iter()
        .flat_map(|repo| {
            let name = repo.prop("name").js_string();
            items(&repo.prop("files"))
                .iter()
                .map(|file| format!("- {name}: {}", file.js_string()))
                .collect::<Vec<_>>()
        })
        .collect();
    let mut parts = Vec::new();
    if !folders.is_empty() {
        parts.push(format!(
            "These project folders stay on the project's computer and are not in this sandbox: {}.",
            folders.join(", ")
        ));
    }
    if !pins.is_empty() {
        parts.push(format!("Pinned repo files (read them before you start):\n{}", pins.join("\n")));
    }
    let own = args.prop("instructions");
    if own.truthy() {
        parts.push(own.js_string());
    }
    Js::Str(parts.join("\n\n"))
}

/// The chat options of `request` that are set.
fn chat_options(request: &Js) -> Vec<(&'static str, Js)> {
    let text = |key| match request.prop(key) {
        Js::Str(text) if !text.is_empty() => Js::Str(text),
        _ => Js::Undef,
    };
    vec![
        ("autoCompact", some(request.prop("autoCompact"))),
        ("provider", some(request.prop("provider"))),
        ("model", some(request.prop("model"))),
        ("reasoningEffort", text("reasoningEffort")),
        ("effortTier", text("effortTier")),
        ("timeZone", text("timeZone")),
    ]
}

/// The first message a host queues itself, for `{ request, content, mode, attachments }`.
pub fn first_chat(args: &Js) -> Js {
    let mut entries = vec![("content", args.prop("content")), ("mode", args.prop("mode"))];
    entries.extend(chat_options(&args.prop("request")));
    entries.push(("attachments", filled(args.prop("attachments"))));
    given(entries)
}

/// The link of a new thread, stored before its server is asked for a sandbox.
/// `ask` is the request, kept until the server answers.
pub fn new_link(args: &Js, ctx: &Js) -> Result<Js, ToolError> {
    let request = args.prop("request");
    let (content, mode, server) = (args.prop("content"), args.prop("mode"), args.prop("serverId"));
    let stamp = now_iso(ctx)?;
    let parent = some(request.prop("parentProcessId"));
    let skipped: Vec<String> =
        items(&args.prop("skippedSkills")).iter().map(Js::js_string).collect();
    let skipped = when(
        !skipped.is_empty(),
        Js::Str(format!("Skipped unavailable auto-detected skills: {}.", skipped.join("; "))),
    );
    // Only new threads a chat starts report back; older links are never backfilled.
    let report = when(
        parent.truthy() && args.prop("reports").truthy(),
        given(vec![("state", Js::str("watching"))]),
    );
    // How the thread was started (no uploads), so a lost one can start again.
    let set = |key: &'static str| (key, some(request.prop(key)));
    let start = given(vec![
        ("content", content.clone()),
        ("mode", mode.clone()),
        set("autoCompact"),
        set("provider"),
        set("model"),
        set("reasoningEffort"),
        set("effortTier"),
        set("timeZone"),
        set("title"),
        set("parentProcessId"),
        set("repos"),
        set("mainWorkspaceId"),
        set("mainRepo"),
        ("serverId", server.clone()),
    ]);
    let on_host = args.prop("firstChatOnHost").truthy();
    let mut pending = vec![
        ("content", content),
        ("mode", mode),
        ("attachments", filled(request.prop("attachments"))),
    ];
    pending.extend(chat_options(&request));
    pending.push(("attachmentPaths", filled(args.prop("attachmentPaths"))));
    pending.push(("imageIds", some(args.prop("imageIds"))));
    Ok(given(vec![
        ("id", args.prop("id")),
        ("projectId", args.prop("projectId")),
        ("serverId", server),
        // Filled in once the server has made the sandbox.
        ("sandboxId", Js::str("")),
        ("workspaceId", Js::str("")),
        ("title", args.prop("title")),
        ("state", Js::str("preparing")),
        ("createdAt", stamp.clone()),
        ("updatedAt", stamp),
        ("attachmentWarning", some(args.prop("attachmentWarning"))),
        ("skillSnapshotWarning", skipped),
        ("parentProcessId", parent),
        ("report", report),
        ("startRequest", start),
        ("firstChatOnHost", when(on_host, Js::Bool(true))),
        ("pending", when(!on_host, given(pending))),
        ("ask", args.prop("ask")),
    ]))
}

/// The project's own setup for its repo `url`: the ignored files to copy in
/// from the project folder, for `{ url, group, workspaces }`.
pub fn copy_source(args: &Js) -> Js {
    let (group, members) = (args.prop("group"), args.prop("group").prop("members"));
    let want = repo_key(&args.prop("url").js_string());
    for workspace in items(&args.prop("workspaces")) {
        let (id, url) = (workspace.prop("id"), workspace.prop("remoteUrl"));
        if !items(&members).iter().any(|member| member.strict_eq(&id))
            || !url.truthy()
            || repo_key(&url.js_string()) != want
        {
            continue;
        }
        let patterns = group.prop("sandboxSetup").prop(&id.js_string()).prop("copy");
        let root = workspace.prop("rootPath");
        return when(patterns.truthy() && root.truthy(), copy_from(root, patterns));
    }
    Js::Undef
}

/// The project folder each sandbox repo's work goes to, as `[name, folder]`
/// pairs: the member with the same repo URL. For `{ members, workspaces, repos }`.
pub fn apply_folders(args: &Js) -> Js {
    let workspaces = args.prop("workspaces");
    let mut folders: Vec<(String, Js)> = Vec::new();
    for member in items(&args.prop("members")) {
        let Some(workspace) = items(&workspaces).iter().find(|ws| ws.prop("id").strict_eq(member))
        else {
            continue;
        };
        let (root, url) = (workspace.prop("rootPath"), workspace.prop("remoteUrl"));
        let Js::Str(url) = url else { continue };
        let Ok(parsed) = parse(&url) else { continue };
        let key = key_of(&parsed);
        if root.truthy() && !folders.iter().any(|(known, _)| *known == key) {
            let folder = given(vec![("name", workspace.prop("name")), ("path", root)]);
            folders.push((key, folder));
        }
    }
    let repos = args.prop("repos");
    let pairs = items(&repos).iter().filter_map(|repo| {
        let key = key_of(&parse(&repo.prop("url").js_string()).ok()?);
        let (_, folder) = folders.iter().find(|(known, _)| *known == key)?;
        Some(Js::Arr(vec![repo.prop("name"), folder.clone()]))
    });
    Js::Arr(pairs.collect())
}
