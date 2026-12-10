# coc-mobile

Expo (React Native) app for iOS and Android. It is only a client of a running `coc serve`: no server logic, no local stores. Design: CoC mobile app design doc (code sharing + Dev Tunnel channel).

## Layout

- `src/core/`: platform-free code. `connection.ts` (server URL, `coc://connect?url=&token=` pairing links, Dev Tunnel header), `client.ts` (builds a `CocClient` whose REST, WebSocket and SSE all carry the tunnel token), `chat.ts` (pure chat-stream state), `hooks.ts` (React hooks over coc-client). Nothing here may import `react-native`, Expo or the DOM; it is the seed of a package shared with the web dashboard.
- `src/platform/`: per-platform pieces. `runtime.ts` (RN `WebSocket` with headers, `react-native-sse`), `storage.ts` (`expo-secure-store`); `*.web.ts` variants serve Expo web.
- `src/screens/`, `src/ui/`: React Native screens styled with NativeWind, using the dashboard's Tailwind 3 class names.
- `App.tsx`: connection state and a small route stack (no router yet).

## Rules

- Talk to the server only through `@plusplusoneplusplus/coc-client`. Metro and `tsconfig.json` resolve it to `../coc-client/src`, so there is no build step; add missing endpoints to coc-client, not here.
- Reuse dashboard logic by importing pure modules (no DOM, no server imports) rather than copying them; add their folder to `watchFolders` in `metro.config.js`.
- Remote reach is a private Dev Tunnel. Send the token only as `X-Tunnel-Authorization: tunnel <token>` (see `tunnelHeaders`) and keep it in secure storage. Browsers cannot set headers on WebSocket/EventSource, so Expo web only works against servers that need no token.
- This package is not in the root npm workspaces (it needs React 19; the dashboard is on React 18) and has no CI job. Install inside this folder; `.npmrc` sets `legacy-peer-deps` to avoid an npm peer-resolution crash.
- Expo changes every SDK: check the versioned docs for the `expo` major in `package.json` before using an Expo or RN API, and prefer `npx expo install` for native modules.

## Commands

```bash
npm install            # in packages/coc-mobile
npm run start          # Expo dev server (Expo Go / dev build)
npm run web            # Expo web, handy against a local coc serve
npm run typecheck
npm run test:run       # vitest, src/core only
```
