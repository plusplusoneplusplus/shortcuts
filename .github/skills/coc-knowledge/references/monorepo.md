# Monorepo Layout, Build, and Release

This npm workspaces repository separates reusable Node packages from the CoC
server/dashboard and desktop hosts. Paths below are repository-relative.
See [server architecture](server-architecture.md) for CoC internals.

## Package Boundaries

### Products and libraries

| Workspace under `packages/` | Responsibility / navigation |
|-----------------------------|-----------------------------|
| `coc/` | CLI, HTTP server and runtime composition; serves the dashboard bundle; [server](server-architecture.md) |
| `coc-dashboard/` | Private React dashboard (`src/`, built to `dist/` and copied into coc's `dist`); [SPA](spa/shell.md), [rules](../../../../packages/coc-dashboard/AGENTS.md) |
| `coc-desktop/` | Private Electron host embedding the CoC server |
| `devtunnel/` | Private, Electron-free JSON-profile runtime (CLI reconcile, host lifecycle/reconnect, preference store, launch gate and named pairing capabilities). Desktop and server load `SHORTCUTS_PROFILE` or built-in `profiles/coc.json`; [devtunnel](../../../../packages/devtunnel/AGENTS.md) |
| `coc-api/` | Protobuf API contract (`proto/coc/v1`), generated TypeScript, and the Connect client transport shared by server and clients |
| `coc-client/` | Node/browser REST and realtime client, plus browser-safe rules shared by server and dashboard; [clone routing](spa/clone-routing.md) |
| `coc-mobile/` | Expo iOS/Android app wrapping the dashboard in a WebView via its Dev Tunnel URL; outside root workspaces and CI; [mobile rules](../../../../packages/coc-mobile/AGENTS.md) |
| `forge/` | Queue/process stores, Git, policies, connectors and utilities; never re-exports other packages |
| `coc-core/` | Dependency-free foundation: logger, base errors, runtime cancellation; Node-only `./platform` (exec, WSL routing, path security) and browser-safe `./platform/path-utils` |
| `coc-agent-sdk/` | Providers, sessions, streaming, MCP and models; [SDK](sdk-wrapper.md) |
| `coc-sandboxes/` | Shared-clone/worktree lifecycle, quotas and cleanup on every host; atomic root moves preserve checkouts on lock failures and parked checkpoints preserve branches on post-move failures; [sandbox rules](../../../../packages/coc-sandboxes/AGENTS.md) |
| `coc-native/` | Rust/N-API capabilities, standalone auth/teams/whatsapp, shared messaging contract with opaque paired-account identity, symbol language server and native WebView2/WKWebView browser helper; [native contracts](../../../../packages/coc-native/AGENTS.md) |
| `coc-connector/` | CoC/forge-independent messaging facade using native contract types and Teams Azure CLI auth; `/teams` and lazy `/whatsapp` exports; [connector contracts](../../../../packages/coc-connector/AGENTS.md) |

### Tiptap packages from npm

`@plusplusoneplusplus/tiptap-kit`, `tiptap-react` and `tiptap-embeds` live in
their own repositories and are installed built from npm (not workspaces, not
submodules). To change one, land and release it upstream, then bump the version
in `coc` and `coc-dashboard`. See [Tiptap packages](spa/notes.md#tiptap-packages).

### Node package dependencies

Reusable behavior belongs behind package contracts. Workspace dependencies
resolve through npm symlinks during development; published manifests use
caret ranges or `*`.

Cross-package imports go through the target's package.json `exports` only:
no `/dist/` or `/src/` subpaths and no relative paths into another package.
Library packages never re-export another package's API (`export ... from
'@plusplusoneplusplus/<other>'`); consumers import from the owning package.
Dashboard client code (`packages/coc-dashboard/src/`) imports only its own
folder, `coc-client`, `monaco-kit` and the tiptap packages; browser-safe rules and types that
both server and dashboard need (target and chat references, cron validation,
chat folder validation, chat-style prompts, task kinds and task metadata
readers, Ralph context and grill setup, `CONFIG_SPEC` with the config types and admin
setting definitions, auto provider routing, browser approval sites, Teams status types)
live in `coc-client`. coc-desktop starts the server via
`@plusplusoneplusplus/coc/server|config`.
`scripts/check-package-boundaries.mjs` (`npm run lint:boundaries`, part of
`npm run lint`) enforces this against `scripts/package-boundaries-baseline.json`,
which lists existing violations and may only shrink: after removing one, run
`npm run lint:boundaries -- --update`.

## Development

### Commands

Run from the repository root unless noted:

| Command | Scope |
|---------|-------|
| `npm run build` | All workspace builds; `build:packages` and `compile` select the same chain |
| `npm run test` | Root `test:packages` chain; `test:all` aliases it |
| `npm run test:run -w packages/coc -- test/server/<test>.test.ts` | Targeted non-watch CoC tests; other workspaces also expose `test:run` |
| `npm run lint` | Selected workspaces listed in root `package.json` |
| `npm run ensure:native` | Ensure native addon and symbol-server binaries |
| `npm run coc:link` | Build/link the local CoC CLI dependency chain |
| `npm run dev:desktop` | Build/start Electron; build server dependencies first |

Package `test` scripts run Vitest watch mode; `test:run` is non-watch.
The root test chain excludes `coc-connector`; test it explicitly
with `npm run test:run -w packages/<name>`. Native integration tests require binaries.
The three-platform `forge-test` CI job builds the messaging consumers and runs the
connector contract/type suite against the matching native artifact. Root lint/coverage covers selected packages;
`package.json` is authoritative.
CoC CI shards have a one-hour job limit. macOS runs one test-file worker per shard
to bound concurrent native/jsdom resource use. The test wrapper's opt-in
`COC_VITEST_TIMEOUT_MS` stops its owned POSIX process group with TERM/KILL after
40 minutes, before the 45-minute step deadline; a timeout always fails.
`COC_VITEST_SAMPLE_IDLE_MS` captures external macOS process samples after two quiet
minutes, writing stacks to stderr and `COC_VITEST_DIAGNOSTICS_DIR`. macOS redirects
verbose/heap/hanging-process output to a per-shard file and prints its final 32 KiB,
preserving the test exit status. Artifacts retain complete logs and samples on
failure. These controls default off; Linux coverage and Windows retain their
configured worker limits.

CI audits production, full npm, SkillOpt and Rust dependency graphs.
`scripts/ci-npm-audit.sh` retries npm advisory endpoint failures and permits only
reviewed development advisories without patched releases; production audits
cannot use its allowlist. A parsed audit report is never treated as an endpoint
outage, and stderr stays out of the JSON it classifies. Regression tests live in
`scripts/ci-npm-audit.test.mjs`.

### Dependency order

Root `build:packages` runs:

```text
coc-core -> coc-native -> coc-agent-sdk -> forge -> coc-git-providers
-> coc-api -> coc-client -> coc-sandboxes -> monaco-kit -> coc-connector -> coc-mcp-oauth
-> coc -> coc-desktop
```

`coc`'s build runs the `coc-dashboard` build first.

Forge's prebuild builds core, native, SDK, workflow and memory before forge itself.
CoC's prebuild builds those plus forge, client, connector and the other workspace deps, then emits build
metadata; CoC's build cleans `dist` and compiles/copies the SPA. CoC's prebuild builds `devtunnel` after `coc-native`; coc-desktop's prebuild also builds `devtunnel`.
See `packages/forge/scripts/prebuild.mjs` and `packages/coc/scripts/prebuild.mjs`.
SDK imports native Git output, so native TypeScript emission must precede SDK.
Desktop packaging needs the server package built.

### Local runtime

After linking, use `coc serve --no-open`.
The CoC rebuild loop lives in
`scripts/coc-serve-loop.sh` / `.ps1`;
they install dependencies and ensure native binaries before serving.
See [Windows service](coc-service.md) for managed startup.

Use Node.js 24 for development/CI. Published workspaces and the private desktop
manifest declare `engines.node >=24`. Electron is pinned exactly in the desktop
manifest.

## Native and Distribution

### Native build boundary

Core `watch` owns shared canonical-root watchers, workspace subscriptions,
filtering, native recovery and bounded, deduplicated `WatchBatch` events with a
`rescan` flag. The N-API wrapper delivers batches through a bounded, unreferenced
wakeup; TypeScript owns folder layout. Core watch tests receive batches on
channels, while consumer tests inject delivery without filesystem timing.
See the [native batching contract](../../../../packages/coc-native/AGENTS.md#filesystem-watch-batching).

Core `git::patch_store` provides scoped bounded snapshots and shared in-flight processing. Host revisions key resolved object IDs; working-tree snapshots fingerprint fresh Git batches. Host admission binds execution options to ticket cancellation; host and supplied reads share snapshot finalization with per-read truncation and final generation checks. Single-use requests capture generations before I/O/dispatch. Individual cancellation and refresh/disposal stop direct host Git children; live waiters retry cancelled owners' failed computation. Forge `LocalPatchOptions.signal` cancels one request and its WSL transport, preserving the caller's abort reason. Unsent WSL validity polling observes revocation; tickets, listeners and timers retire on every outcome.

`coc-native`'s `build` is TypeScript-only; `build:native` requires Rust and generates
the committed bindings, N-API addon and symbol-server executable. The `skiff` crate (submodule `sdks/skiff`, repo plusplusoneplusplus/skiff) builds `skiff` with the platform backend under
`src/windows`, `src/macos`, or `src/linux`; Linux reports unavailable pending WebKitGTK.
Windows x64 uses WebView2 with a statically linked loader; macOS uses WKWebView.
The crate includes a library for shared browser contracts; `default-features = false` excludes native engine dependencies. It has its own lockfile and CI; the build scripts build it into `rust/target` and ship `skiff.<triple>[.exe]` artifacts.
Native builds retain Cargo artifacts and napi-rs's per-crate declaration cache.
Bindings are written only when their contents change. Native build journal handling
and recovery follow the [native contracts](../../../../packages/coc-native/AGENTS.md).
`ensure:native` recursively checks the native Rust tree, including `teams`,
for stale binaries, and can provision Rust;
`COC_NATIVE_AUTO_INSTALL_RUST=0` disables provisioning.
Production server persistence/index capabilities require the addon and fail
without it, rather than falling back to JavaScript. Supplied unified patches can
be parsed on a libuv worker with `loadNativeGit().parseGitPatch`; Forge
`parseFullDiffAsync` converts native metadata/chunks to public shapes through
`nativePatchToDiff`. PR snapshot fallback metadata uses this async adapter,
including decoded rename paths and empty-file existence; snapshot content transport
and its cache remain separate. Forge `diff-utils` owns wire conversion and
`createPatchDiffProvider`, the five-operation facade shared by local and supplied
remote factories. Each operation reads its loader freshly; per-file loaders retain
literal Git path/context semantics or supplied-hunk selection. Forge's `DiffContent`
and `DiffSummary` alias generated native DTOs. Patch parsing, summaries, truncation
and caches belong to Rust.

Core commit DTOs generate the public `GitCommitFile`/`GitCommitFiles` N-API
objects directly. Host and supplied metadata workers return the same DTOs;
typed Rust statuses generate literal TypeScript unions and absent counts stay omitted.
Forge `GitChangeStatus` aliases the native commit-file status.

REST commit history uses Forge `git/git-history.ts`: host `gitHistory` and supplied
WSL `prepareGitHistory`/`processGitHistory` share Rust command planning and NUL-record
parsing. Routes convert the shared DTO to their author/parent wire shape. The CLI
plan omits decoration and unpushed computation and preserves Git grep/hash selection.
WSL `GitLogService` sets `includeDetails` to retain relative dates and decoration.
Native Git's exported type and runtime capability guard derive from one name tuple.

### Supplied remote diff providers

Forge PR/iteration factories require `RemoteDiffContext` (workspaceId, host, provider-qualified repository) separately from transport routing aliases. `diff/remote-patch.ts` shares scope opening and supplied-read lifetimes with CoC PR routes. Providers retain one lazy Rust store; routes dispose request-owned stores. Continuations capture generations before authenticated I/O, including per-file processing. Refresh/dispose and caller cancellation reject delayed output; every outcome retires tickets/listeners. Rust fingerprints fresh bytes and owns snapshots/truncation. Explicit WSL scopes require distro/Linux-root identity before I/O.

### Production patch consumers

ADO patch construction uses Rust `buildRemoteGitPatch` with explicit existence and
supplied content; authenticated Forge transport reads rename bases at their original
paths and requires successful content reads. Empty existing files stay modified.
CoC `repos/pr-patch.ts` supplies combined/per-file hunks and list statistics through
request-owned Rust remote stores, capturing continuations before authenticated patch
I/O and retiring/disposal on every outcome. Scope includes selected workspace/root,
provider host/repository and PR; ADO uses the effective configured organization.
Transport and scope share one config snapshot. Rootless selections use stateless
Rust processing without inventing a checkout. Quoted paths and exact bytes survive
the HTTP adapter; native-load failures are visible. PR full-context patches use Forge
`loadComparisonPatch` and Rust direct base/head
planning/processing for host and WSL. Core `revision_patch_args` validates and selects
commit/show/range/comparison argv for host execution and worker `prepareGitRevisionPatch`;
Forge passes the same mode/endpoints through either transport. TypeScript retains missing-commit fetch/retry
and provider-hunk fallback. PR list refreshes fetch current provider bytes and convert Rust
summaries directly to diffStats; enriched rows live only in the existing list-response
cache. Combined and per-file hunk routes read current authenticated provider bytes
through the selected clone, including full-context fallback. The commit/range/working-tree
providers and production `GitRangeService` patches, file lists and statistics use
`diff/local-patch.ts`. Range detection derives file rows and uncapped totals from one
Rust snapshot before applying the display cap. Commit, branch-range and working-tree
per-file routes pass display limits into Rust and share `git/git-response.ts` wire
conversion; untruncated responses omit truncation metadata. Host commit/range/comparison patches
come from a per-root Rust `GitPatchStore` keyed by resolved object IDs; the benchmark
shares its range files and summaries.

CoC PR submission injects Forge `pullRequestGit` separately from the provider REST API (`pullRequestsApi`).
Host operations use Rust; WSL uses `runGitViaWsl` with argv `env` overrides.
Default branch: symbolic origin HEAD, remote HEAD (15s, no prompt), then `main`.
Fetch/push: 600s, no prompt. Provider CLIs use the caller's checkout.

Every linked worktree (PR submission, `worktree/worktree-service.ts`, sandboxes)
is created and removed through Forge `git/worktrees.ts` (`addWorktree` with a new
branch or `--detach`, `removeWorktree` with optional `--force`). Both use a 600s
timeout so a large checkout is never cut off, translate the target path for a WSL
repository, and take the caller's git runner so tests can inject one. Forge `discoverGitRepoRoot` handles host/WSL discovery
from files or directories.

Full-text working-tree snapshots read object IDs through Forge `readGitBlob`, with
raw bytes, an inclusive size cap and `GitBlobTooLargeError`. Host execution uses
native `gitReadBlob`; WSL uses the streaming byte transport in Forge. Both stop
on overflow and preserve index-only blobs. Binary detection stays in CoC.
Native range capabilities resolve refs and ahead counts. Rust plans/executes host Git and processes
patches, while TypeScript executes the shared plan for WSL. Working-tree all scope combines HEAD-to-index and index-to-disk patches with unstaged metadata overriding shared paths; provider operations read fresh state and batch failures propagate. WorkingTreeService per-file patches and CoC working-tree patch routes also use
this backend with full context; routes apply native truncation and expose native-load
failures as HTTP 500 while retaining empty patches for ordinary Git errors. Full-text
snapshot loaders remain separate. GitLogService commit/pending/staged patches share
the host/WSL backend; commits compare the first parent or empty tree, Rust composes
optional staged/unstaged headings, and ordinary Git failures return empty strings.
Production commit patch
routes use its git-show plan and native truncation without a route patch cache;
first-parent provider and combined-merge route semantics stay distinct. CoC
`createLocalPatchRoute` passes per-request signals through commit, branch-range and
working-tree patch reads; aborted requests or unfinished response close cancel host/WSL
work without disposing shared stores. GET-body close is not cancellation. Listeners
retire on every outcome and abandoned results/errors are not delivered. Range metadata
orchestration checks cancellation between reads and preserves abort reasons.
Commit metadata
uses Forge `loadCommitMetadata` for GitLogService file details and `loadCommitFiles`
for route rows. Rust plans/joins NUL-delimited metadata and ordered parent output
for host and WSL, preserves Git ordering and absent binary counts, and reads fresh
state without a route metadata cache. Root file lists include initial additions. Native contracts
and migration boundaries belong in the native instructions below.

`auth` comes from the auth-sdk submodule at `sdks/auth-sdk`, with its N-API bindings and TypeScript wrapper in that repo's `node/` (tested there). CoC links the auth-sdk and messaging-sdk bindings into a separate binary, `coc-native-sdks.<triple>.node` (crate `sdks/addon/`, own lockfile, audit and CI cache), and `src/sdks.ts` points both wrappers at it; `@plusplusoneplusplus/coc-native` re-exports their APIs.
It is independent of Node; its Microsoft module provides immutable source-pinned
OAuth/Azure CLI providers and explicit PKCE/device sign-in. The addon exposes
`MicrosoftTokenProvider` and `MicrosoftOAuthSignIn` through auth-sdk's `node/src/auth.ts`.
`exchange_refresh_token` shares the Microsoft transport/parser and
accepts caller-owned refresh secrets without account metadata or storage access;
native OAuth acquisition retains discovery, identity checks and locked persistence.
`exchangeMicrosoftRefreshToken(options, refreshToken, signal?)` exposes it through
an isolated one-shot native handle, with generated DTOs, bounded cancellation and
safe SDK-code/status/terminal-rejection diagnostics. It returns endpoint expiry
seconds and optional reported scope/rotation, without ID tokens.
The generic non-Teams Node refresher owns its timer, scope policy and Copilot cache.
Kusto, ADO and Teams Azure CLI authentication use native providers. Forge's ADO
resolver shares a source-pinned provider per host data directory across PR and
Azure Boards callers, with native caching/renewal and host shutdown disposal.
ADO identity lookup uses the current bearer token and organization; bearer tokens
are not persisted by TypeScript. The Teams connector owns one lazy provider per
connection/resource and delegates every credential read to the SDK; Graph/IC3
retain resource authorization and MCP-account matching. Native credential acquisition
and each hybrid Graph writer/reader startup acquisition share a thirty-second budget; outbound writes keep
their ten-second total deadline. Standalone Graph startup,
polling and writes share a provider. Teams MCP OAuth uses the connector's
host/resource-scoped `TeamsOAuthCredential`: Rust owns browser sign-in, verified
identity, OS refresh credentials and demand renewal. TypeScript stores only the
verified account descriptor and configuration binding under the host data directory.
CoC and container production callers do not import or refresh Copilot's OAuth cache.

`auth::github` owns read-only Copilot config/OS and GitHub CLI acquisition;
auth-sdk's `node/src/github-auth.ts` exposes isolated one-shot cancellation without caching or
refresh. Copilot RPC, environment/custom resolvers and service authorization
stay in TypeScript. See the native instructions for exact-key and platform contracts.
`auth::claude::acquire_token` owns source-pinned read/check/lock/re-read/
refresh/persist acquisition, with cancellation and a deadline. Callers sharing
credentials must share a private coordination directory; external Claude CLI
writers remain outside that lock protocol. auth-sdk's `node/src/claude-auth.ts` exposes one-shot
`acquireClaudeCredential(options, signal?)` with caller-owned absolute paths,
a 30-second default bounded timeout, and cancellation through Node publication.
Queued workers are revoked before I/O; running acquisition settles before
delivery. Refresh secrets stay in Rust; returned access metadata is frozen and errors contain only safe codes,
HTTP status and allowlisted rejection values.
Shared types, storage and lifecycle remain vendor-neutral. Protocol/security
contracts belong in the
[crate documentation](../../../../packages/coc-native/sdks/auth-sdk/README.md).

auth-sdk also produces the standalone `auth` executable, installed
with `cargo install --locked --git https://github.com/plusplusoneplusplus/auth-sdk`. Its
vendor dispatcher supports Microsoft `login` through Azure CLI and resource-only
`token` (`get-access-token` alias) that pins the selected CLI account into the SDK.
Direct browser/device OAuth and source-specific token commands accept explicit
configuration. Output is JSON Lines with masked secrets;
`--show-secrets` reveals full output with a warning. It has its own CI,
does not migrate consumers, and is not bundled into Node or desktop installers.
See [CLI usage](../../../../packages/coc-native/sdks/auth-sdk/README.md).

The messaging-sdk submodule at `packages/coc-native/sdks/messaging-sdk` provides
the `whatsapp` and `messaging-connector` crates and, in `crates/teams`,
the `teams` library and chat executable, with its own CI,
and always includes MCP and IC3/Trouter. Default features enable Graph and the CLI;
library-only consumers disable defaults and optionally enable `graph`.
It is installed separately with `cargo install --locked --git https://github.com/plusplusoneplusplus/messaging-sdk teams`. Usage and authentication contracts belong in the
[Teams SDK instructions](../../../../packages/coc-native/sdks/messaging-sdk/crates/teams/AGENTS.md).
messaging-sdk's `node/src/teams.ts` exposes one account-pinned session with `connect`, `request`, and `dispose`. One caller-owned credential provider serves reads and writes; see the
[Teams boundary contract](../../../../packages/coc-native/AGENTS.md#teams-capability).

The loader accepts `COC_NATIVE_PATH`, local binaries and target-specific prebuilts.
N-API binaries work in Node and Electron. Desktop packaging unpacks native
artifacts and agent runtimes from `app.asar`; bundled Codex/Claude directories
augment the server child's `PATH`. Capability details belong in the
[native instructions](../../../../packages/coc-native/AGENTS.md) and
[language-server reference](language-servers.md).

### Desktop hosts

`packages/coc-desktop/src/server-controller.ts` attaches to a healthy server or
forks one on the preferred port, using an ephemeral port when occupied.
A forked server has 120s (`DEFAULT_START_TIMEOUT_MS`) to report `listening`;
child errors/exits fail earlier, and failures kill the child.
`test/server-controller.test.ts` covers that window with fake timers. Windows CI
also runs `test/e2e/desktop-startup.e2e.test.ts` (opt-in via
`COC_DESKTOP_STARTUP_SMOKE=1`): the source-built app launches in a sandboxed
home/log/user-data dir, `COC_DESKTOP_TEST_SERVER_START_DELAY_MS` (read only by
`server-entry` via `startup-delay.ts`; unset → no delay) holds the real server
back 45s, and the test requires the seeded server identity, the rendered SPA
and a clean process-tree kill. Failed runs upload the sandbox.

### Desktop server PATH

A forked server's PATH is `buildServerEnv()` in `server-controller.ts`: bundled
agent folders, then the inherited PATH (key spelling kept, so Windows gets one
`Path`), then installation-wide executable search paths not already present.
`executable-search-paths.ts` owns OS defaults (macOS adds Homebrew and
`/usr/local`; Linux and Windows add common CLI folders), validation and
`<dataDir>/desktop-executable-paths.json` (absent = defaults). Main reads it once
per start; the agent preflight uses the same composition. Shell profiles are
never run. Attached external and remote servers keep their own environment.
CoC defaults to 4000. Enabled Windows DevTunnel hosting prefers a configured tunnel's
single HTTP binding.

`coc-desktop/src/update-install.ts` provides Electron-free installer downloads for
CoC macOS arm64 and Windows x64. It requires the selected installer's exact
`.sha256` release asset, streams bytes to a private temp directory with progress
callbacks, and verifies SHA-256 before returning an installer path. Fetch and
filesystem seams support plain Node tests. Failure or abort removes the attempt's
directory; successful downloads expose caller-owned cleanup for deferred installs.
`update-install-mac.ts` rejects translocated, disk-image and unwritable bundle
locations. It mounts the DMG readonly, stages beside the destination, and detaches
before returning a detached helper launch plan. The helper waits for the old PID,
swaps bundles with rollback, clears quarantine when present, and relaunches.
Successful installation removes staging/downloads; helper failures retain an
`install-error.txt` diagnostic and reopen the restored app. Failed detach preserves
the mount directory for safety. `update-install-win.ts` detaches a hidden
`cmd.exe /d /s /c` launcher, which starts Windows PowerShell from its system
directory. Directly detached PowerShell can exit without executing the script;
the launcher preserves execution across app shutdown. Only fixed switches and
base64 enter cmd; encoded PowerShell carries quoted path literals. The helper
waits for the old PID before starting NSIS with `/S --force-run` and a final,
unquoted `/D=` for the current app directory. Failures retain `install-error.txt`
and reopen CoC; success removes downloads.

`update-coordinator.ts` owns the shared download/restart lifecycle through
injected UI and installer hooks. One process-wide instance coalesces clicks,
reports determinate or indeterminate progress, retains verified bytes for Later
or cancelled restarts, and discards a retained release before replacing it. It
checks restart confirmation before installation and transfers file ownership to
the helper before quitting. Failures report their reason and offer the existing
`pickDownloadUrl` browser path. `dispose()`, called from `before-quit` alongside
browser disposal, aborts a download, removes deferred bytes and suppresses
further dialogs/installs; bytes being handed to a helper stay. The hooks accept an owned-server check, helper
launch and normal quit drain. `update-restart.ts` implements the restart check:
it reads the owned server's every-repo queue stats (`ChatService.GetQueue`
`stats_only`, `queue-counts.ts`) with a ten-second timeout and requests
confirmation only when the running count is nonzero. Attached or absent servers bypass the check. Invalid or
unavailable queue data rejects restart; cancellation retains verified bytes.
`main.ts` shares one coordinator across windows and connects platform helpers,
normal quit, window progress bars and the native menu. `update-ui.ts` supplies
injected native release, Restart/Later, running-count confirmation and failure
dialogs. The coordinator's silent path skips progress and confirmation dialogs, rechecks an
injected idle predicate immediately before the same installer handoff, retains
bytes while busy, and logs failures to stderr.

`update-auto.ts` is an Electron-free scheduler for opt-in Auto Update: When Idle.
`desktop-update.json` merges `autoUpdate` (`off` by default, or `idle`) with the
channel and skipped version. Enabled checks run hourly on the current channel,
share the manual check guard, honor skipped versions and download silently.
Verified bytes poll every minute for ten minutes of OS idle time plus an empty
owned-server queue across all workspaces (`GetQueue` stats: nothing queued or running). Queue errors prevent install;
attached servers use only OS idle time and stay running. `main.ts` injects
`powerMonitor`, starts the scheduler on enable or an enabled packaged launch,
stops pending installs on Off and disposes it on quit. Generation checks revoke
in-flight checks and install eligibility across Off/on transitions; OS idle,
pending ownership and Skip are revalidated after asynchronous idle checks.

Release and retained-download dialogs offer an independent system-browser
download through `shell.openExternal`, also available after interactive-update failures.
`pickDownloadUrl` resolves the selected channel's release asset by platform and
architecture, excluding container installers, with the same release page as fallback;
manual downloads require no checksum or updater availability. `update-ui.ts` validates
HTTP(S) URLs with `validateBrowserUrl` and displays browser-opening failures.

Interactive downloads start with Update; Skip, Later and channel selection retain
their check semantics. Native dialogs own keyboard access, theme and layout.
Interactive downloading disables the menu action and displays progress. A retained download exposes Restart to update
and bypasses release fetching when reopened, including offline.
`update-recovery.ts` writes `<userData>/pending-update.json` (release, download
directory, macOS staging) before helper launch and removes it if launch fails.
Packaged launches inspect it before the auto check: `install-error.txt` shows the
reason with browser fallback; a removed download directory is success; a present
directory younger than one hour is still installing and left untouched. Recovery
removes macOS staging only when `image` is empty and `previous.app` is absent.

URL hosts expose optional `BrowserHostedView.cdp(method, params)`. Electron's
`ElectronBrowserCdp` lazily attaches to the adopted guest debugger and detaches
its own attachment on close and retains the debugger emitter for destruction-safe
listener cleanup. Pending calls reject on destruction, crash, detach
or a 60-second timeout and retire timers/listeners. WebView2 forwards owner-qualified
requests to Rust `CallDevToolsProtocolMethod`, returning correlated JSON and rejecting
on tab/helper close or crash. Native navigation reserves loading before dispatch and
publishes state before acknowledgement; matching completion or committed
same-document source changes settle readiness. Correlated native popup events register
hosted handles in the root tab's owner/workspace; popup state stays independent. Close/crash retires
popup handles and requests, root close/crash retires descendants, and helper disposal
removes owner listeners. CDP timeouts retire individual requests. File previews
omit CDP; the primitive has no renderer IPC surface by itself.

`BrowserHostManager.executeControl` resolves owner-qualified URL tabs and popouts
through an exact-source SPA main frame's workspace/session binding. Typed preload
commands expose no arbitrary CDP. `withControlPage` checks the selected view's identity;
its `BrowserControlQueue` retains one page across navigation and serializes whole
input sequences. Turn abort, close, crash or 60 seconds including queue time reject
callers. Cancellation keeps outstanding CDP serialized, releases dispatched presses
and retains late snapshot counters. Every driven view receives owner-qualified,
factory-stable turn activity, including remembered selections across SPA windows.
Native popouts use trusted, viewport-reserving chrome: Electron's separate sandboxed
toolbar admits exact-source Stop IPC; WebView2 uses native controls. Stop routes to
the source conversation. Visibility is keyed by routing owner and concrete clone
reference; token-qualified completion cannot erase or restore another turn.

`browser-control-page.ts` shares snapshots, trusted input, waits, markdown reads,
eval and cropped inline JPEG capture across engines. macOS replacement uses CDP's
`selectAll` editing command; native dropdowns use bounded trusted typeahead with
exact-value verification, while list boxes use Home/arrow input. Dropdown options
without searchable labels fail explicitly. Its monotonic counter seeds
self-contained DOM/ARIA maps covering same-origin frames and open shadows.
Navigation and inaccessible frame documents expire refs. Targets scroll and translate
frame bounds before input; screenshots account for pixel ratio. Large snapshots stage
complete JSON in the page and transfer 64000-character chunks, retaining complete
baselines and ref counters. Read pages and eval JSON are bounded before CDP.
WebView2 caps native CDP replies at 900000 bytes; transport rejects/drains oversized
individual replies and rejects oversized writes without killing unrelated views.
Live fixtures exercise large results, cross-window turns and native-popup Stop
through the parser/tool/WebSocket/SPA/preload/main/CDP chain. Desktop CI builds server/SPA
artifacts and runs the workflow on Linux/macOS and Windows WebView2; feature admission
uses default-off `browserControl.enabled` ([tools](llm-tools.md)).
Linux native-frame assertions require a window manager on the isolated display;
framed control windows are mapped before measuring decoration extents. Relay
fixtures dispose browser views while the owner window remains alive, close active
HTTP connections, and report success only after server shutdown.

### Container image

The root `Dockerfile` ships the CoC server. It runs as uid 1000 with `HOME=/data`, data at `/data/.coc`, and `tini`
as PID 1. The server binds `127.0.0.1:4000`: no `EXPOSE` or published CoC port.
Use host networking or an authenticated same-network-namespace sidecar
(`deploy/tenant/`). `docker/entrypoint.sh` owns optional first-boot seeding.

Build/dependency stages separate host-platform JavaScript compilation from
target-platform production dependencies. Release CI stages Linux native prebuilts;
the image does not compile Rust. New workspaces need manifest `COPY` entries
in both install stages. Workspace lifecycle script files also need `COPY` entries
before either install runs. `BUILD_COMMIT` feeds `COC_BUILD_COMMIT` when `.git` is absent;
release builds also pass `COC_RELEASE_TAG` for the server artifact's release identity.
Docker contracts live in `packages/coc/test/docker/`.

## Versioning and Release

### npm and runtime contracts

All workspaces except private `coc-desktop` and `devtunnel` have public npm configuration under
`@plusplusoneplusplus`. Changesets uses independent versions, `main` as base, and
patch updates to internal dependencies (`.changeset/config.json`).
`npm run changeset` adds a changeset; `npm run version-packages` applies it.
`npm run publish-packages` builds its selected packages, then invokes `changeset publish`; it is not the complete root build chain.
npm publication is manual, separate from installer/image release CI.

Root and consuming manifests pin the Copilot SDK exactly, including its matching
platform runtime packages in `package-lock.json`. Runtime selection prefers that
bundled SDK runtime; child processes set `COPILOT_AUTO_UPDATE=false`.
The root development-only Copilot CLI pin supplies native vault inspection
helpers for opt-in MCP authentication tests, not the production SDK runtime.
CoC prebuild stamps `COC_RELEASE_TAG` (validated `v<semver>`, including prereleases)
and the checked-out Git commit into `core/build-info.ts`. Desktop release jobs use
the same tag for the installer manifest; Docker passes it as a build argument.
`COC_BUILD_COMMIT` overrides commit discovery for Git-free build contexts; manual
release dispatch resolves the commit from the checked-out tag, not the workflow ref.
Ordinary checkout builds use the root version with `-dev` and retain the commit.
`core/build-metadata.ts` snapshots this generated identity when loaded; ServerService
and CLI version output never read mutable npm manifests or runtime release variables.
Source-only runs without generated metadata identify as `dev`. npm package versions
remain independent of the product release.

### GitHub release workflow

`.github/workflows/release.yml` handles stable/prerelease version tags and manual
dispatch for an existing tag. It copies tag semver into the desktop manifest for
packaging. Stable releases are drafts; prereleases are published as prereleases.
Public downloads are CoC macOS arm64 DMG, Windows x64 NSIS, and Linux x64
AppImage (`CoC-<version>-x64.AppImage`) distributions with mandatory
`<installer>.sha256` sidecars computed from the installer bytes in the release
job. The job first replaces spaces in installer names with dots (GitHub's upload
naming), so sidecars name the exact asset the updater downloads; they use
standard SHA-256 output with asset basenames. Loose native binaries are
excluded.

Release CI audits dependencies and builds/tests native artifacts for Linux,
macOS and Windows on x64/ARM64; installers stage their matching target.
`dist:linux` packages the GNU x64 native artifacts and Linux Copilot runtime;
platform-specific file filters exclude foreign runtimes. AppImage needs glibc
2.36 or newer and FUSE 2, or `--appimage-extract-and-run` without FUSE.
The parallel Docker job publishes `ghcr.io/plusplusoneplusplus/coc` for
Linux amd64/arm64: stable tags get version, major.minor and `latest`; prereleases
get the full prerelease version. GitHub release creation depends on installer
jobs, not Docker. Image smoke checks require both native file and Notes indexes.
CI lives in `.github/workflows/ci.yml`.

## Workspace and Origin Boundaries

### Storage versus execution

Multi-workspace support is required. Workspace-specific data uses
`~/.coc/repos/<workspaceId>/` and
`getRepoDataPath(dataDir, workspaceId, filename)`, re-exported by
`packages/coc/src/server/paths.ts`. Do not add top-level per-repo directories.
Same-origin clones share work items and PR state under `repos/<originId>/`;
the concrete workspace still selects checkout, queue and execution.
See [server storage](server-architecture.md#storage-layout) and
[work items](spa/work-items.md).

### Canonical identity and mutations

`packages/forge/src/git/origin-id.ts` supplies synchronous, browser-safe origin
IDs: `gh_<owner>_<repo>`, `ado_<org>_<project>`, `git_<remoteHash>`, and
`local_<workspaceId>`. Server and SPA share this resolver.
`computeRemoteHash()` in `packages/forge/src/git/remote.ts` has separate,
protocol-sensitive semantics; do not substitute it for canonical identity.

Work-item storage mutations go through `WorkItemService` (origin scope) and the
server's command/write-queue boundary, never direct JSON writes.
Execution supplies a concrete workspace. Handler ownership is in
`packages/coc/src/server/work-items/work-item-*-ops.ts` (called by `rpc/work-item-service.ts`); cross-server client routing
belongs in [clone routing](spa/clone-routing.md).
