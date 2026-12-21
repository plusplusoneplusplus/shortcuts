---
"@plusplusoneplusplus/coc-native": patch
"@plusplusoneplusplus/coc-agent-sdk": patch
---

Stop's cleanup of a Claude CLI's leftover processes (background shells, dev servers, their children) now runs in Rust; same rules as before (only that CLI's tree, never CoC or its process group, never a recycled PID).
