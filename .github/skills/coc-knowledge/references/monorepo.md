# Monorepo Layout, Build, and Release

### Package map

The root `package.json` defines npm workspaces and command chains. Paths below
are repository-relative; package manifests define public exports and privacy.

| Workspace under `packages/` | Responsibility |
|-----------------------------|----------------|
| `coc/` | CLI, HTTP server and runtime composition; [server architecture](server-architecture.md) |
| `coc-dashboard/` | React dashboard, built into the server's client assets; [SPA shell](spa/shell.md) |
| `coc-desktop/` | Electron host, browser integration and installers; [desktop rules](../../../../packages/coc-desktop/AGENTS.md) |
| `coc-api/` | Protobuf contracts, generated Connect clients, transports and facades; [API](rest-api.md) |
| `coc-shared/` | Browser-safe CoC contracts/configuration, Git identity and model reasoning with Rust-generated types, editor helpers |
| `forge/` | Queue/process stores, Git adapters, skills, policies and utilities |
| `coc-core/` | TypeScript logger, error classes, cancellation and Node execution transport; Rust-generated error constants |
| `coc-agent-sdk/` | Provider sessions, streaming, MCP and models; [SDK](sdk-wrapper.md) |
| `coc-sandboxes/` | Shared clones, worktrees, quotas, parking and cleanup; [sandbox rules](../../../../packages/coc-sandboxes/AGENTS.md) |
| `coc-native/` | Rust/N-API capabilities, SDK bindings, Dev Tunnel profile runtime and native helpers; [native contracts](../../../../packages/coc-native/AGENTS.md) |
| `monaco-kit/` | Shared Monaco integration and workers |

### Node package dependencies

Cross-package imports use the target manifest's `exports`. Imports into another
package's `src` or `dist`, and relative cross-package paths, violate the boundary.
Libraries expose their own APIs, not another package's re-exports.

Dashboard code may import `coc-api`, `coc-shared`, `monaco-kit` and the Tiptap
packages. The dashboard's shared helper implementations belong in `coc-shared`;
server runtime helpers use `coc-native`. Shared imports in server packages are
type-only. Generated API
contracts and transports belong in `coc-api`.
`scripts/check-package-boundaries.mjs` enforces these rules against
`scripts/package-boundaries-baseline.json`. The baseline may only shrink; after
removing a violation, run `npm run lint:boundaries -- --update`.

### Tiptap packages from npm

`@plusplusoneplusplus/tiptap-kit`, `tiptap-react` and `tiptap-embeds` have separate
repositories and ship built npm packages. Change and release them upstream, then
update the consuming manifests and lockfile here.
See [Notes integration](spa/notes.md#tiptap-packages) for host responsibilities.

## Development

### Commands

Use Node.js 24 or newer. Run from the repository root unless noted.

| Command | Scope |
|---------|-------|
| `npm run build` | Root workspace build chain; `build:packages` and `compile` select the same chain |
| `npm run test` | Root non-watch workspace test chain; `test:all` aliases it |
| `npm run test:run -w packages/coc -- test/server/<test>.test.ts --maxWorkers=1` | Targeted non-watch CoC tests |
| `npm run lint` | Boundary checks and selected workspace linters |
| `npm run ensure:native` | Ensure the native addon and helper binaries |
| `npm run coc:link` | Build and link the local CLI dependency chain |
| `npm run dev:desktop` | Build server/desktop and start Electron |

Package `test` scripts can select watch mode; use `test:run` for bounded checks.
Root test, lint and coverage chains cover the workspaces listed in `package.json`;
run an omitted package's checks explicitly. Native integration tests need the
matching binaries.

### Build order

Root `build:packages` runs:

```text
coc-native -> coc-core -> coc-shared -> coc-agent-sdk -> forge
-> coc-api -> coc-sandboxes -> monaco-kit
-> coc -> coc-desktop
```

`packages/forge/scripts/prebuild.mjs` and `packages/coc/scripts/prebuild.mjs`
build their dependency prerequisites. CoC's build compiles the dashboard,
cleans server output and copies client assets. Desktop's prebuild builds
`coc-native`, including its Dev Tunnel Node bridge. Dependencies resolve built exports,
so preserve the ordering on a clean checkout.

CoC build metadata uses the release tag (or nearest tag for checkouts) and Git commit.
`COC_BUILD_COMMIT` supplies the commit when `.git` is unavailable.
The package's own version is a separate value.

### Local runtime

After linking, `coc serve --no-open` starts the server.
`scripts/coc-serve-loop.sh` and `.ps1` install dependencies and ensure native
binaries before serving. Managed Windows startup uses the
[Task Scheduler service](coc-service.md).

### CI and dependency audits

`.github/workflows/ci.yml` and `scripts/ci/changes.sh` select affected checks.
Draft PRs run fast Linux checks; ready PRs run the applicable full matrix.
Open drafts while iterating and mark ready after the change is complete.
CI owns full suites; use affected tests locally.

CoC test shards use `packages/coc/scripts/run-vitest.mjs` for bounded execution and optional
hang diagnostics. Read the workflow for platform worker limits and timeout
settings. `scripts/ci/stranded.mjs` handles PR macOS jobs without runners;
nightly main still requires macOS.

CI audits production, full npm, SkillOpt and Rust dependency graphs.
`scripts/ci-npm-audit.sh` retries advisory endpoint failures and permits reviewed
development-only exceptions without patched releases. Production audits stay
strict; parsed advisory reports remain audit results.

## Native and Distribution

### Native boundary

`coc-native`'s `build` emits TypeScript; `build:native` compiles Rust and generates
bindings, addons and helper executables. `ensure:native` checks freshness and can
provision Rust (`COC_NATIVE_AUTO_INSTALL_RUST=0` disables provisioning).
Production persistence and indexes require native capabilities and fail visibly
when unavailable.

Rust owns Git planning/parsing, patch snapshots/truncation, filesystem watch
batches, native file indexes, server-side Git remote/clone/origin identity,
PR URL parsing, PR-creation detection, stable created-time PR ordering, model
reasoning selection, Markdown structural parsing and comment-anchor relocation.
Lifecycle metadata validation, checklist folding, status wording and draft/folder
rules also live in Rust, with generated browser contracts and a TS dashboard copy.
Rust also owns server durable chat/artifact/canvas references, strict one-hop relay
paths, Ralph context selection, chat-style rules and thread-result
helpers. The dashboard keeps its TypeScript helpers; their contracts and policy
text are generated from `shared_reference` Rust bindings and canonical data.
Server path-string, directory-containment and workspace-execution helpers use
coc-native's generated API. Rust reads the host platform and WSL distro itself;
coc-shared/path-utils keeps the browser implementation. ErrorCode and
WorkflowErrorCode constants derive from coc-base's N-API string enums.
Server config, browser/provider/quota/usage, schedules, repo events and CI prompt
helpers use Rust `shared_helpers`; browser contracts, config specs and helper
data are generated while dashboard implementations stay TypeScript. Remaining
wire constants use Rust-generated data, not server imports from the shared barrel.
The dashboard keeps coc-shared's Git identity, model reasoning, editor parsing and anchor implementations
with declarations
generated from coc-native's Rust bindings. TypeScript owns authenticated provider
transport, workspace selection, WSL command transport and wire adaptation.
Patch consumers share Forge `createPatchDiffProvider`; cancellation affects one
request, while refresh/disposal revoke stale results.
Exact DTO, cancellation, credential and SDK-submodule contracts belong in the
[native instructions](../../../../packages/coc-native/AGENTS.md), not a second
implementation catalog here.

### Desktop hosts

`packages/coc-desktop/src/server-controller.ts` attaches to a healthy server or
forks an owned server. Server environment composition, browser ownership,
engine isolation, consent and update lifecycle are covered by
[desktop instructions](../../../../packages/coc-desktop/AGENTS.md).
The Electron-free profile runtime is exported by `coc-native/devtunnel`.

### Container image

The root `Dockerfile` ships the server as uid 1000, with `HOME=/data`, data at
`/data/.coc` and `tini` as PID 1. It binds loopback port 4000; deployment uses
host networking or an authenticated same-network-namespace sidecar under
`deploy/tenant/`. `docker/entrypoint.sh` owns first-boot seeding.

Host-platform JavaScript builds and target-platform production installs are
separate stages. New workspace manifests and install lifecycle scripts need
matching `COPY` entries. Release CI supplies Linux native prebuilts; the image
does not compile Rust. Docker contracts live in `packages/coc/test/docker/`.
`BUILD_COMMIT` feeds `COC_BUILD_COMMIT` when `.git` is absent; release builds
also pass `COC_RELEASE_TAG` for the server artifact's release identity.

## Versioning and Release

### npm and runtime contracts

`.changeset/config.json` defines independent versions, `main` as base and patch
updates to internal dependencies. Package manifests determine publishability.
`npm run changeset` adds a changeset; `npm run version-packages` applies it.
`npm run publish-packages` builds its selected packages before publishing;
it is separate from installer and image releases.

Copilot SDK and runtime versions are pinned in consuming manifests and the
lockfile. Runtime discovery prefers the bundled SDK runtime, and child processes
set `COPILOT_AUTO_UPDATE=false`. The development CLI pin also supplies native
vault inspection for opt-in authentication tests. Provider mechanics belong in
[SDK authentication](sdk-wrapper.md#copilot-cli-spawn-resolution).

### Runtime release identity

CoC prebuild stamps `COC_RELEASE_TAG` (validated `v<semver>`, including prereleases)
and the checked-out Git commit into `core/build-info.ts`. Desktop release jobs use
the same tag for the installer manifest; Docker passes it as a build argument.
`COC_BUILD_COMMIT` overrides commit discovery for Git-free build contexts; manual
release dispatch resolves the commit from the checked-out tag, not the workflow ref.

Ordinary checkout builds use `git describe`: the nearest `v*` release tag plus
commits past it (`3.5.85+12`, or `3.5.85` on the tag). Releases never bump the
root manifest, so its version (with `-dev`) is only the fallback when git or tags
are missing (shallow clones, Docker contexts).
`core/build-metadata.ts` snapshots this generated identity when loaded; ServerService
and CLI version output never read mutable npm manifests or runtime release variables.
Source-only runs without generated metadata identify as `dev`. npm package versions
remain independent of the product release.

### GitHub releases

`.github/workflows/release.yml` builds version tags and supports manual dispatch
for an existing tag. Stable releases are drafts; prereleases are published as
prereleases. Installers target macOS arm64, Windows x64 and Linux x64 AppImage.
Each installer has an exact-name `.sha256` sidecar; release upload names replace
spaces with dots. AppImage requires glibc 2.36+ and FUSE 2, or extraction mode.

The parallel Docker job publishes `ghcr.io/plusplusoneplusplus/coc` for Linux
amd64/arm64. Stable tags get version, major.minor and `latest`; prereleases get
their full version. GitHub release creation depends on installer jobs, not
Docker. Native artifacts and bundled agent runtimes must match the target.

## Workspace and Origin Boundaries

### Storage versus execution

Workspace data uses `repos/<workspaceId>/` under the data directory through
`getRepoDataPath`. Same-origin clones share work items and PR state by origin ID;
a concrete workspace still selects the checkout, queue and execution context.
See [server storage](server-architecture.md#storage-layout).

### Canonical identity and mutations

`packages/coc-shared/src/git/origin-id.ts` owns browser-safe canonical identity:
`gh_<owner>_<repo>`, `ado_<org>_<project>`, `git_<remoteHash>` or
`local_<workspaceId>`. Forge's `computeRemoteHash` in
`packages/forge/src/git/remote.ts` has protocol-sensitive semantics; it is not
interchangeable with canonical identity.

Work-item mutations go through the origin-scoped `WorkItemService` and server
write queue. `packages/coc/src/server/work-items/work-item-*-ops.ts` owns the
operations used by `rpc/work-item-service.ts`.
Cross-server execution routing belongs in [clone routing](spa/clone-routing.md).
