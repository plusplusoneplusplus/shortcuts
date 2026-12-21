---
name: update-agents-md
description: Update AGENTS.md files across the repository to reflect the latest codebase status and create missing ones for critical folders. Uses sub-agents to explore and write in parallel, preserving main context. Use when AGENTS.md files are outdated or missing.
---

# Update AGENTS.md

Keep `AGENTS.md` files short, correct and few. Each one tells an agent what a folder is for and which rules are easy to break there. It is not a file list or an API reference.

## Steps

1. List the `AGENTS.md` files outside `node_modules` and build output, with their sizes.
2. For each file, check every statement against the code. Use read-only sub-agents in parallel when there are many files.
3. Edit the file:
   - Correct or remove what is wrong or describes removed code.
   - Remove what a reader can see quickly in the code: file tables, function names, constants, test inventories.
   - Move architecture that spans folders to a [coc-knowledge](../coc-knowledge/SKILL.md) page and link to it.
4. Create a new file only for a package, or for a folder with rules that have caused real mistakes. Merge a small nested file into its parent when it adds little.
5. Update the root `AGENTS.md` last. Never change its manually maintained section.
6. Run `.github/skills/coc-knowledge/scripts/audit-paths.sh` and fix what it reports.

## Format

- One or two sentences on the purpose.
- Rules as short bullets, with the reason when it is not obvious.
- Build and test commands that differ from the root.
- At most 6 KB, and normally under 3 KB.

Report which files changed, their size before and after, and anything you could not verify.
