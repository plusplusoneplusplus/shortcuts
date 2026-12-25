# API

CoC's API is a set of Protobuf services served over Connect RPC at `POST /rpc/coc.v1.<Service>/<Method>`. The protos in `packages/coc-api/proto/coc/v1/` are the reference; read their field comments.

## Services

| Service | Covers |
|---------|--------|
| `ServerService` | Server info, logs, remote servers, phone pairing, usage, voice, terminals, batch reads |
| `ProjectService` | Projects, repos, environments, project context, chat folders |
| `ChatService` | Chats, messages, queue, compaction, prompt history and completion |
| `EventService` | `Watch`: one stream carrying all live subscriptions |
| `FileService` | Files in repos, notes, project files, tasks and artifacts |
| `GitService` | Status, diffs, history, branches, worktrees, patches, long operations |
| `PullRequestService` | GitHub and Azure DevOps pull requests |
| `CommentService` | Comments on files, diffs, notes, tasks, artifacts and web pages |
| `AutomationService` | Schedules, crons, CI triggers, Ralph, Dreams |
| `WorkItemService` | Work items and My Work lists |
| `ExtensionService` | Plugins, skills, MCP servers and sign-ins, language servers, LLM tools, AI providers |
| `SettingService` | Settings by scope (server, user, workspace, project) and connected accounts |
| `ReviewTestingService` | A repo's past bugs, and tests of AI reviewers on them; only `coc-server` answers it, while `features.reviewTesting` is on |
| `ShareService` | Artifacts shared through a person's cloud storage, and those accounts; only `coc-server` answers it |
| `SandboxService` | Sandboxes hosted by this server |
| `MessagingService` | Teams and WhatsApp |

Handlers are in `packages/coc/src/server/rpc/`. Dashboard wrappers are in `packages/coc-dashboard/src/react/api/`.

## Conventions

- Resources use Get, List, Create, Update and Delete. Updates take a field mask with snake_case paths.
- `Server.api_version` is frozen. Clients detect features from `Server.methods` or field presence.
- Errors use Connect codes: `NOT_FOUND`, `INVALID_ARGUMENT`, `ABORTED` for a stale revision, `FAILED_PRECONDITION` when a feature is off or the state forbids the call.
- After a proto change run `npm run generate -w packages/coc-api` and commit the output. Add the RPC to the server, the mock server and the conformance suite (`packages/coc/test/conformance/`).

## Everything that is not RPC

| Path | Why |
|------|-----|
| `/api/health` | Liveness probe |
| `/api/admin/export`, `/api/admin/import` | Data file download and upload |
| `/api/workspaces/:id/schedules/:scheduleId/fire` | External trigger with a bearer token |
| `/api/raw` | File bytes a browser loads by URL |
| `/mcp` | CoC as an MCP server for agents |
| `/ws/rpc` | Streaming RPCs over a WebSocket |
| `/ws`, `/ws/terminal`, `/ws/language-server` | Dashboard events, terminal, language servers |

Do not add REST routes; add an RPC.
