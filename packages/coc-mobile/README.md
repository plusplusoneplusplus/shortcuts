# CoC mobile

A small iOS and Android app that opens your CoC dashboard. It runs nothing itself: `coc serve` serves the dashboard, usually through a private Dev Tunnel, and the app shows it full screen.

## Try it

1. Host CoC on a Dev Tunnel (CoC desktop: Dev Tunnel menu), and note the tunnel URL.
2. `cd packages/coc-mobile && npm install && npm run start`, then open it in Expo Go or a simulator.
3. Enter the tunnel URL (or open a `coc://connect?url=<tunnel URL>` link) and sign in with the account that owns the tunnel. The sign-in is remembered.

Tap **Servers** at the top to switch servers. Links to other sites open in your phone's browser.
