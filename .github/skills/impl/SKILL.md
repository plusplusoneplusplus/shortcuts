---
name: impl
description: MUST BE LOADED for any code change in this repository. Implements the requested code change and adds comprehensive test coverage, ensuring tests pass across Linux, macOS, and Windows. Use whenever you are about to modify, add, refactor, fix, or delete source code in this repo — including bug fixes, feature work, refactors, and small tweaks. Use when you need to execute implementation work (not just planning) and must include tests. Commit the changes to the repository after the implementation is complete.
---

# Implementation (with Tests)

**MANDATORY:** This skill MUST be loaded and followed for ANY code change in this repository — including bug fixes, new features, refactors, small tweaks, and dependency updates that touch source code. If you are about to edit, add, or remove code in this repo, read and follow this skill first.

Use this skill when the user asks you to **implement** a change in the codebase (not just propose a plan) and expects **comprehensive tests** and cross-platform reliability.

## Instructions

1. **Stash uncommitted changes (if workspace is dirty)**
   - Run `git status --porcelain` to check for uncommitted changes.
   - If the output is non-empty, run `git stash push -m "impl-skill: auto-stash before implementation"` to save the current work.
   - Note that you stashed so you can restore later (see final step).

2. **Understand the request and scope**
   - Restate the requested behavior change in your own words.
   - Identify files/modules likely affected.
   - Confirm any ambiguous requirements before coding.

3. **Establish baseline** (Must use subagent with MAI-Code-1 model or Haiku model)
   - Inspect the available scripts before running validation commands. For npm repositories, check `package.json` scripts first; do not assume `npm run build` exists at the repository root.
   - Run the repo’s existing lint/build/test commands to understand the current baseline. If the root package has no build script, use the documented root aggregate script (for example `build:packages`) or the relevant package/workspace build script for the files being changed.
   - If baseline fails, only address failures that are required for the requested change.

4. **Implement the change (minimal, surgical edits)**
   - Before implementing, briefly sanity-check the API design.
   - Prefer simple, idiomatic, minimal interfaces that are easy to use correctly.
   - Design from the caller’s perspective; avoid leaking implementation details.
   - Match existing repo conventions and avoid unnecessary abstraction/configuration.
   - If the obvious implementation leads to an awkward API, improve the API first.
   - Make the smallest possible code changes to achieve the requested behavior.
   - Prefer existing patterns and utilities already used in the repo.
   - **UI text shows only what the user doesn't already know.** Don't restate state, conditions or context that the screen already makes plain: who started a thread, where it runs, which section or tab it sits in, a status the icon, group heading or badge already shows, or the title in other words. Leave a line or label empty rather than fill it with filler. Use the words for something new, such as a live status, an error, or a next step the user has to take.

5. **Add comprehensive tests**
   - Add or update tests to cover:
     - Happy path
     - Key edge cases
     - Regression coverage for the bug/behavior being changed
   - Ensure tests avoid OS-specific path assumptions (use `path` helpers, normalize separators, etc.).

6. **Verify build and tests pass before committing**
   - **Simplify before validating:** Review the full diff. Reuse existing utilities, consolidate duplicated logic, and remove unnecessary abstractions. Prefer small local refactors when they simplify the overall change. Keep unrelated cleanup out of scope. Minimize added code and diff size while preserving readability, correctness, and meaningful test coverage.
   - Run the repo's actual build command to confirm there are no compilation errors. Use only scripts that exist in `package.json` or are documented by the repository; do not invent root-level commands.
   - Run only the tests likely impacted by your changes (e.g. tests in the same package or files that import the changed modules). Do **not** run the full test suite unless there is no way to scope the run.
   - If the repo uses a monorepo/workspace structure, run the build and tests for the specific sub-packages that contain changed code — not all packages.
   - Judge lint, typecheck, build and tests by their exit code, never by the tail of their output: a pipe such as `npm run lint | tail` returns `tail`'s status, so use `set -o pipefail` or check `${PIPESTATUS[0]}`.
   - **Do not proceed to commit until the build is clean and all impacted tests pass.** A test that also fails on the default branch without your change (step 3's baseline) does not block the commit, push or PR and is not a reason to ask the user: leave it alone and list it, with its error, in the commit or PR description.
   - If tests are flaky or OS-dependent, fix them to be deterministic before committing.

7. **Update `AGENTS.md` files**
   - For each folder you changed, check the nearest relevant `AGENTS.md`.
   - If behavior, architecture, workflows, commands, or constraints changed, update `AGENTS.md` to match the new state.
   - **Documentation rule for steps 7 and 8:** Read the relevant document before editing. Integrate changes into the existing section; do not append an update or addendum. Replace stale guidance, merge overlapping rules, and remove repetition. Add a section only for a distinct topic with no existing home.
   - Preserve accurate guidance and keep unrelated content intact, but rewrite affected sections into one concise description of the current state. Do not add history text like "after this change..." or "it used to...".
   - Review the final document for consistency and unnecessary growth. Each addition must provide necessary, non-duplicated guidance.

8. **Update `coc-knowledge` skill if needed**
   - If the change touches any CoC subsystem covered by a reference file under `.github/skills/coc-knowledge/references/` (server, memory system, LLM tools, SDK wrapper, process store, workflow engine, dashboard SPA, admin config, MCP settings, REST API, etc.), update the relevant reference file(s) to reflect the new behavior.
   - Apply the documentation rule in step 7: reconcile affected sections rather than accumulating new notes.

9. **If a plan file exists, keep it updated**
   - If a plan markdown file is provided with task checkboxes, mark tasks complete as you finish them.

10. **Commit when clean**
   - Only create a commit after the build succeeds and all related tests pass (step 6).
   - **Stay on the current branch — do NOT checkout or create a new branch.** Commit directly to whatever branch is currently checked out, even if it is the default branch.
   - Write a clear commit message describing the change and the test additions.

11. **Archive the task file**
   - If the task/plan file you followed lives under `.vscode/`, `~/.coc/repos/<repoId>/tasks/`, or `~/.coc/repos/<repoId>/notes/` (e.g. a plan under `notes/Plans/`), you must archive it after the commit succeeds:
```bash
     python3 .github/skills/impl/scripts/archive-task-file.py --task <path-to-task-file>
```

## Notes

- Prefer existing repo commands rather than introducing new tooling.
- For monorepos, prefer the smallest existing validation command that covers the changed package, then run documented aggregate commands when broader confidence is needed.
- If the change impacts multiple packages/workspaces, ensure the build and tests for each affected package pass — not just the root-level command.
- Pause commits if the build or any tests are failing because of your change. Resolve the issues first, verify that the build and tests pass, and then proceed with committing the changes. Failures already on the default branch are not yours: note them and carry on.
- Never create or switch to a new branch. Always stay on the current branch and commit there.

## Scripts

- `scripts/archive-task-file.py` - Archives a task/plan file from `.vscode/` (legacy), `~/.coc/repos/<repoId>/tasks/`, or `~/.coc/repos/<repoId>/notes/` (modern) into the corresponding `archive/` subdirectory after a successful commit.
