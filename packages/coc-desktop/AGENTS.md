# CoC Desktop

Follow [root guidance](../../AGENTS.md). Load [coc-knowledge](../../.github/skills/coc-knowledge/SKILL.md) before changes. Paths are package-relative. Demo contracts: [browser-demos.md](../../.github/skills/coc-knowledge/references/browser-demos.md).

## Core rules

- **Ownership:** settings, profiles, and history are installation-wide. Control is scoped to the exact owner, workspace, view, and session. Electron is default; WebView2 is Windows x64 opt-in. Engine changes affect new views; confirmed cleanup preserves other engines and previews.
- **Isolation:** sandbox webviews with exact-source, owner-bound, single-use attachments and main-validated file paths. Keep debugger transport in main. HTML previews and extension guests use isolated sessions, stay outside URL history/control, and survive workspace remounts.
- **History:** main records committed URL navigation, including popups. Titles and replay cannot create entries. Serialize atomic saves, expose failures, drain on shutdown, and restrict IPC to registered SPA main frames.
- **Input:** serialize complete sequences per view with cancellation and bounded execution; finish dispatched releases. Background work must not steal focus or selection. Screen-required actions wait for the user with deadlines paused. Frame refs expire with document changes; unsupported runtimes fail without weakening security.
- **Consent:** clipboard replacement requires consent. Site approval gates agent main-frame navigation and redirects; the server owns temporary and persistent decisions. Approval waits pause deadlines; cancellation denies pending loads. Human takeover pauses one turn in memory; return validates fresh context. Never replay unknown input outcomes or persist handoff sessions.
- **Upgrades:** manual downloads stay independent of auto-update, match release/platform/architecture, and open through validated system-browser URLs. Windows installer helpers must survive shutdown and have real-process regression coverage.
- **Version:** `cocDesktop.getAppVersion()` reads `app.getVersion()` through exact-owner main-frame IPC (`-dev` for unpackaged runs). It identifies the desktop app only; an attached/remote server retains its own build identity.

## Browser

- Installed extension guests accept only saved canvas IDs through the trusted local SPA bridge. Reload uses the fixed local server to retire the exact conversation/extension runtime and replace the guest; preserve saved input, reject stale replies, and keep other workspace/conversation runtimes intact.
- `find-bar-host.ts` shares one Chromium find bar per window between the SPA and authorized extension guests. Guest shortcuts route in main without a preload; the SPA keeps its bubble-phase `defaultPrevented` ownership. Focus switches, guest navigation/crash and closure retire searches; results must match the active target and request.
- `native-theme.ts` sets `nativeTheme.themeSource` from the SPA's theme (`cocDesktop.setThemeSource`, sent by `ThemeProvider`; Auto = `system`), so extension canvas guests' `prefers-color-scheme` matches the app theme.
- `browser-view-host.ts` registers exact-source SPA owners and gates IPC. Auth and the raw debugger stay in main.
- Extension canvas recovery stays owner-bound. Never accept guest-supplied replacement sources or expand the guest origin gate; see [canvas runtime](../../.github/skills/coc-knowledge/references/spa/canvas.md).
- `browser-host-manager.ts` keeps session routing apart from native view identity. URL views and Electron file previews share the manager and keep distinct profiles, permissions, and control eligibility.
- AI control reaches a view only through `BrowserHostedView.control`. Cancellation still finishes dispatched mouse and key releases.
- Command validation and annotation-payload serialization use coc-native's required Rust shared-helper capability. Browser UI contracts come from coc-shared's Rust-generated declarations; page capture and host ownership stay in Electron.
- WebView2 control waits for pending site decisions, approved navigation, and document load before CDP. A cancelled pre-approval cannot make the blank document ready. Denial and dispatch failure reach the caller; cancellation, replacement, and closure retire that view's wait.
- Native approvals keep exact HTTP(S) origins only for the active view's control lease. Return navigations to an approved origin keep method and body. Disabling the gate clears approvals. Turn replacement dispatches disable before enable, even inside one microtask.

## Annotation

- One generation-matched start/drain/stop/remove/capture/captured contract runs in an isolated world shared by both engines.
- Chrome stays in a closed shadow root inside a full-viewport unscripted `about:blank` iframe sandboxed with only `allow-same-origin`. The reset `*` rule must not paint the hidden `<style>`. Child-document input cannot traverse pre-existing page window handlers. Hit-testing and capture hide the outer frame; geometry belongs to the page. Frame removal or document replacement revokes the generation.
- Electron loading uses main-frame state so a child frame cannot end annotation. Escape discards the draft, then exits. Tab stays inside the editor and pins.
- Save emits `{type:'comment',id,number,comment,selection}`; delete emits `{type:'delete',id}` and renumbers. Caps: 8000 UTF-16 units, 100 pins, selection-time document coordinates. Remove targets the original generation, drains deletes, and ignores callbacks after revocation.
- Selectors are unique in their document or shadow root; resolve `shadowHosts` outermost-first. Null means no unique path. Captured site content is untrusted. Comments and page context are separate JSON fields. Supply current pin numbers, including a single immediate send.
- Main starts with `captureRequired:true`. Save stays disabled until the matching `captured` ack. Edits keep the original capture id. PNG bytes stay out of DOM commands. Delivery calls the internal capture and never re-enqueues it.
- Capture hides chrome, keeps the input shield, waits two animation frames (1s paint timeout), and rechecks draft, scroll, viewport, and DPR. Reject late images after revocation.
- Electron crops with `capturePage(rect)` around the selection. Start the DIP rect on a whole device pixel and pad the far edge by one DIP. Both engines crop in `browser-annotation-crop.ts` without resampling. Far-edge selections trim to the last displayed pixel; elsewhere a short image fails. Caps: 16 Mi pixels, 20 MiB PNG. Only a correlated pending capture reply may use a 28 MB frame. CDP and events stay at 1 MiB. Close, crash, navigation, hide, and zoom reject late captures. File previews and popouts have no capture.
- Admit one URL document after ownership and settled human takeover, then require the committed main-frame URL and MIME. Refuse PDFs, non-HTTP(S), and registered SPA surfaces. SPA exclusion matches origin and path across query and hash and grants no navigation permission. Stop revokes delivery synchronously; await cleanup before replacement. Reservations exclude AI dispatch and demo recording through teardown.
- Bridge IPC is exact-source SPA main frames. Each mode uses a fresh renderer request id. Stale Stop or Remove cannot affect a replacement. Preload exposes `browser.annotation`. Never install annotation scripts on future documents or expose CDP to the SPA.

## Downloads, demos, shutdown

- Downloads are installation-wide. WebView2 keeps the original native operation behind a one-time exact-view deferral. Paths and native operation ids stay in main. Renderer actions use store ids. Native progress, not approval, determines completion. Pending approval is bounded and expires. Approved transfers survive source teardown. Blob support never broadens navigation policy.
- Demos are default off, Electron-only, and memory-only until reviewed Send. Never add typed values, screenshots, page dumps, or renderer debugger access. Keep popup opener identity separate from root SPA tab routing. Recording excludes queued AI commands for that routing, workspace, and chat. Equal raw ids on other servers stay independent. The same chat spans windows. Reject late results after pause, discard, close, or reload. Auto-stop only after tabs, pending descendants, and close drains finish. Expiry, failed adoption, and Stop must disclose gaps.
- Confirm unsent drafts before shutdown side effects. Do not restart a server or change live settings without explicit authorization.

## Server environment

`executable-search-paths.ts` owns installation-wide executable search paths (`desktop-executable-paths.json`; absent = OS defaults). `buildServerEnv()` keeps bundled agent folders first, the inherited PATH next, and appends configured folders; the Windows PATH key keeps its inherited spelling. Main reads the list once per start, so saves apply on the next app start; attached external servers are never changed. Only the exact registered SPA main frame may read or write it over `coc-desktop:executable-paths-*`. Never execute shell profiles to discover PATH.

### Rust front

When coc-native has a `coc-server` binary (bundled under `prebuilt/<triple>/`, unpacked from the asar; `findCocServerBinary()`), `attachOrStart` starts the same `server-entry.js`, run by Electron as Node, behind it (`server-front.ts`): coc-server binds the chosen port, the entry listens on the `-p`/`-H` it passes, and readiness is `GET /api/health` answering through the front. There is no IPC channel: with `COC_DESKTOP_STDIN_CONTROL=1` the entry reads JSON control lines on stdin (`coc-server --forward-stdin`), so quit's drain is `ServerHandle.requestShutdown`; the end of stdin (app or coc-server gone, or a force kill after a drain overran) closes the server within `PARENT_GONE_EXIT_MS`. If coc-server cannot spawn or exits before ready, the server is forked directly; a readiness timeout is an error, as for the fork. `COC_DESKTOP_RUST_FRONT=0` forks directly. Attach to an external server is unchanged. Like the fork, an exited server (admin restart's exit 75 included) is not respawned. `scripts/smoke-packaged-coc-server.mjs` runs each release's packaged server this way.

## Dev Tunnel

The Electron-free profile runtime is `@plusplusoneplusplus/coc-native/devtunnel`. Rust owns reconciliation and the HostManager state machine; its Node bridge executes injectable I/O effects. `main.ts` selects `SHORTCUTS_PROFILE` or the built-in CoC JSON once at startup; `devtunnel-glue.ts` uses that runtime for persistence, pre-attach port lookup and hosting. The filename is forwarded only to an owned fork; an external server needs its own matching selector. Invalid profiles/capabilities fail before startup. Desktop owns Electron wiring, resume/unlock nudges and `devtunnel-modal.ts`; shared contracts and tests belong in coc-native.

## Updates

One `UpdateCoordinator` serves manual updates and opt-in Auto Update: When Idle. Invalid `desktop-update.json` modes default to Off. Install needs ten minutes of OS idle and an empty unfiltered owned-server queue. External servers use OS idle only and are never stopped. Recheck idle and cancellation after async queue reads. Off cancels pending automatic installs. Quit disposes the scheduler before the coordinator. Manual browser downloads stay independent. The Windows helper keeps real-process coverage.

## Validation

Release packaging uses `dist:mac`, `dist:win`, and `dist:linux` (x64 AppImage).
Stage the matching native prebuilts first; keep Copilot runtime exclusions
platform-specific so Linux retains its agent. Release policy tests live in
`scripts/release-workflow.test.mjs` at the repository root.

`npm run build`. Targeted tests: `npm run test:run -- test/<file>`. Lint: `npx eslint src/<file> --quiet`.

Linux webview e2e, after desktop compile and SPA stylesheet build:

`ELECTRON_DISABLE_SANDBOX=1 COC_DESKTOP_E2E_NO_SANDBOX=1 COC_DESKTOP_E2E=1 xvfb-run -a npm run test:run -- test/e2e/browser-webview-layer.e2e.test.ts`

Windows WebView2 runtime behavior needs a Windows host. Real desktop interaction needs manual verification.
