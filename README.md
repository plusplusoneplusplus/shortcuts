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

Traditional AI coding interfaces trap you in a linear, back-and-forth loop — one conversation, one thread, one task at a time. CoC throws that model out and is built around **true asynchronous multi-tasking** that matches how engineers actually think and work.

> Read the full story: [From Cursor to Claude Code to CoC](https://plusplusoneplusplus.github.io/website/from-cursor-to-claude-code-to-coc.html)

The only truly limited resource in software engineering is **human attention**. CoC is designed around three principles:

- **Minimize context switching** — structured task queues and compact per-task summaries so switching tasks feels like glancing at a dashboard, not excavating a conversation thread.
- **Alignment through code review, not chat** — instead of reading long chat logs, the AI submits proposals as Git diffs or Markdown specs, and you review them with inline comments, just like a standard code review.
- **Maximize execution time** — separate the "thinking" from the "doing." Queue up plans during working hours, hand them off to the AI to execute asynchronously, and come back to results ready for review.

## Build from source

Clone with the three Tiptap source submodules, then install and build from the
repository root (Node.js 24 or newer):

```bash
git clone --recurse-submodules https://github.com/plusplusoneplusplus/shortcuts.git
cd shortcuts
npm ci
npm run build
```

For an existing clone, run `git submodule update --init --recursive` before
`npm ci`. Run it again after pulling a commit that changes a submodule pointer.
Initialize submodules before building a Docker image too.

The Tiptap packages remain npm workspaces and build from local source. They do
not require their published npm packages. Other dependencies still use your
configured npm registry. Company clones need access to the submodule Git URLs
in `.gitmodules`, or approved internal mirrors configured locally.

Commit and push library changes in the corresponding standalone repository
first. Then stage and commit its `packages/tiptap-*` pointer in shortcuts.
Each pointer pins an exact commit; CI builds that commit. Library versions and
npm releases are managed in their own repositories, outside shortcuts Changesets.

## Key Features

### Task Orchestration & Queues

Tasks run in Ask or Plan mode (read-only) or Autopilot and Script mode (read-write). Read-only tasks run in parallel with configurable concurrency; read-write tasks run sequentially to prevent conflicts. Queue up a batch of work, step away, and come back to results.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-001.png" alt="Task dashboard" width="700" />
  <br/>
  <em>Task dashboard with running and queued tasks, each in its own isolated conversation.</em>
</p>

### Asynchronous Alignment

The AI submits proposals as Git diffs or Markdown specs; you review them with inline comments. A single "Resolve All with AI" button batches all comments and sends them back in one shot — one focused review replaces a dozen interruptions.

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

Jobs can trigger on a recurring schedule — nightly, weekly, or at any specific time — enabling automated code health checks, periodic syncs, or any recurring workflow.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-004.png" alt="Schedules view" width="700" />
  <br/>
  <em>Schedules view with recurring jobs configured to run automatically.</em>
</p>

### Skills as a First-Class Feature

Skills are natively supported by the copilot-sdk. The platform handles orchestration, context, and execution; skills define what the AI knows how to do. As your skill library grows across projects, so does the AI's capability.

<p align="center">
  <img src="https://plusplusoneplusplus.github.io/website/assets/coc/coc-006.png" alt="Agent Skills" width="700" />
  <br/>
  <em>Agent Skills management, showing global and repo-scoped skills available across projects.</em>
</p>

### Multi-Repository Support

Multiple repositories and multiple clones of a single remote — without Git worktrees. Everything stays on the main branch with fixes committed as fixups.

### Decoupled Architecture

Zero dependency on an editor. CoC runs as a standalone server with a mobile-responsive dashboard. Monitor queues, review diffs, and orchestrate agents from anywhere.

### Teams Messaging

Connect Teams through the dashboard's Connections settings. The explicit
direct-message API sends to verified existing one-on-one chats through IC3,
with account/region pinning and no automatic replay. See
[Teams Direct Messages](packages/coc/README.md#teams-direct-messages) for setup,
request fields, delivery outcomes, and limitations.

## Prerequisites & Setup

### Requirements

- **Node.js ≥ 24** — [download](https://nodejs.org/)
- **GitHub Copilot subscription** — [sign up](https://github.com/features/copilot)

### How it works

CoC uses `@github/copilot-sdk` for its Copilot provider. The SDK installs a
platform-specific runtime package, so CoC does not download a runtime when it
starts. Authentication comes from `COPILOT_GITHUB_TOKEN`/`GH_TOKEN` or the
existing login under `~/.copilot`.

### Quick setup

1. Install CoC:
   ```bash
   npm install -g @plusplusoneplusplus/coc
   ```

2. Authenticate with a token, or use a separately installed Copilot CLI to
   create the login under `~/.copilot`:
   ```bash
   npm install -g @github/copilot
   copilot        # launches the Copilot CLI REPL
   /login         # type this inside the REPL, then follow the prompts
   ```

3. Start the dashboard:
   ```bash
   coc serve
   ```

**Configuration:** `~/.coc/config.yaml` — CLI flags override config file values.

> **Troubleshooting:** If you see exit code 3 ("AI unavailable"), check the
> token environment or use a separately installed `copilot` command and
> `/login` to verify the shared `~/.copilot` login.

## Run with Docker

The server ships as `ghcr.io/plusplusoneplusplus/coc` (Linux amd64/arm64) — no
clone, no local Node, no build:

```bash
docker run -d --name coc --network host \
  -v coc-data:/data \
  -v ~/projects:/work \
  ghcr.io/plusplusoneplusplus/coc:latest
# → http://127.0.0.1:4000
```

Or with Compose: `docker compose -f docker-compose.example.yml up -d`
([`docker-compose.example.yml`](docker-compose.example.yml)).

Things to know:

- **Loopback only, so `--network host` — not `-p`.** The server binds
  `127.0.0.1` inside the container by policy (same as a native `coc serve`).
  Bridge port publishing can't reach a loopback bind, so `-p 4000:4000` will
  silently not work; with host networking the container's `127.0.0.1:4000` *is*
  your host's. Docker Desktop on macOS/Windows needs 4.34+ with **Enable host
  networking** turned on. Remote access is a hop you own: SSH port-forward, a
  dev tunnel, or an authenticating reverse proxy.
- **Workspaces are in-container paths.** Chats, terminals, git and agents run
  inside the container — register repos as `/work/<name>`, not their host paths.
- **`/data` is everything persistent** (`HOME`): `~/.coc` (config,
  `processes.db`, skills, logs) plus agent logins. Keep it on a named volume.
- **Agent auth**: pass `COPILOT_GITHUB_TOKEN` / `GH_TOKEN` / `ANTHROPIC_API_KEY`
  / `OPENAI_API_KEY` as env, or mount existing host credentials from
  `~/.copilot`, `~/.claude`, and `~/.codex` under `/data/`.
- **The container runs as uid 1000.** If your host user differs, add
  `--user $(id -u):$(id -g)` so bind-mounted repos stay writable by both.
- **CLI**: `docker exec coc coc queue …`, `docker exec coc coc --version`.
  `git` and `gh` are in the image.
- **Change the port, keep the host**: `… ghcr.io/plusplusoneplusplus/coc:latest --host 127.0.0.1 --port 4100 --data-dir /data/.coc`.
- **First-boot seeding** (optional env, see [`docker/entrypoint.sh`](docker/entrypoint.sh)):
  `COC_INIT_REPOS`, `COC_INIT_CONFIG`, `COC_INIT_SKILLS_DIR`,
  `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`.
- **Graceful stop**: `docker stop` sends SIGTERM through `tini`; the queue drains
  before exit.

Running CoC as a managed service, one instance per tenant behind an auth
sidecar? See [`deploy/tenant/`](deploy/tenant/README.md).

## Monorepo Packages

| Package | Description | npm |
|---------|-------------|-----|
| [`coc`](packages/coc/) | CLI + dashboard for YAML AI workflows | [`@plusplusoneplusplus/coc`](https://www.npmjs.com/package/@plusplusoneplusplus/coc) |
| [`forge`](packages/forge/) | Core AI engine: map-reduce, git CLI, diff providers, process store, review helpers | [`@plusplusoneplusplus/forge`](https://www.npmjs.com/package/@plusplusoneplusplus/forge) |
| [`coc-workflow`](packages/coc-workflow/) | Pure DAG workflow compiler and executor | [`@plusplusoneplusplus/coc-workflow`](https://www.npmjs.com/package/@plusplusoneplusplus/coc-workflow) |
| [`coc-agent-sdk`](packages/coc-agent-sdk/) | Provider-neutral SDK wrapper (Copilot, Codex, Claude) | [`@plusplusoneplusplus/coc-agent-sdk`](https://www.npmjs.com/package/@plusplusoneplusplus/coc-agent-sdk) |
| [`coc-client`](packages/coc-client/) | TypeScript client library for the CoC server API | [`@plusplusoneplusplus/coc-client`](https://www.npmjs.com/package/@plusplusoneplusplus/coc-client) |
| [`coc-memory`](packages/coc-memory/) | Memory V2: SQLite-backed fact/episode stores with hybrid search | [`@plusplusoneplusplus/coc-memory`](https://www.npmjs.com/package/@plusplusoneplusplus/coc-memory) |
| [`coc-connector`](packages/coc-connector/) | Consolidated Teams + WhatsApp messaging connectors | [`@plusplusoneplusplus/coc-connector`](https://www.npmjs.com/package/@plusplusoneplusplus/coc-connector) |
| [`coc-native`](packages/coc-native/) | Rust/N-API native addon for file search, git, and content indexing | — |
| [`coccontainer`](packages/coccontainer/) | Multi-agent gateway for aggregating CoC instances | — |
| [`coc-desktop`](packages/coc-desktop/) | Electron desktop shell for CoC | — |

## Links

- [Blog: From Cursor to Claude Code to CoC](https://plusplusoneplusplus.github.io/website/from-cursor-to-claude-code-to-coc.html)
- [GitHub Repository](https://github.com/plusplusoneplusplus/shortcuts)
- [Report Issues](https://github.com/plusplusoneplusplus/shortcuts/issues)
- [MIT License](LICENSE)
