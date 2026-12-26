# Server Architecture

`packages/coc` is a Node.js CLI and HTTP server that runs AI chats and queued work and serves the dashboard. `src/cli.ts` defines the commands; `src/server/index.ts` (`createExecutionServer`) is the composition root. In the desktop app the Rust `coc-server` front proxies the Node server.

## Core concepts

| Concept | Meaning |
|---------|---------|
| Process | One conversation or run, with its turns; the API calls it a chat |
| Workspace | A registered repo folder, or a virtual one: Global, My Work, a project, a sandbox |
| Project | A repo group with its own instructions, files, chats and settings |
| Orchestrator | A project's one read-only chat, which delegates work with `send_message` |
| Thread | A project chat that does work, normally in a sandbox |
| Sandbox | An isolated set of worktrees, exposed as hidden workspace `sandbox-<id>` |
| Queue task | One admitted turn or job, run by a per-workspace executor |

## Modules (`src/server/`)

| Area | Directories |
|------|-------------|
| API | `rpc/` (Connect handlers), `routes/` (registration and operations), `streaming/`, `mcp/` |
| Chat execution | `queue/`, `executors/`, `processes/`, `llm-tools/`, `prompts/`, `agent-providers/` |
| Projects and repos | `workspaces/`, `repos/`, `git/`, `worktree/`, `sandboxes/`, `environments/`, `delegation/` |
| Automation | `schedule/`, `cron/`, `triggers/`, `ralph/`, `goal/`, `dreams/` |
| Content | `artifacts/`, `canvas/`, `canvas-extensions/`, `kusto/`, `notes/`, `sync/`, `tasks/`, `comments/`, `pad/` |
| Extensions | `skills/`, `plugins/`, `mcp-oauth/`, `language-servers/` |
| Connections | `accounts/`, `servers/`, `messaging/`, `voice/`, `terminal/` |
| Platform | `infrastructure/` (startup wiring), `admin/`, `config/`, `preferences/`, `storage/`, `logging/` |

## Life of a chat turn

1. An RPC, tool, schedule or connector admits a task to the workspace's queue. `MultiRepoQueueRouter` keeps a queue per workspace, so one paused or busy repo never blocks another. Chat creation saves the conversation before answering; messages sent before dispatch wait behind its first turn.
2. The executor builds the turn: tools, system message, model and effort, working directory. First turns and follow-ups share this path.
3. The [agent provider](sdk-wrapper.md) runs it in a fresh or resumed session. Output streams to the store and to subscribed clients.
4. The turn settles: usage, title, notifications, pending follow-ups, and any report to a parent chat.

Startup restores queues in a stopped state and starts them only after all services are wired and HTTP is listening. All recurring server work shares one `BackgroundScheduler`.

## Rules

- **Model choice:** task or turn override, then the repo's per-mode default, the repo default, then the provider default.
- **Provider switch:** a session id never reaches another provider. Switching starts a new session with a bounded handoff from CoC's own transcript.
- **Sandbox paths** must resolve inside that sandbox. A missing record, repo or branch blocks the turn instead of falling back to another folder.
- **Late-bound services** reach executors through the single `ExecutorRuntimeCapabilities` contract.

## Projects, threads and sandboxes

- The orchestrator is read-only by tool removal, not only by instruction.
- `send_message` starts or continues a thread; the result returns to the orchestrator as a message. Delivery is recorded durably so a restart neither loses nor repeats it.
- Sandboxes are made and kept by `coc-server` (`sandboxes::engine` in `coc-native`), which alone answers `SandboxService`; Node reaches them through `sandboxes/sandbox-service.ts`. Work that is not on a remote is never deleted: idle sandboxes holding work are parked with their branches kept.
- On Windows, `sandboxes.wslEnabled` puts new sandboxes in a WSL distribution (`sandboxes::wsl` in `coc-native`). The server keeps `\\wsl$` paths; Git, setup and deletes run in the distribution, and so do the agents of those sandboxes, see [agent providers](sdk-wrapper.md).
- A project can run its threads on another registered CoC server that hosts sandboxes (`sandboxes.hostEnabled`); see [remote servers](remote-servers.md).
- Servers send each other work and results as events on the peer channel (`peers/peer-channel.ts`). An event is kept across restarts for 24 hours and its handler is safe to run twice; a server too old for one gives an error that says to update it.
- Saved environments hold setup commands and variables. Secret values stay on their server; reads return names only.

## Messaging

`coc-server` connects Microsoft Teams and WhatsApp to chats (`messaging*.rs`, `teams_*`, `whatsapp_*` in coc-native's `rust/server/src`). The native SDK owns the connections; CoC owns binding a group or thread to a workspace, commands, question relay and answer delivery. `messaging/` in coc only hands over the questions and jobs of the turns that Node runs. The Messages view (`MessagingService`) also reads and writes the person's own Teams chats and one account each of Slack and Telegram (`account_chats/`: `networks.rs` holds what differs between the networks). Their conversation and team ids start with `slack/` or `telegram/`. No agent gets these chats: Telegram's terms forbid it.

- Sends are account-pinned and receipted. An uncertain send is never retried, and never falls back to another backend or account.
- Admission rechecks workspace ownership and authorization before anything runs.
- Logs and status carry no message content, identities or tokens.

## Data

Everything lives under the data directory (default `~/.coc`):

| Path | Holds |
|------|-------|
| `config.yaml` | Server settings; precedence is CLI, then file, then defaults |
| `processes.db` | Chats, workspaces, queue, schedules, comments, small records ([process store](process-store.md)) |
| `repos/<workspaceId>/` | Per-workspace files: preferences, notes, artifacts, Ralph journals, attachments |
| `skills/`, `plugins/` | Installed extensions |

Build per-workspace paths with `getRepoDataPath`. State shared by clones of one upstream repo is keyed by canonical origin id (`coc-shared`), while a concrete workspace still selects the checkout and queue.
