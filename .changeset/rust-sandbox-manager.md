---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-native": minor
---

Move the sandbox manager's decisions and its own file work into Rust (coc-native `sandbox_manager`) and delete the `coc-sandboxes` package. Sandbox location and shared clone paths, per-repo quota text, admission (with the proved caps) and disk reservations with their messages, status summaries, idle and parked expiry, which clones and spare checkouts to drop, spare state files, setup outcomes, which ignored files to copy, the clone sign-in header and which worktrees belong to a sandbox now come from coc-native. CoC keeps the async orchestration (`src/server/sandboxes/sandbox-manager.ts`): Git and setup runners, locks, preparation slots and background work. No behaviour change; records and folders are unchanged.
