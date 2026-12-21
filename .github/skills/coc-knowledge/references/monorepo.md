# Monorepo, Build and Release

## Packages

npm workspaces under `packages/`. Node.js 24 or newer.

| Package | Owns |
|---------|------|
| `coc` | CLI, HTTP server, agent providers (`src/agents`); [server architecture](server-architecture.md) |
| `coc-dashboard` | React dashboard, built into the server's client assets; [shell](spa/shell.md) |
| `coc-desktop` | Electron host, browser integration, installers; [rules](../../../../packages/coc-desktop/AGENTS.md) |
| `coc-api` | Protobuf contracts, generated Connect clients, mock server; [API](rest-api.md) |
| `coc-shared` | Browser-safe contracts, config types and helpers |
| `forge` | Process and queue stores, Git adapters, skills, connectors, utilities |
| `coc-core` | Logger, errors, cancellation, process execution |
| `coc-sandboxes` | Sandbox checkouts, clone cache, quotas, cleanup; [rules](../../../../packages/coc-sandboxes/AGENTS.md) |
| `coc-native` | Rust capabilities behind N-API, SDK bindings, helper binaries; [rules](../../../../packages/coc-native/AGENTS.md) |
| `monaco-kit` | Shared Monaco setup and workers |

External dependencies with their own repositories:

- `auth-sdk`, `messaging-sdk` and `skiff` are Rust submodules under `packages/coc-native/sdks/`.
- `@plusplusoneplusplus/tiptap-kit`, `tiptap-react` and `tiptap-embeds` come from npm. Change and release them upstream, then bump the version here.

## Node package dependencies

- Import another package only through its `package.json` `exports`. `npm run lint:boundaries` enforces this.
- The dashboard may use `coc-api`, `coc-shared`, `monaco-kit` and the Tiptap packages, never server code.
- Logic that has a Rust owner has no TypeScript fallback. A missing native addon is a startup failure.

## Commands

| Command | Use |
|---------|-----|
| `npm run build` | Build every package in dependency order |
| `npm run ensure:native` | Build or refresh the native addon and helpers (installs Rust if missing; `COC_NATIVE_AUTO_INSTALL_RUST=0` turns that off) |
| `npm run test:run -w packages/<pkg> -- <file>` | Run selected tests once |
| `npm run lint` | Boundary check and linters |
| `npm run coc:link` | Build and link the local `coc` CLI |
| `npm run dev:desktop` | Build and start the Electron app |
| `npm run mock-server -w packages/coc-api` | API mock server with fixtures |

Dependencies resolve built output, so rebuild a changed package before testing one that consumes it.

## CI

`.github/workflows/ci.yml` runs what `scripts/ci/changes.sh` selects. Draft PRs get the fast Linux checks; ready PRs get the full matrix; docs-only PRs skip most of it. Main runs the full suite nightly. Dependency audits are strict for production; development-only exceptions are reviewed and expire.

## Release

- Installers and the container image are built from `v*` tags by `.github/workflows/release.yml`. Use the `release` skill. The build stamps the tag and commit as the runtime version; the root manifest version is only a fallback.
- Desktop targets: macOS arm64, Windows x64, Linux x64 AppImage, each with a `.sha256` file.
- The `Dockerfile` image (`ghcr.io/plusplusoneplusplus/coc`, amd64 and arm64) runs as uid 1000 with data in `/data/.coc`, bound to loopback. Deployment behind an authenticating sidecar is in `deploy/tenant/`.
- npm packages use changesets (`npm run changeset`).

## Running as a service

`scripts/coc-serve-loop.sh` and `.ps1` install, build and restart the server in a loop, and can host a Dev Tunnel (see [remote servers](remote-servers.md)). On Windows, `scripts/Manage-CoCService.ps1` runs the same loop as a Task Scheduler startup task (`install`, `start`, `stop`, `status`, `logs`); logs go to `~/.coc/logs/coc-service.log`.
