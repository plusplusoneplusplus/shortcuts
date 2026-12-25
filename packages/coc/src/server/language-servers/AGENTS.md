# Language server host

The Node end of a language-neutral LSP host that runs natively in `coc-native` (`LanguageServerHost` in `language-server-host.ts`, `rust/core/src/language_servers/`): sessions, attachments, URI mapping, configuration and installs. Language behavior stays in a definition and its adapter there. This folder owns the sockets (`ws-bridge.ts`) and the process-wide handle on the running host (`active.ts`); coc-server alone answers the settings calls. Overview: [language servers](../../../../../.github/skills/coc-knowledge/references/language-servers.md).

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
