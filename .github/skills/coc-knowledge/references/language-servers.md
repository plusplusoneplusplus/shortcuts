# Language Servers

The file editor and diffs get completion, definitions, references, symbols, diagnostics and semantic colors from language servers that run on the machine that owns the repo.

## How it works

- A native host in `packages/coc-native` finds, starts and supervises servers. The browser talks to it through `/ws/language-server`; `packages/coc/src/server/language-servers/` holds the sockets and settings operations.
- Presets cover TypeScript, Python (Pyright, shipped with CoC), C and C++ (clangd) and other common toolchains. Repos can add or disable definitions and set search paths in workspace settings.
- One-click Install puts a server in `<dataDir>/language-servers/<id>/`, with the host's package manager or, for Java, a pinned and checksummed download.
- C# uses Microsoft's Roslyn server, which never publishes diagnostics. The connection asks for them and passes them on as published ones (`pull_diagnostics.rs`).
- Java runs Eclipse JDT LS on any installed Java 21 or newer. Its index lives under the workspace's data folder, one per project root, never in the repo.
- The bundled `coc-symbols` server answers symbol search and fallback definitions with no setup.
- A session is keyed by workspace, editing session, definition and project root. It stops after its last user leaves and an idle period passes.
- Workspace symbol search asks every matching server and merges the results; in a project it covers all member repos.

## Rules

- Resolve executables and environment on the owning host at each start, so installing a tool and pressing Retry works.
- Report `unavailable` (not installed), `failed` and `timeout` separately, with cleaned error text.
- Definitions outside the workspace open read-only through an opaque capability tied to the requesting socket. Never expose or accept a raw host path.
- Only real working-copy text opens an LSP document. Historical diff sides use a definition lookup instead.
- Removing a workspace shuts down its servers.

See also [the module rules](../../../../packages/coc/src/server/language-servers/AGENTS.md).
