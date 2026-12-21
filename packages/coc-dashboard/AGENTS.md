# packages/coc-dashboard

Follow [root instructions](../../AGENTS.md) and [coc rules](../coc/AGENTS.md). Load [coc-knowledge](../../.github/skills/coc-knowledge/SKILL.md) and the matching `references/spa/` file before editing. Paths are package-relative.

Private React dashboard served by the CoC server.

- Relay chips retain sandbox `threadId` separately from host chat IDs and open the owning project's sandbox route during setup. A waiting thread result shows `ThreadQuestionCard` (its reported question set, read and answered on the thread's server via `RelayThreadHost.questionsFor`) only in a project view. Received relay images use the persisted turn's data URLs and shared `ImageGallery`.
- Reconcile rejected sends only against later confirmed sends in the same assistant turn with matching target and payload. Keep the earlier error inspectable; uncertain dispatches stay unresolved.
- `src/` is browser code. It imports only its own folder, `@plusplusoneplusplus/coc-api`, `@plusplusoneplusplus/coc-shared`, `monaco-kit` and the tiptap packages; `npm run lint:boundaries` enforces this. Code the server also needs belongs in `coc-shared`. The few REST calls kept by design (raw bytes, admin export/import, schedule fire URL, the events WebSocket) go through `src/react/api/coc-client/`.
- `npm run build -w packages/coc-dashboard` bundles `src/entry.tsx` with `scripts/build.mjs` into `dist/` (bundle, CSS, workers, canvas vendor). `packages/coc` builds it first and copies `dist/` into its own `dist/server/spa/client/dist`; at dev time the server serves this package's `dist/` directly (`DASHBOARD_DIST_DIR`).
- `npm run test:run -w packages/coc-dashboard -- test/react/<test>.test.tsx`. `test/node/**` runs in Node; everything else runs in jsdom.
- `npm run typecheck -w packages/coc-dashboard`.
- Client hook mocks keep the same object per owner across renders, matching `useCocClient`; changing that identity restarts dependent effects.
- A view that keeps server data fresh uses `startLiveRead` (`src/react/api/liveRead.ts`): interval, server change signals, no overlapping reads, nothing read while hidden and one catch-up read on return. Don't hand-write a polling `setInterval`; clock ticks and polls that must run while hidden (sign-in windows, the active-repo heartbeat) are the exceptions.
- The Projects shell's Plugins & Skills page uses the connected server; its Global card embeds the global skill controls. Workspace skill conflicts come from the owning server's ExtensionService.

Remote owner URLs and clone keys stay server-provided. For a non-loopback page origin, `dashboardRemoteBaseUrl` maps the transport to the page server's registered-remote relay; RPC, health reads and WebSockets keep that path prefix. Do not send an off-machine viewer to the host's loopback SSH port or broaden CORS.

Public `#chat-references` links verify the exact server/workspace/chat even when sandbox workspaces are hidden or released. Unlisted sandbox chats use the owner-pinned `WorkspaceChatView` read-only, without workspace selection or checkout restoration. Missing, denied, mismatched and purged records remain unavailable; topology changes revoke the viewer.

Global search uses `layout/quick-switcher/QuickSwitcher` in both shells. Search controls dispatch `OPEN_QUICK_SWITCHER_EVENT`; `#search` deep links use the same dialog. Keep action destinations valid for the active shell. Chat summaries/full-text search use the local server; workspace navigation retains topology selection IDs for remote owners. A project's own chat is found only through the project's `projectChatId`, never by title or text; it opens the project page in the Projects look.

The New thread dialog keeps text and image drafts per project. Starts consume only sent text and attachment ids, including replies received after closing; preserve newer edits.

Usage-limit status lines and the retry banner share `formatUsageLimitRetryTime` (coc-shared): viewer-local clock for today, day and date otherwise. Do not format a weekly reset as a clock alone.
