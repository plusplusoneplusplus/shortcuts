# @plusplusoneplusplus/coc-client

Framework-free TypeScript client for a running `coc serve` instance. It does not start a server or run AI work itself.

```bash
npm install @plusplusoneplusplus/coc-client
```

```ts
import { CocClient } from '@plusplusoneplusplus/coc-client';

const coc = new CocClient({ baseUrl: 'http://localhost:4000' });
const health = await coc.health.get();
const processes = await coc.processes.list();
```

## Notes

- Uses global `fetch` (Node.js 24+). In the browser, omit `baseUrl` for same-origin requests. Inject `WebSocket`/`EventSource` constructors where the runtime lacks them.
- Work items are not here: they are served by the Connect `WorkItemService` (`@plusplusoneplusplus/coc-api`); `WorkItemsApi` types its REST-shaped facade.
- Persistent pull-request data (history, sync state, bindings, review progress) is addressed by **origin ID**. Queue, provider, AI, and filesystem actions also need a **workspace ID**. IDs are path-encoded.
- Follow-up routing, queue transitions, and storage paths stay server-authoritative. The client never retries on another server.
- Errors throw `CocApiError`; `body` keeps the server's error payload.
- Hand-authored, validated with real-server contract tests rather than generated from OpenAPI (`coc.health` also fetches `/api/openapi.json`).

## Domains

One property per API area, for example `processes`, `queue`, `schedules`, `pullRequests`, `workspaces` (alias `repos`), `explorer`, `git`, `servers`, `preferences`, `memory`, `notes`, `skills`, `admin`, `canvases`, and `events` (realtime). See `src/client.ts` for the full list.

## Examples

### Process follow-up

```ts
await coc.processes.sendMessage(processId, {
  content: 'Continue with the next failing test.',
  deliveryMode: 'enqueue',
}, { workspace: workspaceId });
```

### Process history

On servers that advertise `chatHistoryPagingEnabled` in runtime features, an explicit
`turnsLimit` bounds the initial history. Unparameterized detail reads retain
the full response. Older pages use an exclusive turn-index cursor; page metadata
includes `historyRevision` for detecting edits and rewinds.

```ts
const controller = new AbortController();
const detail = await coc.processes.get(processId,
  { workspace: workspaceId, turnsLimit: 30 }, { signal: controller.signal });
if (detail.history?.hasMore && detail.history.oldestTurnIndex !== null) {
  const older = await coc.processes.listTurns(processId,
    { workspace: workspaceId, beforeTurnIndex: detail.history.oldestTurnIndex, limit: 30 },
    { signal: controller.signal });
}
```

### WebSocket events

```ts
const connection = coc.events.connect({
  workspaceId,
  onMessage: event => console.log(event.type),
  onStatusChange: status => console.log(status),
});

connection.close();
```
