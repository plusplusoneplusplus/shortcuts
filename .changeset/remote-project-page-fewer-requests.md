---
"@plusplusoneplusplus/coc": patch
"@plusplusoneplusplus/coc-dashboard": patch
"@plusplusoneplusplus/coc-api": patch
---

Remote project pages open faster. Ralph attention is one request per server (new `repo_ids` field on ListAutomations; older servers still get one request per repo) and runs once per load instead of twice. Git info is read in groups of five repos per server. Ralph attention, git info, badge counts and extension lists wait for the first chat messages (or 3 seconds). The open chat is no longer re-read when its list entry is missing.
