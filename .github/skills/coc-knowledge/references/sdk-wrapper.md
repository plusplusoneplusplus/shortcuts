# Agent Providers

`packages/coc/src/agents` runs AI sessions behind one interface, `ISDKService`. `SDKServiceRegistry` holds the providers.

| Provider | How it runs |
|----------|-------------|
| Copilot | Pinned Copilot runtime over stdio JSON-RPC |
| Claude | Claude Code CLI over its stream-json protocol |
| Codex | `codex app-server` over stdio |
| Freehand | Any Agent Client Protocol agent, through the generic ACP client |

Copilot is the default. The others are optional and enabled in Admin. Process handling, protocols and turn state are native (`coc-native`); TypeScript owns policy and options.

## Agents in WSL

For a chat in a WSL sandbox, Claude, Codex and Copilot run their Linux builds inside the distribution (`agents/wsl/`), started with `wsl.exe` over the same stdio. `WslAgent` is the one place that maps paths, environment and MCP servers, so a new option that carries a path must go through it. CoC's tools use the stdio bridge there, because WSL normally can't reach this computer's loopback addresses. ACP agents stay on Windows. Turns that coc-server runs do the same in `coc-native/rust/server/src/wsl_agent.rs`; change both.

## Session rules

- **Session per request.** Every turn creates or resumes a session. Never cache session objects, add keep-alive, or add a `sendFollowUp` method.
- Only a client process may stay warm, keyed by provider and scope, with a bounded idle lifetime. Project orchestrators may pin one.
- If strict resume fails, report it or start a fresh session and return the new id. Never pretend that the old context is present.
- Cancellation affects one request, never shared clients or stores.
- Finish native compaction before releasing a session. Codex compaction has no wall-clock deadline.
- Any provider frame counts as activity for the shared idle timeout.
- Detached Copilot shells remain visible after their turn ends. Stop uses chat-owned process snapshots and checks process birth times; it never finds a target by command text.

## Provider contract

`sendMessage` options are provider-neutral: prompt, attachments, model, effort, tools, MCP servers, directories, mode and callbacks. Adapters map them and return normalized output:

- text, tool calls, images, token usage and the effective model;
- account quota, where `remainingPercentage` is a fraction from 0 to 1;
- compaction and background-task events.

Check an option against the installed SDK or CLI before relying on it, and test the mapping at the provider boundary.

`transform` is the one-shot text call for titles, decisions and similar. Copilot can answer it over direct HTTP for reviewed models (`copilot.transformTransport`). Claude and Codex answer it through their CLI with no tools, user or project customizations, or saved session. A chat is titled by its own provider, on that provider's cheapest model; a failure never falls back to another provider.

## Models and effort

Model ids are validated against the selected provider and never cross providers. Effort tiers (`very-low` to `high`) expand to a model and reasoning effort per provider. Catalogs come from the provider at run time; static metadata is only a fallback.

Typing suggestions choose by advertised cost, then small/fast catalog labels and a selectable low effort; automatic calls use `low` when the catalog supports it. An explicit model is never replaced. Fenced JSON and JSON after a short lead-in are accepted, but plain prose is not. Only malformed response forms count as unusable and appear as failures in settings, never as pop-ups in the composer. Valid null/empty answers and suggestions filtered by the composer count as working and clear failures. Three consecutive malformed replies exclude a model from automatic selection until a valid explicit retry or server restart; cache hits and startup warm-up do not count. Node and coc-server use the same rules.

## Tools and MCP

CoC's own tools reach every provider through one loopback MCP server, `coc_llm_tools`, with a random token per request. User MCP servers merge as described in [MCP settings](mcp-settings.md).

## Authentication

- Providers use their own CLI sign-in unless an explicit credential is given. Explicit options win.
- Never fall back silently to ambient credentials or another account.
- Child CLIs run with auto-update off and pinned versions.

## Permissions

Autopilot allows edits and commands. Ask mode is read-only by instruction, with narrow exceptions such as plan and goal files; it is not a sandbox. An optional guard asks a person before a dangerous shell command runs, and denies it when nobody can answer.
