//! The pure half of coc's `server/executors/chat-turn-context-builder.ts`:
//! the project thread guidance, the turn's tool guidance and prompt prefix
//! assembly, the canvas extension catalog, the `/browser` command check and
//! note, and whether an orchestrator's thread list goes out in full. coc
//! keeps building the tools, the store reads and writes and the extension
//! discovery.

use super::compaction::has_compaction_since;
use super::{get, is_js_whitespace, js_trim};
use serde_json::Value as Json;

/// How project threads and orchestrators publish documents (shown on their
/// Threads rows).
pub const PROJECT_ARTIFACT_GUIDANCE: &str = concat!(
    "Artifacts: when you write a plan, design, report, spec, findings or other document the user will read or review, ",
    "save it with `write_artifact` (kind markdown, or html for a page) rather than as a repo file or a long reply. ",
    "Keep updating that same artifact (pass its artifactId) as it changes, and name it in one line in your reply: ",
    "it shows on this thread's row in the project's Threads list. Code changes still go in the repo."
);

/// Project threads show what a user-visible change looks like (desktop, web
/// or iOS alike).
pub const UI_SCREENSHOT_GUIDANCE: &str = concat!(
    "Screenshots: when you change something a user sees (UI or feature behavior), show it. ",
    "Screenshot the real app if you can and save the image with `save_artifact_file`; if you can't run it ",
    "(e.g. no simulator here), make a quick mock of the new look as an html artifact and call it a mock. Name it in your reply."
);

macro_rules! thread_blocked_guidance {
    () => {
        concat!(
            "Blocked on the user: when you stop because only the user can unblock you ",
            "(an approval, access, a credential, a machine or tool you cannot reach, or a choice that is theirs), ",
            "post that need with `ask_user` (or `request_decision` for a choice between options) before you end the turn, so the thread shows as Needs you. ",
            "A need written only in your reply leaves the thread Idle and the user will not see that it waits on them."
        )
    };
}

/// Some agents see CoC's tools only by searching for them, so the project chat
/// has to be told that this one exists. Shown only while the chat has it.
pub const LINKED_PULL_REQUESTS_GUIDANCE: &str = concat!(
    "Linked pull requests: when the user asks for linked or stacked pull requests, or a large task splits into pieces that build on each other, ",
    "call `propose_linked_pull_requests` with the parts (search your tools for it if you don't see it). ",
    "It posts the card the user starts the work from. A plan in a reply or an artifact starts nothing, so never write one instead."
);

/// The same for moving a thread to another computer.
pub const MOVE_THREAD_GUIDANCE: &str = concat!(
    "Moving a thread: when the user asks to move or continue a thread on another computer, or to bring it back, ",
    "call `move_thread` (search your tools for it if you don't see it). Do not start a new thread there instead. ",
    "Never move a thread unless the user asked; suggest it."
);

/// The thread list shows a thread as Needs you only while it has an open
/// question or decision card. A blocker written only in the final reply
/// leaves the thread Idle, so the user never sees it waits on them.
pub const THREAD_BLOCKED_GUIDANCE: &str = thread_blocked_guidance!();

/// A project thread's final reply goes back to the project chat as its
/// result, and the orchestrator relays it to the user: short by default,
/// like the orchestrator's own replies.
pub const THREAD_REPLY_GUIDANCE: &str = concat!(
    "Final reply: your last reply goes back to the project chat as this thread's result, and the user reads it there. ",
    "Keep it short by default: 2-4 plain sentences on what changed, the PR link and its state (for example auto-merge on), and anything the user must do. ",
    "No headings or long bullet lists; detail belongs in the PR description or an artifact. ",
    "If the user asked for short updates, keep it shorter still; write a longer report only when the user asks for one. ",
    "Say each thing once: never repeat what is done or what is left in a second paragraph. ",
    thread_blocked_guidance!()
);

/// A project thread given a task too big for one PR works through it in
/// slices until the user's own done criteria hold, instead of stopping after
/// the first slice and leaving the next step to the user.
pub const THREAD_SLICES_GUIDANCE: &str = concat!(
    "Large tasks: when the task is too big for one PR, do it in slices (one PR each) and keep going until the user's own done criteria are met ",
    "(for example \"a library only counts once its old code is deleted\"); one slice is not the result. ",
    "One PR at a time: base every PR on the default branch, never on another open PR's branch (a stacked PR gets only light CI). ",
    "Once a slice's PR is open, you may start the next slice locally, but open its PR only after the previous one merged, ",
    "on a branch rebased onto the latest default branch. ",
    "Every slice works in this same checkout: once the previous PR merged, start the next slice with `git fetch origin && git switch -c <new branch> origin/<default branch>`. ",
    "That is the expected way, not a branch switch to avoid, so do not ask the user about it or for a new sandbox. ",
    "Do not add a git worktree per slice: each one needs its own install and build and fills the disk. ",
    "After creating or switching a branch in a repo with a .gitmodules, run `git submodule update --init --recursive`. ",
    "Never push a new slice onto a PR that is already open: each push restarts its full CI, so it can never merge, and its title stops matching. ",
    "Push to an open PR only to fix its CI or review comments; if its scope changes anyway, update its title and description. ",
    "A small machine, slow builds or a long session are not reasons to stop; go slower instead. ",
    "End your turn before the criteria are met only when you are truly blocked or the user must decide something, and then say exactly what you need. ",
    "If a message tells you to continue, pick up the next slice. ",
    "A message that reaches you mid-turn comes before the next slice: read it and do what it asks first, even if it changes or stops the plan."
);

/// iOS threads once left their own simulators booted after their work was
/// done (five at once on one Mac).
pub const THREAD_CLEANUP_GUIDANCE: &str = concat!(
    "Cleanup: once your work or PR is done, shut down and delete the heavyweight things you created ",
    "(iOS simulators, emulators, Docker containers, background dev servers). Never touch ones you did not create."
);

/// A new thread's first message is the task the project chat delegated to
/// it. Wording such as "start ..." or "run it on the MacBook" once read as a
/// request to start a thread, and the thread sent its task back.
pub const THREAD_OWN_TASK_GUIDANCE: &str = concat!(
    "Your task: you are the thread the project chat started for this work. ",
    "Your first message is your own task, even when it says to start, port or run something on a machine: do it yourself here. ",
    "Never send your own task back to the project chat."
);

/// Hosts can be headless or have a locked screen (for example a Mac
/// overnight); a thread once blocked on the user to unlock it for unrelated
/// GUI tests. Another stopped before opening its PR to ask about failures
/// that were already on the default branch, on a card that named none of
/// them.
pub const THREAD_TESTS_GUIDANCE: &str = concat!(
    "Tests: run the tests related to your change. ",
    "When GUI-only tests (WebView, Electron, headed browser) cannot run on this host (no display, locked screen), skip them locally and let CI cover them. ",
    "Never ask the user to unlock a screen or keep a display awake. ",
    "Tests that also fail without your change (on the default branch) are not yours: do not fix them in this PR and do not ask the user about them. ",
    "Open the PR anyway, list those failures in its description, and let CI decide; ask only when CI fails because of your change. ",
    "Whenever you do ask about tests, name each failing test and its error in the question."
);

/// The tool a project thread resolves itself with.
pub const THREAD_RESOLVE_TOOL: &str = "set_thread_resolved";

/// How project threads are told to use [`THREAD_RESOLVE_TOOL`].
pub const THREAD_RESOLVE_GUIDANCE: &str = concat!(
    "Resolving: when your work is finished and nothing is left for the user or you, ",
    "call `set_thread_resolved` (for a simple fix or change, right after you open or merge its PR). ",
    "The thread then resolves once this turn ends and all its PRs have merged. ",
    "Do not call it when follow-ups may come: a design, doc or artifact the user still has to review, open questions, ",
    "or a plan with more PRs to come. If new work arrives after you called it, call it again with resolved: false."
);

/// Lets the user watch and comment on a page while the agent builds it. Browser
/// mode (`/browser`) has its own prompt.
pub const OPEN_PAGE_GUIDANCE: &str = concat!(
    "Web pages: when you build or change a page that a local dev server shows, open it with `browser` (action open) as soon as it runs, ",
    "so the user can watch it beside the chat and comment on it. If it is already open in a tab, use that tab. ",
    "The user may be typing: click or type in the page only when the task needs it. If the browser is not available, go on without it."
);

/// Added to [`OPEN_PAGE_GUIDANCE`] where the server runs the chat's app.
pub const APP_PREVIEW_GUIDANCE: &str = concat!(
    "App preview: when you change an app with a web page, start it with `app_preview` instead of a shell command. ",
    "The user then sees it beside the chat, and it stops with the chat. Click through what you changed with `browser` before you call it done."
);

/// What the chat of a commit is told of `add_diff_comment`.
pub const ADD_DIFF_COMMENT_GUIDANCE: &str = concat!(
    "You have access to the `add_diff_comment` tool. ",
    "Use it to leave review comments anchored to specific lines in the commit diff. ",
    "When you identify bugs, issues, suggestions, or noteworthy patterns, call this tool ",
    "with the file path, line numbers, and your comment. The comment will appear in the ",
    "diff review panel for the user to browse and manage."
);

/// The guidance constants by their old export names, in declaration order.
pub const GUIDANCE: [(&str, &str); 12] = [
    ("PROJECT_ARTIFACT_GUIDANCE", PROJECT_ARTIFACT_GUIDANCE),
    ("UI_SCREENSHOT_GUIDANCE", UI_SCREENSHOT_GUIDANCE),
    ("THREAD_BLOCKED_GUIDANCE", THREAD_BLOCKED_GUIDANCE),
    ("THREAD_REPLY_GUIDANCE", THREAD_REPLY_GUIDANCE),
    ("THREAD_SLICES_GUIDANCE", THREAD_SLICES_GUIDANCE),
    ("THREAD_CLEANUP_GUIDANCE", THREAD_CLEANUP_GUIDANCE),
    ("THREAD_OWN_TASK_GUIDANCE", THREAD_OWN_TASK_GUIDANCE),
    ("THREAD_TESTS_GUIDANCE", THREAD_TESTS_GUIDANCE),
    ("THREAD_RESOLVE_GUIDANCE", THREAD_RESOLVE_GUIDANCE),
    ("OPEN_PAGE_GUIDANCE", OPEN_PAGE_GUIDANCE),
    ("APP_PREVIEW_GUIDANCE", APP_PREVIEW_GUIDANCE),
    ("ADD_DIFF_COMMENT_GUIDANCE", ADD_DIFF_COMMENT_GUIDANCE),
];

/// One installed canvas extension, as the catalog lists it.
pub struct CanvasExtension<'a> {
    pub extension_key: &'a str,
    pub description: Option<&'a str>,
}

/// `value.replace(/\s+/g, ' ').trim()`.
fn one_line(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut in_space = false;
    for c in value.chars() {
        if is_js_whitespace(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    js_trim(&out).to_owned()
}

/// The catalog appended to the tool guidance; empty for no extensions.
pub fn canvas_catalog(extensions: &[CanvasExtension<'_>]) -> String {
    if extensions.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = extensions
        .iter()
        .map(|e| match e.description.filter(|d| !d.is_empty()) {
            Some(d) => format!("- {}: {}", one_line(e.extension_key), one_line(d)),
            None => format!("- {}", one_line(e.extension_key)),
        })
        .collect();
    format!(
        "\n\nInstalled canvas extensions (use list_canvas_capabilities for canvases and actions):\n{}",
        lines.join("\n")
    )
}

/// `/(?:^|\s)\/browser(?=\s|$)/i.test(query)`.
pub fn browser_mode_requested(query: &str) -> bool {
    const WORD: &[u8] = b"/browser";
    let bytes = query.as_bytes();
    let mut start = 0;
    while start + WORD.len() <= bytes.len() {
        let Some(offset) =
            bytes[start..].windows(WORD.len()).position(|window| window.eq_ignore_ascii_case(WORD))
        else {
            return false;
        };
        let at = start + offset;
        let end = at + WORD.len();
        let before = query[..at].chars().next_back();
        let after = query[end..].chars().next();
        if before.is_none_or(is_js_whitespace) && after.is_none_or(is_js_whitespace) {
            return true;
        }
        start = at + 1;
    }
    false
}

/// The browser mode note; `guidance` is the runtime's, when it has one.
pub fn browser_mode_prompt(guidance: Option<&str>) -> String {
    format!(
        "Browser mode is active. Use the browser tool to browse and interact with {}",
        guidance.unwrap_or("the desktop browser.")
    )
}

/// What the turn's guidance and prompt prefix are made of.
pub struct TurnText<'a> {
    pub base_guidance: &'a str,
    pub canvas_extensions: Option<&'a [CanvasExtension<'a>]>,
    pub orchestrator: bool,
    pub project_chat: bool,
    pub project_thread: bool,
    pub tool_names: &'a [String],
    pub orchestrator_guidance: &'a str,
    pub thread_resolve_tool_name: &'a str,
    pub thread_resolve_guidance: &'a str,
    pub project_threads_digest: &'a str,
    pub browser_prompt: &'a str,
}

/// The turn's tool guidance and its prompt prefix.
pub fn turn_text(input: &TurnText<'_>) -> (String, String) {
    let has = |name: &str| input.tool_names.iter().any(|tool| tool == name);
    let mut guidance = String::from(input.base_guidance);
    if let Some(extensions) = input.canvas_extensions {
        guidance.push_str(&canvas_catalog(extensions));
    }
    let mut add = |text: &str| {
        guidance.push_str("\n\n");
        guidance.push_str(text);
    };
    if input.orchestrator {
        add(input.orchestrator_guidance);
    }
    if has("propose_linked_pull_requests") {
        add(LINKED_PULL_REQUESTS_GUIDANCE);
    }
    if has("move_thread") {
        add(MOVE_THREAD_GUIDANCE);
    }
    if input.project_chat && has("write_artifact") {
        add(PROJECT_ARTIFACT_GUIDANCE);
    }
    if input.project_thread {
        for text in [
            THREAD_OWN_TASK_GUIDANCE,
            THREAD_REPLY_GUIDANCE,
            THREAD_SLICES_GUIDANCE,
            THREAD_TESTS_GUIDANCE,
            THREAD_CLEANUP_GUIDANCE,
        ] {
            add(text);
        }
        if has("write_artifact") {
            add(UI_SCREENSHOT_GUIDANCE);
        }
        if has(input.thread_resolve_tool_name) {
            add(input.thread_resolve_guidance);
        }
    }
    let prefix: Vec<&str> = [input.project_threads_digest, input.browser_prompt]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    (guidance, prefix.join("\n\n"))
}

/// The saved thread list state (`metadata.projectThreadsDigest`), when it
/// has the shape the digest writes: `entries`, `fullAt` and `fullTurnCount`.
fn digest_state(state: Option<&Json>) -> Option<(&str, f64)> {
    let entries = get(state, "entries")?;
    let full_at = get(state, "fullAt")?.as_str()?;
    let count = get(state, "fullTurnCount")?.as_f64()?;
    entries.is_array().then_some((full_at, count))
}

/// Whether an orchestrator turn gets the whole thread list: no valid saved
/// list, a session that does not carry history, a transcript shorter than
/// when the list was sent, or a compaction since. `turns` are slimmed as for
/// `hasCompactionSince`.
pub fn project_threads_digest_full(
    state: Option<&Json>,
    session_carries_history: bool,
    turns: &[Json],
    compaction: Option<&Json>,
) -> bool {
    if !session_carries_history {
        return true;
    }
    let Some((full_at, full_turn_count)) = digest_state(state) else {
        return true;
    };
    if (turns.len() as f64) < full_turn_count {
        return true;
    }
    let turns = Json::Array(turns.to_vec());
    let at = Json::String(full_at.to_owned());
    has_compaction_since(Some(&turns), full_turn_count - 1.0, Some(&at), compaction)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn browser_command_needs_space_or_edges() {
        assert!(browser_mode_requested("/browser"));
        assert!(browser_mode_requested("open /BROWSER now"));
        assert!(browser_mode_requested("a\u{a0}/browser\u{3000}"));
        assert!(!browser_mode_requested("x/browser"));
        assert!(!browser_mode_requested("/browsers"));
        assert!(browser_mode_requested("x/browser /browser"));
        assert!(!browser_mode_requested(""));
    }

    #[test]
    fn catalog_collapses_white_space() {
        let ext = [
            CanvasExtension { extension_key: " a\t b ", description: Some("x\n\ny ") },
            CanvasExtension { extension_key: "c", description: Some("") },
        ];
        assert_eq!(
            canvas_catalog(&ext),
            "\n\nInstalled canvas extensions (use list_canvas_capabilities for canvases and actions):\n- a b: x y\n- c"
        );
        assert_eq!(canvas_catalog(&[]), "");
    }

    #[test]
    fn tools_that_can_be_off_are_named_only_when_offered() {
        let guidance = |tools: &[String]| {
            turn_text(&TurnText {
                base_guidance: "base",
                canvas_extensions: None,
                orchestrator: true,
                project_chat: false,
                project_thread: false,
                tool_names: tools,
                orchestrator_guidance: "O",
                thread_resolve_tool_name: "resolve",
                thread_resolve_guidance: "R",
                project_threads_digest: "",
                browser_prompt: "",
            })
            .0
        };
        assert_eq!(guidance(&[]), "base\n\nO");
        assert_eq!(
            guidance(&["propose_linked_pull_requests".to_owned()]),
            format!("base\n\nO\n\n{LINKED_PULL_REQUESTS_GUIDANCE}")
        );
        assert_eq!(
            guidance(&["move_thread".to_owned()]),
            format!("base\n\nO\n\n{MOVE_THREAD_GUIDANCE}")
        );
    }

    #[test]
    fn thread_guidance_follows_tools() {
        let tools = vec!["write_artifact".to_owned(), "resolve".to_owned()];
        let (guidance, prefix) = turn_text(&TurnText {
            base_guidance: "base",
            canvas_extensions: None,
            orchestrator: false,
            project_chat: true,
            project_thread: true,
            tool_names: &tools,
            orchestrator_guidance: "O",
            thread_resolve_tool_name: "resolve",
            thread_resolve_guidance: "R",
            project_threads_digest: "",
            browser_prompt: "B",
        });
        assert!(guidance.starts_with("base\n\nArtifacts:"));
        assert!(guidance.ends_with(&format!("{UI_SCREENSHOT_GUIDANCE}\n\nR")));
        assert!(THREAD_REPLY_GUIDANCE.ends_with(THREAD_BLOCKED_GUIDANCE));
        assert_eq!(prefix, "B");
    }

    #[test]
    fn digest_goes_out_in_full_without_a_valid_saved_list() {
        let turns = vec![json!({"role": "user"}), json!({"role": "assistant"})];
        let state =
            json!({"entries": [], "fullAt": "2026-01-01T00:00:00.000Z", "fullTurnCount": 2});
        assert!(!project_threads_digest_full(Some(&state), true, &turns, None));
        assert!(project_threads_digest_full(Some(&state), false, &turns, None));
        assert!(project_threads_digest_full(None, true, &turns, None));
        assert!(project_threads_digest_full(Some(&json!({"entries": {}})), true, &turns, None));
        assert!(project_threads_digest_full(Some(&state), true, &turns[..1], None));
    }
}
