---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-desktop": patch
---

No fallback to Node when coc-server can't start. With `COC_SERVE_RUST_FRONT=1`, `coc serve` says "started through coc-server" only once the server answers on its port. If no coc-server file is found, or coc-server ends before the server is ready (a cut-off file, one built for another processor), `coc serve` logs `coc serve: coc-server can't start: <reason>` with what to do as its last line and exits with code 78, so a service manager can stop instead of restarting it in a loop. `COC_STORE_OWNER_*` or `COC_SERVICE_OWNER_*` set to `server` without coc-server fail the same way.

The desktop app shows the same error instead of starting the server without coc-server, also when coc-server is not bundled.

The server removes these switches from its own environment once it has read them, so agents, terminals, sandboxes and the test servers they start never see them.
