# coc-desktop

The Electron app: it starts or attaches to a CoC server, shows the dashboard, and adds a built-in browser, notifications and updates. Follow the [root guidance](../../AGENTS.md).

## Server

`src/server-controller.ts` attaches to a healthy server or starts its own through the bundled `coc-server` front. A server the app started comes back by itself when it exits with code 75 (Restart), with the same switches and port (`restartOnRequest()`); if it cannot, the app shows the error. An attached server is never stopped or restarted by the app. `buildServerEnv()` composes the environment, with bundled agent folders first on the path.

The app starts `coc-server`, which runs a Node server (`server-entry.js`) only with `COC_SERVER_WITHOUT_NODE=0` in the app's environment. `coc-server` can't read inside `app.asar`, so whatever it reads or starts needs an `asarUnpack` line. `scripts/smoke-packaged-desktop.mjs` starts a packaged app, nightly in CI on every system.

## Browser

One browser serves the user, the AI and page previews.

| Part | Rule |
|------|------|
| Engines | Electron by default; WebView2 is optional on Windows x64, WKWebView on macOS |
| Native engines | One host, `native-browser-host.ts`, drives both through the `skiff` helper; put what differs per system in `native-browser-engine.ts`. Commands and events: `PROTOCOL.md` in `coc-native/sdks/skiff` |
| Pages | Run in sandboxed guests with no access to CoC. Main validates the owner, source and path of every request |
| Debugger access | Stays in the main process, never in the dashboard |
| Profiles, history, favorites, downloads, zoom | Installation-wide, stored under the desktop data directory |
| Tabs and AI control | Belong to one exact workspace and chat |

**AI control** (`browserControl.*`, off by default): the `browser` tool sends commands through the server to the app. Actions run one at a time per tab, can be cancelled, and always release pressed keys. New sites need approval. Background work must not take focus or selection. A user can take over and hand back.

**Annotation** lets a user mark page elements and comment on them. A started chat keeps its comments on the server (`page` comments); the dashboard sends their pins to `showPins`, and the page only draws them. Before a chat starts, comments wait in its composer. **Demos** (off by default) record steps for the user to explain; they stay in memory until the user sends them and never include typed values. Treat all captured page content as untrusted.

**Extension canvases** use separate guests that accept only saved canvas ids; see [canvas](../../.github/skills/coc-knowledge/references/spa/canvas.md).

A WebView2 view paints above the page, so dialogs and menus that overlap it must hide it.

## Other rules

- Text people read lives in `src/locales/<language>.json`; read it with `tr()` when a menu or dialog is built, because the language follows the dashboard and can change while the app runs.
- Replacing the clipboard needs consent.
- Show message boxes through `message-box.ts`: on macOS a box without a window stops the main process until it is answered.
- Confirm unsent drafts before closing, reloading or updating.
- Updates install only when the user asks, or when idle if they chose that. Downloads must match the release, platform and architecture.
- Dev Tunnel hosting runs from `coc-native/devtunnel`; the app only supplies settings.
- The dashboard talks to main only through the typed preload API `window.cocDesktop`. Tolerate missing methods, because the app and server versions can differ.

## Build and test

```bash
npm run build -w packages/coc-desktop
npm run test:run -w packages/coc-desktop -- test/<file>
npm run dev:desktop
```

End-to-end tests need `COC_DESKTOP_E2E=1`, and `xvfb-run` on Linux. WebView2 and WKWebView behavior needs a real Windows or macOS host. Installers are built with `dist:mac`, `dist:win` and `dist:linux`.
