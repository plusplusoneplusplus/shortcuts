---
"@plusplusoneplusplus/forge": minor
---

Squash SQLite schema migrations below v39 into the base CREATE statements and refuse databases older than v39 (CoC releases before October 2026) with `UnsupportedSchemaVersionError`, which tells the user to open the data once with v3.5.59 first. Fresh and v39-upgraded databases end up with the same schema as before.
