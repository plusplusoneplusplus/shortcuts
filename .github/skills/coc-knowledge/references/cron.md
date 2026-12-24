# Automation: Crons, Wakeups, Schedules and Triggers

| Kind | What it does | Code (`packages/coc/src/server/`) |
|------|--------------|------|
| Cron | Sends a follow-up to one chat at a fixed interval | `cron/` |
| Wakeup | Sends one delayed follow-up to a chat | `cron/` |
| Schedule | Starts a chat, script or Ralph run on a cron expression, repo event or external call | `schedule/` |
| Trigger | Watches a pull request and wakes the chat that owns it to fix CI or conflicts, or when it merges | `triggers/` |
| Goal loop | `/goal <condition>` keeps one turn going in rounds until a separate check says the condition holds | `goal/` |

`AutomationService` serves schedules, crons and triggers. Chats create crons and wakeups with the `cron` and `scheduleWakeup` tools, gated by `cron.enabled` (on by default).

## Behavior

- Entries persist in SQLite and are re-armed after a restart. An overdue wakeup fires once. With `COC_STORE_OWNER_CHAT_TIMERS=server` coc-server keeps the clocks and decides (`rust/server/src/chat_timers.rs`); timers that are due together (those overdue at its start) hand their messages over earliest due first, each holding that order until Node or the chat has its message, for 2 s at most (`timer_lane.rs`); Node still sends the message (`cron/front-chat-timers.ts`), unless `COC_STORE_OWNER_CHAT_DELIVERY=server` makes coc-server send it, exactly once across restarts (`chat_delivery.rs`; both processes then share one lock per chat). `COC_STORE_OWNER_PR_WATCHES=server` does the same for triggers (`pr_watches.rs`): it reads the pull request too (`watch_checks.rs`; Node only for an Azure DevOps repo without a connected account), and Node sends the fix (`triggers/front-pr-watches.ts`), unless coc-server sends the messages; Node then still adds a heads-up to a running turn. It also binds the pull requests a chat opened and arms auto-fix for a project thread's (`services/opened_pull_requests.rs`), after every turn; Node does so after a chat's first turn only. `COC_STORE_OWNER_SCHEDULE_RUNS=server` starts schedules, follows their runs and watches repos for their events there (`schedule_runs.rs`, `repo_events.rs`): Node queues the task and tells the pages (`schedule/front-schedules.ts`). With these on, `COC_SERVICE_OWNER_AUTOMATION_SERVICE=server` also answers the chats' automations and runs schedules by hand there (`services/chat_automations.rs`), and `COC_STORE_OWNER_AGENT_TOOLS=server` runs the agents' timer tools there (`agent_tools/timers.rs`) and, when it sends the messages, `send_message` too (`agent_tools/messages.rs`; one with images still goes out from Node).
- A cron tick is skipped while its chat is running. The cron pauses when the chat failed or was cancelled, or after repeated failures.
- Crons expire after three days by default and are capped per server.
- Timers share the server's `BackgroundScheduler`; do not create your own intervals.
- Repo schedules are YAML files in `.github/schedules/`; personal ones live in the data directory. Each run is recorded.
- Project threads get pull request auto-fix by default. Turning it off for a pull request sticks.
- A provider usage limit pauses the chat and, if enabled, retries when the limit resets.
