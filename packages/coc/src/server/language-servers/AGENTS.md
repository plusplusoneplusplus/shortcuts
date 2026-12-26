# Language server host

Node's way to the language-neutral LSP host that runs in coc-server (`rust/server/src/language_servers.rs` in coc-native, on `rust/core/src/language_servers/`): sessions, attachments, URI mapping, configuration and installs. Language behavior stays in a definition and its adapter there. `front-language-servers.ts` calls that host, passes on the sockets that Node checks first, and says where a repo is; `active.ts` is the process-wide handle on it. Overview: [language servers](../../../../../.github/skills/coc-knowledge/references/language-servers.md).

- Definitions run an executable with an argument list, never a shell string. Reject shell metacharacters.
- Workspaces turn servers off through the `disabled` list. Presets cannot be deleted.
- Installs run only for known presets, into `<dataDir>/language-servers/<id>/`.
- Map browser URIs (`coc-file://`) to paths inside the workspace and reject anything else. Files outside it get an opaque capability bound to the socket.
- Host paths never reach the browser, including in errors.
- Advertise only implemented capabilities. Limit message size, sessions per workspace, and restarts.
- After writing a workspace's configuration, call `configChanged`; the host does not watch the file.
- Stopping waits for exit, then kills. Deleting a workspace waits for its servers first.
- When clangd and `coc-symbols` both match, clangd's locations win.

Tests, from `packages/coc`: `node scripts/run-vitest.mjs test/server/language-servers`. The TypeScript, Rust and Python integration tests need the real servers.
