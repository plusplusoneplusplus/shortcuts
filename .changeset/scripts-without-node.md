---
"@plusplusoneplusplus/coc-native": minor
---

A server from a server archive runs the agents' tool scripts (`run_tool_script`) itself, in QuickJS, and needs no Node for them. Scripts have no `Intl` there, which the tool's description says. Installed CoC keeps running scripts in Node.
