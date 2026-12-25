# Ralph

Ralph runs a goal in repeated AI iterations until it is done, needs input or hits its cap. It is off by default (`ralph.enabled`). The loop runs in `packages/coc/src/server/ralph/`; the decision, parsing and prompt rules are in coc-native (`rust/core/src/ralph/`).

## Flow

1. **Start.** Launch from a goal, or interview first (the `grill-me` skill) and approve the resulting spec. A finished Ask chat can also be promoted. An optional isolated Git worktree keeps the main checkout untouched.
2. **Iterate.** Each iteration is a separate chat turn that reads the journal by file path, does one slice of work and ends with a signal.
3. **Check.** After completion, a read-only final check looks for gaps. Gaps start a limited number of fix loops.
4. **Finish.** The session ends with a reason. It can then be continued, or its commits submitted as a pull request.

| Signal | Effect |
|--------|--------|
| `RALPH_NEXT` | Run another iteration |
| `RALPH_COMPLETE` | Run the final check |
| `RALPH_NEEDS_INPUT` | Pause with questions until answered |

## Journal

`~/.coc/repos/<workspaceId>/ralph-sessions/<sessionId>/` holds `session.json` (state), `progress.md` (log, one section per iteration) and `context.md` (the agent's own notes). The server is the only writer of `session.json`.

## Rules

- Remaining work that only a person can verify counts as complete; it must not loop.
- `ask_user` is unavailable. Questions go through `RALPH_NEEDS_INPUT`.
- Later iterations, checks and fixes inherit the session's provider and model.
- A stuck session (executing, below its cap, nothing queued) can be resumed. Late results from an older iteration are ignored.
- Worktrees and branches are kept until someone removes them.
- Schedules can start Ralph sessions; the scheduled run ends when the session does.

The API is `AutomationService`, answered by coc-server (`rust/server/src/services/ralph_starts.rs`, `ralph_runs.rs`): create to launch, interview or promote; run to resume, continue, answer, stop or submit.
