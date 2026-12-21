---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/forge": major
"@plusplusoneplusplus/coc": patch
---

The Git tab's branch service now runs in Rust. Branch listing, switching, creating, deleting, merging, push/pull/fetch, stash, cherry-pick, patch export/apply, commit rewording/dropping and repository state are one native call each, for host repositories and for repositories inside a WSL distro alike; the answers are unchanged. `BranchService`, its result types, `parsePorcelainV2BranchStatus`, the network-credential provider (`setGitNetworkEnvProvider`) and the `safe.directory` helpers moved from forge to coc-native.
