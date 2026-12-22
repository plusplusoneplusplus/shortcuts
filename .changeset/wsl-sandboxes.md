---
"@plusplusoneplusplus/coc": minor
---

On a Windows server, project sandboxes can live inside a WSL distribution (Admin > Sandboxes > "Make sandboxes in WSL", off by default). The checkout, Git, setup commands, terminals and the Claude, Codex and Copilot agents run in the distribution, with this computer's sign-ins; the server itself stays on Windows. Git and other commands CoC runs in WSL now get their arguments and variables unchanged, whatever characters they contain.
