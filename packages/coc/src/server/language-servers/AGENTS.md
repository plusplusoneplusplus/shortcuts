# Language server host

A language-neutral LSP host. Language behavior stays in a definition and its adapter. The adapters' decisions (executable, arguments, project root, installer commands; `adapters.ts` calls them) and the config file's rules run natively in `coc-native` (`language-server-runtimes.ts`). Presets, the definition schema, file matching, selection, search paths and detection run natively in `coc-native` (`language-servers.ts`), as do the server process with its JSON-RPC connection (`language-server-connection.ts`) and URI mapping (`language-server-uris.ts`). The session lifecycle, the manager's bookkeeping, client-request answers, the priming document and file identity run natively too (`language-server-sessions.ts`); `session.ts` and `manager.ts` keep the process, timers, promises and handlers. Overview: [language servers](../../../../../.github/skills/coc-knowledge/references/language-servers.md).

- Definitions run an executable with an argument list, never a shell string. Reject shell metacharacters.
- Workspaces turn servers off through the `disabled` list. Presets cannot be deleted.
- Installs run only for known presets, into `<dataDir>/language-servers/<id>/`.
- Map browser URIs (`coc-file://`) to paths inside the workspace and reject anything else. Files outside it get an opaque capability bound to the socket.
- Host paths never reach the browser, including in errors.
- Advertise only implemented capabilities. Limit message size, sessions per workspace, and restarts.
- Stopping waits for exit, then kills. Deleting a workspace waits for its servers first.
- When clangd and `coc-symbols` both match, clangd's locations win.

Tests, from `packages/coc`: `node scripts/run-vitest.mjs test/server/language-servers`. The TypeScript, Rust and Python integration tests need the real servers.
