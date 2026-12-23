---
"@plusplusoneplusplus/coc-native": patch
---

coc-server no longer hands a call to the Node server when something fails in Rust: a damaged comments or schedule file, a chat database or Git read error, or a failed query to Node is now answered with a logged `internal` (or `unavailable`) error. Calls with input Rust does not handle yet still go to Node.
