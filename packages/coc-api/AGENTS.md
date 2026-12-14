# coc-api

The CoC server API contract: Protobuf services in `proto/coc/v1/`, TypeScript generated into `src/gen/`, and the Connect client transport (`src/client.ts`).

- Edit `.proto` files, then run `npm run generate -w packages/coc-api`. Adding a service or RPC needs a handler in the mock server. `API_VERSION` is frozen: clients feature-detect by RPC name through `Server.methods`, so don't bump it. Never hand-edit `src/gen/`; it is committed, and CI (`lint:proto`, `check:generated`) fails when it is stale or a proto breaks buf's STANDARD lint.
- One file per service, package `coc.v1`. Messages use the app's concepts (projects, chats, messages, parts) with opaque string ids; keep server internals (origin ids, queue task ids, turn timelines) out of them.
- Server handlers live in `packages/coc/src/server/rpc/` and are mounted under `/rpc/` (`RPC_PATH_PREFIX`). Clients call `createCocClient(Service, createCocTransport({ baseUrl }))`; the transport uses Connect JSON.
- `src/search.ts` builds plain-text search snippets (Markdown stripped by `plainText`) with highlight ranges in Unicode code points (`snippetFromMarked` for FTS `<mark>` output, `snippetAround` for plain text); the mock and the real ChatService share it.
- `src/pairing.ts` encodes and decodes the pairing QR text (`coc-pair:` + base64url of `PairingPayload` protobuf JSON) with browser-safe APIs only.
- The iOS app generates Swift from these protos with its own `buf.gen.yaml` (a git input pointing at this folder).
- `src/mock/` is a mock CoC server for client tests (iOS app, dashboard): every service implemented over in-memory fixtures (`fixtures.ts`), with streamed replies and live `WatchChats`/`WatchChat`. It implements the generated `ServiceImpl` types, so a proto change doesn't compile until the mock catches up, and `test/mock-server.test.ts` fails if any RPC in `src/gen` answers Unimplemented. Run it with `npm run mock-server -w packages/coc-api -- --port 4100` (`--reply-delay <ms>`), or `startMockCocServer({ port: 0 })` from `@plusplusoneplusplus/coc-api/dist/mock` in tests. It is not exported from the package index, so web bundles never pull in `connect-node`.
