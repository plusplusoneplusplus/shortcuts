# coc-api

The CoC server API contract: Protobuf services in `proto/coc/v1/`, TypeScript generated into `src/gen/`, and the Connect client transport (`src/client.ts`).

- Edit `.proto` files, then run `npm run generate -w packages/coc-api`. Never hand-edit `src/gen/`; it is committed, and CI (`lint:proto`, `check:generated`) fails when it is stale or a proto breaks buf's STANDARD lint.
- One file per service, package `coc.v1`. Messages use the app's concepts (projects, chats, messages, parts) with opaque string ids; keep server internals (origin ids, queue task ids, turn timelines) out of them.
- Server handlers live in `packages/coc/src/server/rpc/` and are mounted under `/rpc/` (`RPC_PATH_PREFIX`). Clients call `createCocClient(Service, createCocTransport({ baseUrl }))`; the transport uses Connect JSON.
- The iOS app generates Swift from these protos with its own `buf.gen.yaml` (a git input pointing at this folder).
