# AGENTS.md

Guidance for AI agents in this repository. Never create documentation files unless asked.

## Key Design Choice (Maintained manually, AI should NEVER update this section)

- CoC:
  - multi-repo support is required. Never design or implement a feature that would break multi-repo scenario.
  - copilot-sdk wrapper should NEVER add a sendFollowUp method or something similar. copilot-sdk-wrapper layer or above should NEVER try to add keep-alive/session-object cache.
  - Prefer use file path in the prompt instead of expanding the prompt with file's content.

## Required reading

For CoC, architecture, build, test or release work, load [coc-knowledge](.github/skills/coc-knowledge/SKILL.md) and the pages it lists for your area. Package `AGENTS.md` files hold the rules for that package.

## Core rules

- **Implementation:** make the smallest change that fully achieves the goal. Reuse existing patterns; skip unrelated edits and extra abstractions. Use the `impl` skill for any code change.
- **Documentation:** keep it high level and short. Update a page only when a change makes it wrong or adds a rule others must know. The [writing rules](.github/skills/coc-knowledge/SKILL.md#writing-rules) apply to `AGENTS.md` files too.
- **Git:** never switch branches or detach HEAD in a checkout you were given. Exception: in a CoC sandbox whose PR merged, start new work on a fresh branch from `origin/<base>` (`git switch -c`), as CoC's instructions say. Preserve unrelated edits; destructive actions need explicit approval. Never `git add/commit` files under `.vscode/tasks`.
- **Compatibility:** assume no backward compatibility unless asked. New in-development feature flags default off.
- **Package boundaries:** import other packages only through their package.json `exports`; never `/dist/`, `/src/` or relative paths into another package. `npm run lint:boundaries` fails on new violations; see [monorepo](.github/skills/coc-knowledge/references/monorepo.md#node-package-dependencies).
- **Runtime:** never cache sessions or add `sendFollowUp`. Only client processes may stay warm, with a bounded idle lifetime. Cancellation affects one request, never shared stores. Clean up resources and preserve errors; see [agent providers](.github/skills/coc-knowledge/references/sdk-wrapper.md).
- **Models:** task model > per-repo mode model > default model > CLI default.
- **Work items:** change them through `WorkItemService`, never JSON files.
- **Links:** saved-plan links use exact absolute paths, forward slashes, and angle-bracket destinations; preserve access checks.
- **Dependencies:** pin the Copilot SDK and CLI, and disable child CLI auto-update. Production audits stay strict; reviewed development-only exceptions expire when fixes exist.
- **Credentials:** preserve the selected account, credential precedence and OAuth storage policy. Explicit options win. Never silently fall back to ambient credentials or another account. Test real credential storage without touching unrelated keys.
- **Privacy:** never put personal data (names, emails, usernames, keys, tokens, internal URLs, absolute local paths such as `/Users/<name>/...`) in commits, comments, or code. Use placeholders or relative paths.
- **Tests:** when fixing a broken test, check history for the commit that broke it; if that change was an intentional behavior change, decide whether the test or the source is wrong.
- **Planning:** UI/UX plans include the visual design.

## Workflow

- Node.js >= 24, npm workspaces. `npm run build` builds all packages; `npm run test` runs all tests.
- Focus on the CoC packages (`packages/coc`, `coc-dashboard`, `coc-api`, `coc-shared`, `coc-native`, `forge`) unless told otherwise.
- Exploration subagents: `claude-haiku-4.5` for simple tasks, `claude-sonnet-4.6` for complex ones.
- Open pull requests as drafts while iterating; drafts run only the fast Linux checks. Mark them ready when the change is done to run the full matrix. A macOS job that never got a runner does not fail a pull request.
