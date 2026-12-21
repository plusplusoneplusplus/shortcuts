# Dashboard: Shell

The dashboard is a React app in `packages/coc-dashboard/src/react/`, served by the CoC server and reused by the desktop app. `entry.tsx` mounts the main app or a pop-out window.

## Layout

There are two shells over the same data and routes:

- **Projects shell** (`features/projects-shell/`, `features.projectsShell`, off by default): a sidebar with projects, recent chats and repos; the open chat in the center; a panel on the right.
- **Classic shell** (`layout/`, `repos/`, `features/remote-shell/`): a header with scope and tabs, a chat and Git column, the main area and the same right panel. On mobile it shows bottom sheets and a scope bar.

| Directory | Holds |
|-----------|-------|
| `features/` | One folder per product area |
| `api/` | RPC wrappers, shared reads, live connections |
| `contexts/` | App, repos, queue and toast state |
| `shared/`, `ui/` | Reusable components, Markdown, file viewers |
| `admin/` | Settings dialog; see [settings](../admin-config.md) |

## Routing

Routes are hashes such as `#repos/<selection>/chats/<id>`. `layout/dashboardRoutes.ts` parses them for both shells, so links work in either. A selection is a workspace id for local repos and a clone key for [remote ones](remote-shell.md). Ctrl/Cmd+K opens the shared search palette.

## Right panel

`features/repo-detail/unified-right-panel/` is the one place for files, diffs, notes, artifacts, web pages and tools. CoC tools open as `coc://` pages (Git, terminal, settings, artifact, canvas and others). Its rules are in [repo-detail](../../../../../packages/coc-dashboard/src/react/features/repo-detail/AGENTS.md).

## Performance rules

- Opening a chat again should cost at most two requests. Load only what the first paint needs; defer the rest.
- Share workspace reads through `api/`. Do not refetch provider, model or preference data for each chat.
- Search files on the server. Never download a whole file list to filter in the browser.
- Virtualize long lists, and keep transcripts paged.

## Other surfaces

- **My Work:** a virtual workspace for tasks and synced notes (`myWork.enabled`).
- **Dreams:** optional background review that suggests improvements (`dreams.enabled`, plus an opt-in per repo).
- **Pop-outs:** chat, notes, Git review and canvas can open in their own window. Check the result with `popOutOpened`, because the desktop app returns no window handle.
- **Browser:** when a chat's server runs its own browser, local addresses open there and are streamed into the panel, in a web browser too. Other web tabs need the desktop app; see [desktop rules](../../../../../packages/coc-desktop/AGENTS.md).

## UI conventions

Show only what the user cannot already see. Support light and dark themes, keyboard use, and a narrow layout. Use the app's own dialogs instead of `window.confirm`.
