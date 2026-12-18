<p align="center">
  <img src="packages/coc/assets/icons/coc-icon-256x256.png" alt="CoC Logo" width="128" />
</p>

<h1 align="center">CoC (Copilot of Copilot)</h1>

<p align="center">
  A cockpit built for AI — asynchronous multi-tasking, task orchestration, and collaborative code review for AI-assisted engineering.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@plusplusoneplusplus/coc"><img src="https://img.shields.io/npm/v/@plusplusoneplusplus/coc.svg" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@plusplusoneplusplus/forge"><img src="https://img.shields.io/npm/v/@plusplusoneplusplus/forge.svg?label=forge" alt="forge version" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License" /></a>
</p>

---

## Why CoC?

The scarce resource in AI-assisted engineering is human attention. CoC is built around asynchronous multi-tasking instead of one linear chat:

- **Minimize context switching:** task queues with compact per-task summaries.
- **Align through review, not chat:** the AI proposes Git diffs or Markdown specs; you review them with inline comments.
- **Maximize execution time:** queue plans while you work, let agents execute, and come back to results.

Background: [From Cursor to Claude Code to CoC](https://plusplusoneplusplus.github.io/website/from-cursor-to-claude-code-to-coc.html).

## Features

### Task queues

Chats run in Ask mode (read-only, parallel) or in Autopilot and Ralph modes (read-write, run one at a time per repo to avoid conflicts). Sentinel chats dispatch and track work across other chats. Queue a batch of work, step away, and come back to results.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-001.png" alt="Task dashboard" width="700" />
  <br/>
  <em>Task dashboard with running and queued tasks, each in its own isolated conversation.</em>
</p>

### Review-based alignment

The AI submits proposals as Git diffs or Markdown specs; you review them with inline comments. Resolve with AI sends every open comment back in one batch, so one focused review replaces a dozen interruptions.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-002.png" alt="Spec review" width="700" />
  <br/>
  <em>Spec review with root cause analysis and proposed fix, reviewed via inline comments.</em>
</p>

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-005.png" alt="Diff review" width="700" />
  <br/>
  <em>Diff review with inline comment thread for asynchronous code feedback.</em>
</p>

### Scheduling

Schedules run jobs nightly, weekly, or at set times for code health checks, syncs, and other recurring work.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-004.png" alt="Schedules view" width="700" />
  <br/>
  <em>Schedules view with recurring jobs configured to run automatically.</em>
</p>

### Skills

Skills define what agents know how to do; CoC handles orchestration, context, and execution. Skills can be global or scoped to a repo.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-006.png" alt="Agent Skills" width="700" />
  <br/>
  <em>Agent Skills management, showing global and repo-scoped skills available across projects.</em>
</p>

### More

- **Multi-repository:** many repositories, projects, and many clones of one remote.
- **Editor-independent:** a standalone server with a mobile-responsive dashboard and an Electron desktop app.
- **Messaging:** Teams and WhatsApp connections from the dashboard's Connections settings. See [Teams direct messages](packages/coc/README.md#teams-direct-messages).

## Install and run

Requires Node.js >= 24 and at least one agent provider login (GitHub Copilot, Claude, or Codex).

```bash
npm install -g @plusplusoneplusplus/coc
coc serve            # dashboard at http://127.0.0.1:4000
```

Copilot authenticates from `COPILOT_GITHUB_TOKEN`/`GH_TOKEN` or an existing login under `~/.copilot` (create one with the separately installed Copilot CLI: `copilot`, then `/login`). Exit code 3 ("AI unavailable") means no usable login was found.

Configuration lives in `~/.coc/config.yaml`; CLI flags override it. See [packages/coc](packages/coc/README.md) for commands.

## Desktop downloads

[GitHub Releases](https://github.com/plusplusoneplusplus/shortcuts/releases) provides
macOS (Apple Silicon) DMG, Windows x64 installer, and Linux x64 AppImage downloads,
each with a `.sha256` checksum. Linux requires glibc 2.36 or newer and a desktop
session. Make the AppImage executable (`chmod +x CoC-<version>-x64.AppImage`),
then launch it. Install FUSE 2 (`libfuse2` on Debian; `libfuse2t64` on Ubuntu 24.04),
or launch with `--appimage-extract-and-run` when FUSE is unavailable.

## Run with Docker

The server ships as `ghcr.io/plusplusoneplusplus/coc` (Linux amd64/arm64):

```bash
docker run -d --name coc --network host \
  -v coc-data:/data \
  -v ~/projects:/work \
  ghcr.io/plusplusoneplusplus/coc:latest
# -> http://127.0.0.1:4000
```

Or `docker compose -f docker-compose.example.yml up -d`.

- **Use `--network host`, not `-p`.** The server binds `127.0.0.1` inside the container, which bridge port publishing cannot reach. Docker Desktop needs 4.34+ with host networking enabled. For remote access, use an SSH forward, a dev tunnel, or an authenticating reverse proxy.
- **Register repos by container path** (`/work/<name>`); chats, terminals, Git, and agents run inside the container.
- **`/data` is `HOME`** and holds `~/.coc` plus agent logins. Keep it on a named volume.
- **Agent auth:** pass `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY`, or mount `~/.copilot`, `~/.claude`, `~/.codex` under `/data/`.
- **The container runs as uid 1000.** Add `--user $(id -u):$(id -g)` if bind-mounted repos need another owner.
- **Optional first-boot seeding:** `COC_INIT_REPOS`, `COC_INIT_CONFIG`, `COC_INIT_SKILLS_DIR`, `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL` (see [`docker/entrypoint.sh`](docker/entrypoint.sh)).
- `docker stop` drains the queue before exit. `git` and `gh` are in the image; run the CLI with `docker exec coc coc ...`.

For one managed instance per tenant behind an auth sidecar, see [`deploy/tenant/`](deploy/tenant/README.md).

## Build from source

```bash
git clone --recurse-submodules https://github.com/plusplusoneplusplus/shortcuts.git
cd shortcuts
npm ci
npm run build
```

In an existing clone, run `git submodule update --init --recursive` before `npm ci`, and again after pulling a submodule pointer change (including before Docker builds). The submodules are the Rust auth and messaging SDKs (with their Node bindings) under `packages/coc-native/sdks/`. The Tiptap editor packages come from npm: change them in their own repositories, publish a release, then bump the version here.

## Packages

| Package | Description |
|---------|-------------|
| [`coc`](packages/coc/) | CLI, server, and dashboard ([npm](https://www.npmjs.com/package/@plusplusoneplusplus/coc)) |
| [`forge`](packages/forge/) | Core engine: Git CLI, diff providers, process store, review helpers ([npm](https://www.npmjs.com/package/@plusplusoneplusplus/forge)) |
| [`coc-agent-sdk`](packages/coc-agent-sdk/) | Provider-neutral agent SDK wrapper (Copilot, Codex, Claude) |
| [`coc-api`](packages/coc-api/) | Protobuf + Connect API: generated TypeScript client, server types and mock server |
| [`coc-connector`](packages/coc-connector/) | Teams and WhatsApp connectors |
| [`coc-native`](packages/coc-native/) | Rust/N-API addon: file search, Git, indexing, auth, messaging |
| [`coc-desktop`](packages/coc-desktop/) | Electron desktop app |
| `tiptap-kit`, `tiptap-react`, `tiptap-embeds` | Editor packages ([npm](https://www.npmjs.com/package/@plusplusoneplusplus/tiptap-kit), own repositories) |

## Links

[Issues](https://github.com/plusplusoneplusplus/shortcuts/issues) · [MIT License](LICENSE)
