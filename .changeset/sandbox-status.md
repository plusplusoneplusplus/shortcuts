---
"@plusplusoneplusplus/coc": minor
"@plusplusoneplusplus/coc-client": minor
---

Sandbox manager status and sign-ins.

- `GET /api/sandboxes/status` reports what a caller needs to pick a server: state (ok, full, low disk, hosting off), capacity with parked count, per-repo usage and limits, free disk and clone cache size, cached repos with last fetch time, and Git sign-in state for github.com, dev.azure.com and each cached host.
- Azure DevOps sandboxes clone with this server's Azure CLI sign-in (a bearer header on clone/fetch only). Credentials never come from the requesting server.
- Admin > Sandboxes > Disk space also shows the clone cache size, parked sandboxes and sign-ins.
