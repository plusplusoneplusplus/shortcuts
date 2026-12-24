# LLM Tools

CoC gives chats its own tools, in `packages/coc/src/server/llm-tools/`. `llm-tool-registry.ts` lists the ones users can turn off per repo. `executors/chat-tool-builder.ts` assembles the bundle for each turn, and every provider receives the same bundle.

## Tools

| Group | Tools |
|-------|-------|
| Asking and reporting | `ask_user`, `request_decision`, `close_decision`, `suggest_follow_ups`, `react`, `update_checklist`, `pad_set` |
| Conversations | `search_conversations`, `get_conversation`, `send_message`, `cancel_thread` |
| Projects | `list_projects`, `list_workspaces`, `add_project_repo`, `propose_linked_pull_requests`, `move_thread`, `update_project_instructions`, thread reminder and resolve tools |
| Servers and sandboxes | `list_remote_servers`, `update_remote_server`, `manage_sandbox`, `add_sandbox_repo` |
| Artifacts and canvas | `write_artifact`, `save_artifact_file`, `read_artifact`, `reply_artifact_comment`, `reply_page_comment` (comments pinned to web pages), `read_canvas`, `extension_canvas` and the canvas action tools |
| Code review | `create_pull_request`, `query_pull_request`, `add_diff_comment`, `resolve_comment` |
| Data and web | `kusto_query`, `execute_kusto_query`, `execute_kusto_command`, `tavily_web_search`, `browser` |
| Helpers | `scheduleWakeup`, `cron`, `system_one` (quick judgments), `run_tool_script` (JavaScript that calls other tools) |

`add_project_repo` adds a repo or folder CoC already has registered right away. For a new URL or folder path it posts an approval card (coc-native `src/project-access.ts`) and returns; when the user allows it, the server adds exactly what the card showed and wakes the chat with the outcome. A new one is refused in turns nobody can answer.

Some appear only for certain chats (orchestrator, sandbox, desktop) or when their feature is on.

## Rules

- Create tools fresh for each turn and bind the workspace, chat and commit then. The model never supplies its own identity or ownership.
- Keep registration the same across modes so that a mode change does not invalidate the provider's prompt cache. Check gates at call time.
- A tool that starts durable work returns at once; the result wakes the chat later (`ask_user`, `send_message`).
- Keep results bounded. Return a path or id instead of a large body.
- Tools that write outside CoC never retry when the outcome is unknown.
- `create_pull_request` targets an exact registered repo and uses that repo's connected account.
- `browser` drives the desktop window, or the server's own headless browser when `browserControl.serverBrowserEnabled` is on for the server that owns the chat. Unless `browserControl.openPagesEnabled` is off, agents are told to open the local page they are building.
- `app_preview` starts, stops and reads the output of the chat's own app, whose page then opens in the server browser for `browser` to use. It needs `browserControl.appPreviewEnabled` and the server browser in `coc-server`.
- `run_tool_script` runs in a limited worker with call, time and depth caps. Its inner calls go through the same approval rules.
- Unattended runs have no `ask_user` and deny approval requests.

## Adding a tool

Write a factory in its own file, add it to the registry if users can toggle it, wire it in the chat tool builder, and test the handler and its gating. Keep the description short: every turn pays for it.
