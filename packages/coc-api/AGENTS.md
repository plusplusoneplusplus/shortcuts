# coc-api

The CoC API contract: Protobuf services in `proto/coc/v1/`, generated TypeScript in `src/gen/`, the Connect client, shared id and event helpers, and a mock server. See the [API page](../../.github/skills/coc-knowledge/references/rest-api.md).

- Edit protos, then run `npm run generate -w packages/coc-api` and commit the output. A new RPC needs a server handler in `packages/coc/src/server/rpc/` (only `ShareService`, `ReviewTestingService`, `SandboxService`'s thread moves, linked plans, and `ProjectService`'s `ExportProject` and `ImportProject` are coc-server's alone) and a mock handler in `src/mock/`.
- `API_VERSION` is frozen. Clients detect features by RPC name in `Server.methods`.
- Use the app's concepts (projects, chats, messages) with opaque string ids. Keep queue ids and other internals out. `Message.turn` and `Chat.detail` are the only exceptions, for the dashboard.
- Do not add REST-shaped wrappers or compatibility modules. Callers use the generated clients.
- `src/events.ts` implements `EventService.Watch`, the only live-update RPC for clients, for the server and the mock.
- `PeerService` is server-to-server only: the event channel between CoC servers (`coc/src/server/peers`, Rust `peer_channel`). Clients never call it.
- `schema/project-config.v1.json` is `ProjectConfig` as a JSON Schema; exported files link to it on `main`. After changing that message, run `npx vitest run test/project-config-schema.test.ts -u`.
- `src/` must run in a browser.
- The iOS and Android apps use the same protos, so keep changes additive.
