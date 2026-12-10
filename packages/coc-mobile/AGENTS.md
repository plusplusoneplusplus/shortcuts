# coc-mobile

Expo (React Native) app for iOS and Android that wraps the CoC web dashboard. It runs no server logic and has no screens of its own beyond a server picker: the dashboard, served by `coc serve` (normally through a private Dev Tunnel), runs in a full-screen WebView.

## Layout

- `App.tsx`: picks the server (saved URL, or a `coc://connect?url=…` link) and shows either the picker or the dashboard.
- `src/core/server.ts`: platform-free URL parsing and link rules; unit-tested with vitest. Nothing in `src/core` may import `react-native`, Expo or the DOM.
- `src/platform/`: `storage.ts` (`expo-secure-store`) and its `.web.ts` variant.
- `src/screens/ConnectScreen.tsx`: server URL entry. `DashboardScreen.tsx`: the WebView; `DashboardScreen.web.tsx` just navigates the browser.

## Rules

- Dashboard features belong in the dashboard (`packages/coc`), not here. The app only adds what a browser tab can't: picking servers, Android back, opening outside links in the system browser, keeping the WebView alive.
- Auth is the Dev Tunnel's own browser sign-in (Microsoft or GitHub). Its cookie must persist, so keep `sharedCookiesEnabled`/`thirdPartyCookiesEnabled`; the dashboard's REST, `/ws` and SSE ride on it. The first load sends `X-Tunnel-Skip-AntiPhishing-Page` to skip the tunnel's warning page.
- New windows: other origins open in the system browser (`opensExternally`); same-origin pop-outs load in place.
- This package is not in the root npm workspaces and has no CI job. Install inside this folder; `.npmrc` sets `legacy-peer-deps` to avoid an npm peer-resolution crash.
- Expo changes every SDK: check the versioned docs for the `expo` major in `package.json` before using an Expo or RN API, and take native module versions from `node_modules/expo/bundledNativeModules.json` (`npx expo install` does this when it can reach Expo's API).

## Commands

```bash
npm install            # in packages/coc-mobile
npm run start          # Expo dev server; open in Expo Go or a dev build
npm run typecheck
npm run test:run       # vitest, src/core only
```
