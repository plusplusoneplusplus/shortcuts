---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-desktop": patch
---

`coc serve` with `COC_SERVE_RUST_FRONT=1` now says "started through coc-server" only once the server answers on its port. If coc-server ends before that (a cut-off file, one built for another processor), or no coc-server file is found, it logs why and starts the server directly, after the server coc-server started (if any) has ended, so two servers never share the data folder.

When `coc serve` or the desktop app starts the server without coc-server, any `COC_STORE_OWNER_*` or `COC_SERVICE_OWNER_*` set to `server` goes back to Node, and `coc serve` logs which ones. Before this, those stores refused every call. Both servers use the same files.
