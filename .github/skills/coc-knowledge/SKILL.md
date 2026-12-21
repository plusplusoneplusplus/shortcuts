---
name: coc-knowledge
description: >-
  Architecture and development reference for CoC (Copilot of Copilot), forge,
  shared contracts, agent providers, and the dashboard. Use when answering
  questions, planning, building, modifying, or debugging CoC features. Read the
  relevant references before reasoning about a subsystem and verify details
  against current source before editing its documentation.
---

# CoC Codebase Knowledge

CoC is a Node.js CLI and server for AI chats and queued agent work, with a web dashboard and a desktop app. These pages describe how the parts fit together and the rules that are easy to break. For details, read the code.

## Pages

| Area | Page |
|------|------|
| Packages, commands, CI, release, running as a service | [monorepo](references/monorepo.md) |
| Server modules, chat turns, projects, sandboxes, messaging, data | [server-architecture](references/server-architecture.md) |
| RPC services, conventions, remaining HTTP routes | [rest-api](references/rest-api.md) |
| Chat storage, search, compaction | [process-store](references/process-store.md) |
| Live updates | [streaming-architecture](references/streaming-architecture.md) |
| Copilot, Claude, Codex and ACP providers, sessions, models | [sdk-wrapper](references/sdk-wrapper.md) |
| Tools that chats can call | [llm-tools](references/llm-tools.md) |
| MCP servers, sign-in, CoC as an MCP server | [mcp-settings](references/mcp-settings.md) |
| Settings, accounts, skills, plugins, Admin UI | [admin-config](references/admin-config.md) |
| Remote servers, tunnels, phones | [remote-servers](references/remote-servers.md) |
| Ralph iterative runs | [ralph](references/ralph.md) |
| Crons, wakeups, schedules, triggers, goals | [cron](references/cron.md) |
| Language servers | [language-servers](references/language-servers.md) |
| Dashboard: shells, routing, right panel | [spa/shell](references/spa/shell.md) |
| Dashboard: repos, projects, calls to remote servers | [spa/remote-shell](references/spa/remote-shell.md) |
| Dashboard: conversation, list, composer | [spa/chat](references/spa/chat.md) |
| Dashboard: Git, pull requests, work items, comments | [spa/git-and-prs](references/spa/git-and-prs.md) |
| Dashboard: artifacts, canvases, extensions | [spa/canvas](references/spa/canvas.md) |
| Dashboard: notes and sync | [spa/notes](references/spa/notes.md) |

Package `AGENTS.md` files hold rules for working in that folder.

## Key invariants

- **Several repos and several servers.** Every feature must work with many workspaces, and calls go to the server that owns the data.
- **Session per request.** Never cache provider sessions. Only a client process may stay warm, for a bounded time.
- **Paths, not contents.** Prompts refer to files by path.
- **Per-workspace data** lives under `~/.coc/repos/<workspaceId>/`.
- **No silent fallback** to another account, server, folder or implementation.
- **No blind retry** of a write whose outcome is unknown.

## Writing rules

These pages stay short on purpose. They apply to `AGENTS.md` files too.

1. **High level only.** Write what a part does, how it connects, and rules that code alone does not show. Leave out function lists, constants, prop names, CSS, and step-by-step behavior.
2. **Size limit: 6 KB a page.** If an addition does not fit, shorten something. Most code changes need no documentation change.
3. **Edit, do not append.** Change the passage that covers the topic. Each topic has one home; link to it from elsewhere.
4. **Present tense, current state.** No history, no removed features, no migration notes.
5. **Point to the source** for lists that change, such as settings, RPCs and tools.

Run `.github/skills/coc-knowledge/scripts/audit-paths.sh` after an edit. It checks paths, links and page size.
