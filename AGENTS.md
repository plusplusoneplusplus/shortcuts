# AGENTS.md

Guidance for AI agents in this repository. Never create documentation files unless asked.

## Key Design Choice (Maintained manually, AI should NEVER update this section)

- CoC:
  - multi-repo support is required. Never design or implement a feature that would break multi-repo scenario.
  - copilot-sdk wrapper should NEVER add a sendFollowUp method or something similar. copilot-sdk-wrapper layer or above should NEVER try to add keep-alive/session-object cache.
  - Prefer use file path in the prompt instead of expanding the prompt with file's content.

## Required reading

For CoC, architecture, convention, or build/test/release work, load [coc-knowledge](.github/skills/coc-knowledge/SKILL.md) and the relevant references first. Package `AGENTS.md` files hold package rules; desktop and browser-control rules live in [coc-desktop](packages/coc-desktop/AGENTS.md).

## Core rules

- **Implementation:** smallest change that fully achieves the goal. Reuse existing patterns and code; skip unrelated edits and extra abstractions. Use the `impl` skill for any code change.
- **Git:** never switch branches or detach HEAD in a checkout you were given. Exception: in a CoC sandbox whose PR merged, start new work on a fresh branch from `origin/<base>` (`git switch -c`), as CoC's instructions say. Preserve unrelated edits; destructive actions need explicit approval. Never `git add/commit` files under `.vscode/tasks`.
- **Compatibility:** assume no backward compatibility unless asked. New in-development feature flags default off.
- **Writes and links:** mutate work items through `WorkItemService`, never JSON files. Saved-plan links use exact absolute paths, forward slashes, and angle-bracket destinations; preserve access checks.
- **Package boundaries:** import other packages only through their package.json `exports`; never `/dist/`, `/src/` or relative paths into another package. `npm run lint:boundaries` fails on new violations; see [monorepo](.github/skills/coc-knowledge/references/monorepo.md#node-package-dependencies).
- **Shared infrastructure:** use `createPatchDiffProvider`, Forge SSE, and `createProcessEventBus()`. Preserve transport and rendering contracts. Diff authentication stays in TypeScript; refresh/disposal revoke pending Rust results. Cancellation affects one request, never shared stores; clean up resources and preserve errors.
- **Runtime:** never cache sessions or add `sendFollowUp`. Drain native compaction before releasing a per-request Copilot session. Only client processes may stay warm, scoped by provider/workdir, with bounded idle lifetime and cleanup on failure/disposal. Codex compaction has no wall-clock deadline; unrelated deadlines stay bounded.
- **Models:** task model > per-repo mode model > default model > CLI default.
- **Dependencies:** pin Copilot SDK/CLI and disable child CLI auto-update. Production audits stay strict; reviewed development-only exceptions expire when fixes exist.
- **Credentials:** preserve selected-account identity, credential precedence, and OAuth storage policy. Never silently fall back to ambient credentials or another account. Host Teams tokens stay ephemeral. Generic MCP OAuth requires opt-in; native Teams sign-in remains available. Explicit SDK authentication options win; see [SDK authentication](.github/skills/coc-knowledge/references/sdk-wrapper.md). CoC child Entra defaults permit unbound scopes; explicit overrides win. Test real credential storage without touching unrelated keys.
- **Privacy:** never put personal data (names, emails, usernames, keys, tokens, internal URLs, absolute local paths such as `/Users/<name>/...`) in commits, comments, or code. Use placeholders or relative paths.
- **Tests:** when fixing a broken test, check history for the commit that broke it; if that change was an intentional behavior change, decide whether the test or the source is wrong.
- **Planning:** UI/UX plans include the visual design.

## Workflow

- Node.js >= 24, npm workspaces. `npm run build` builds all packages; `npm run test` runs all tests.
- Focus on CoC packages (`packages/coc` including its agent providers in `src/agents`, `coc-api`, `coc-shared`, `forge`) unless told otherwise.
- Exploration subagents: `claude-haiku-4.5` for simple tasks, `claude-sonnet-4.6` for complex ones.
- CI has two tiers (`.github/workflows/ci.yml`, decided by `scripts/ci/changes.sh`). A draft pull request runs only the fast Linux checks on each push. Marking it ready runs the full matrix (Windows, macOS where relevant, e2e, smokes, desktop, docker), and later pushes repeat it. Open pull requests as drafts while iterating, and mark them ready when the change is done. On a pull request, a macOS job GitHub never found a runner for (cancelled with no runner) drops out instead of failing: its Linux and Windows consumers still run and the gate passes (`scripts/ci/stranded.mjs`); nightly main still requires macOS.
