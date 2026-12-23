//! Instructions for the autopilot session that reorders commits. The
//! sequence-editor helper differs on Windows, so the caller says which.

const TEMPLATE: &str = r#"You are performing a git commit reorder operation in the repository at: {ROOT}

## Objective
Reorder the following commits into this exact sequence (oldest first):
{LIST}

## Step-by-step Instructions

### 1. Find the base commit
Run: `git rev-parse {FIRST}~1`
This gives the parent commit to use as the rebase base. Save this value as BASE_COMMIT.

### 2. Prepare the rebase sequence file
Create a temporary directory (e.g. under the OS temp folder) and write a file named `todo` containing:
```
{PICKS}
```

### 3. Create the sequence editor helper script
{EDITOR}

### 4. Run the interactive rebase
Execute from the repo root ({ROOT}):
{RUN}
Replace BASE_COMMIT with the value from Step 1.

### 5. Check for conflicts
After the rebase command completes, run:
`git -C "{ROOT}" status`

Look for output containing "both modified" or "conflict" to detect merge conflicts.

### 6. Handle conflicts
If conflicts are detected:
- Run `git -C "{ROOT}" diff` to inspect the conflict markers.
- **TRIVIAL conflict** (whitespace-only differences, or non-overlapping hunks where both sides add distinct lines):
  Resolve it automatically: remove conflict markers, keeping both sides' content, then run:
  `git -C "{ROOT}" add .`
  `git -C "{ROOT}" rebase --continue`
  (If prompted for a commit message, accept the default.)
- **NON-TRIVIAL conflict** (meaningful code changes in the same lines conflict):
  Abort immediately: `git -C "{ROOT}" rebase --abort`
  Then verify the repo is clean: `git -C "{ROOT}" status`
  Report what conflicted and why the rebase was aborted.

### 7. Clean up
Remove the temporary directory you created in Step 2.

### 8. Report the result
State clearly one of:
- ✅ Reorder completed successfully — all {COUNT} commits reordered.
- ✅ Trivial conflict resolved — reorder completed after auto-resolution.
- ❌ Non-trivial conflict detected — rebase aborted, repository restored to original state. (Describe the conflict.)

## Important constraints
- Work in: {ROOT}
- Always end with the repository in a clean state (no REBASE_HEAD, no staged conflict markers).
- If `git rebase --abort` was run, confirm with `git status` that the working tree is clean.
- Do NOT push any changes — only local commit reordering."#;

const WINDOWS_EDITOR: &str = r#"On Windows, create a batch script `seq-editor.cmd`:
```
@copy /Y "C:\path\to\todo" %1 >nul
```
Replace `C:\path\to\todo` with the actual absolute path to the todo file."#;

const UNIX_EDITOR: &str = r#"On Unix/Mac, create a shell script `seq-editor.sh`:
```
#!/bin/sh
cp "/path/to/todo" "$1"
```
Replace `/path/to/todo` with the actual absolute path to the todo file.
Make it executable: `chmod +x seq-editor.sh`"#;

/// `buildRebaseReorderPrompt(repoRoot, commits)` with `process.platform`
/// given as `windows`.
pub fn build_rebase_reorder_prompt(repo_root: &str, commits: &[String], windows: bool) -> String {
    let list = commits
        .iter()
        .enumerate()
        .map(|(i, h)| format!("  {}. {h}", i + 1))
        .collect::<Vec<_>>()
        .join("\n");
    let picks = commits.iter().map(|h| format!("pick {h}")).collect::<Vec<_>>().join("\n");
    let run = if windows {
        format!("`set GIT_SEQUENCE_EDITOR=C:\\path\\to\\seq-editor.cmd && git -C \"{repo_root}\" rebase -i BASE_COMMIT`")
    } else {
        format!("`GIT_SEQUENCE_EDITOR=/path/to/seq-editor.sh git -C \"{repo_root}\" rebase -i BASE_COMMIT`")
    };
    let values: [(&str, &str); 7] = [
        ("{ROOT}", repo_root),
        ("{LIST}", &list),
        ("{FIRST}", commits.first().map_or("undefined", String::as_str)),
        ("{PICKS}", &picks),
        ("{EDITOR}", if windows { WINDOWS_EDITOR } else { UNIX_EDITOR }),
        ("{RUN}", &run),
        ("{COUNT}", &commits.len().to_string()),
    ];
    let mut out = String::with_capacity(TEMPLATE.len() + 512);
    let mut rest = TEMPLATE;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        match values.iter().find(|(k, _)| rest.starts_with(k)) {
            Some((k, v)) => {
                out.push_str(v);
                rest = &rest[k.len()..];
            }
            None => {
                out.push('{');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}
