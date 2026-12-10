# CoC mobile (POC)

An Expo app that connects to a running `coc serve` and shows its workspaces, live queue and chats, and lets you send follow-ups.

## Try it

1. Start a server: `coc serve` (local), or host it on a private Dev Tunnel.
2. `cd packages/coc-mobile && npm install && npm run start`, then open it in Expo Go or a simulator (`npm run web` for a browser).
3. Enter the server URL. For a Dev Tunnel, also paste a connect token from `devtunnel token <tunnel-id> --scopes connect` (valid about 24 hours), or paste a `coc://connect?url=<server>&token=<token>` link.
