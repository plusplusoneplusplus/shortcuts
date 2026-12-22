//! Every Ralph prompt (was `portable/iteration-prompt.ts`,
//! `final-check-prompt.ts`, `final-check-repair-prompt.ts`, `submit-prompt.ts`
//! and `synthesis-prompt.ts`).

use serde::Deserialize;

use super::progress::{format_human_answers_block, HumanInput};
use super::text::{js_trim, js_trim_end, utf16_len};
use crate::devtunnel::js::number_string;
use crate::shared_chat::RALPH_INSTRUCTIONS_BLOCK_TAG;

const SKILL_POINTER: &str = "Load and follow the `ultra-ralph` skill, `execution` section. The skill file is at ~/.coc/skills/ultra-ralph/SKILL.md.";
const CONTEXT_PATH_INSTRUCTION: &str =
    "read this first; rewrite it at the end with the current best map";
const NEEDS_INPUT_INSTRUCTION: &str = r#"Human input is a last resort. Emit RALPH_NEEDS_INPUT only for a critical blocker that is:
- a conflict with a [decision] item;
- a destructive or irreversible action;
- missing credentials or external access; or
- a product choice that cannot be inferred and would be costly to redo.

For every other uncertainty, choose a reasonable value, tag it [assumption], and record it in progress.md. Keep interruptions to a minimum.

When input is essential, append the normal iteration journal section with RALPH_NEEDS_INPUT as <SIGNAL>, then end the response with exactly one RALPH_NEEDS_INPUT question batch. The signal must be followed by one JSON block with this shape (at most 5 questions):
```json
{
  "context": "What you found and why work cannot continue safely",
  "questions": [
    {
      "question": "The concrete question",
      "type": "select",
      "options": [{ "value": "value", "label": "Label", "description": "Optional description" }],
      "defaultValue": "optional value or array of values",
      "recommendation": "required recommended answer or array of answers"
    }
  ]
}
```
Question type must be one of select, multi-select, yes-no, confirm, or text. Include options for select and multi-select; omit options when they do not apply. defaultValue is optional.
Do not emit RALPH_NEEDS_INPUT without a valid block or emit more than one question batch."#;

/// Inputs of [`build_ralph_iteration_prompt`]; all optional.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IterationPromptInput {
    pub original_goal: Option<String>,
    pub progress_path: Option<String>,
    pub context_path: Option<String>,
    pub current_iteration: Option<f64>,
    pub max_iterations: Option<f64>,
    pub human_input: Option<HumanInput>,
}

fn non_empty(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

/// The user prompt of one Ralph iteration: skill pointer, session state,
/// the question-batch rules, then the human answers and the goal.
pub fn build_ralph_iteration_prompt(input: &IterationPromptInput) -> String {
    let mut parts: Vec<String> = vec![SKILL_POINTER.to_owned()];
    let current = number_string(input.current_iteration.unwrap_or(1.0));
    let max = number_string(input.max_iterations.unwrap_or(20.0));
    let iteration_line = format!("Iteration {current} of {max}.");

    if let Some(progress_path) = non_empty(&input.progress_path) {
        let mut lines = vec![format!("Progress journal: {progress_path}")];
        if let Some(context_path) = non_empty(&input.context_path) {
            lines.push(format!("Context map: {context_path} ({CONTEXT_PATH_INSTRUCTION})."));
        }
        lines.push(iteration_line);
        parts.push(lines.join("\n"));
    } else if let Some(context_path) = non_empty(&input.context_path) {
        parts.push(format!(
            "Context map: {context_path} ({CONTEXT_PATH_INSTRUCTION}).\n{iteration_line}"
        ));
    } else if input.current_iteration.is_some() || input.max_iterations.is_some() {
        parts.push(iteration_line);
    }

    parts.push(NEEDS_INPUT_INSTRUCTION.to_owned());
    let tag = RALPH_INSTRUCTIONS_BLOCK_TAG;
    let mut blocks = vec![format!("<{tag}>\n{}\n</{tag}>", parts.join("\n\n"))];
    if let Some(human_input) = &input.human_input {
        blocks.push(format_human_answers_block(human_input));
    }
    let goal = js_trim(input.original_goal.as_deref().unwrap_or(""));
    if !goal.is_empty() {
        blocks.push(format!("<goal>\n{goal}\n</goal>"));
    }
    blocks.join("\n\n")
}

const FINAL_CHECK_INSTRUCTIONS: &str = "Load and follow the `ultra-ralph` skill, `final-check` section. The skill file is at ~/.coc/skills/ultra-ralph/SKILL.md.";

/// The verbatim `RALPH_FINAL_CHECK_RESULT` schema block, shared by the
/// final-check and format-repair prompts.
pub const FINAL_CHECK_RESULT_SCHEMA: &str = r#"RALPH_FINAL_CHECK_RESULT
```json
{
  "marker": "RALPH_FINAL_CHECK_RESULT",
  "hasGaps": <true|false>,
  "summary": "<one-paragraph assessment>",
  "gaps": [
    {
      "id": "GAP-01",
      "title": "<short title>",
      "evidence": "<what the gap is and why>",
      "recommendedAction": "<what to do to close it>",
      "validation": "<optional command to verify the fix>"
    }
  ],
  "gapFixGoal": "<required when hasGaps is true - focused goal text for a gap-fix loop>"
}
```

Rules:
- When hasGaps is false, gaps must be an empty array and gapFixGoal must be absent or empty.
- When hasGaps is true, gaps must be non-empty and gapFixGoal must be a non-empty string.
- Do not include both hasGaps:false and a non-empty gaps array."#;

const EVALUATION_INSTRUCTIONS_HEAD: &str = r#"## Evaluation Steps

1. Read the original goal and any referenced spec files (look for goal.md and ac-NN-*.spec.md in the working directory).
2. Read the progress journal at the path provided below.
3. Inspect recent git commits and diffs (run: git --no-pager log --oneline -20 and git --no-pager diff HEAD~<n>..HEAD for the relevant range).
4. Run any validation commands referenced in the spec's "Definition of Done" sections or the progress journal (build, test, lint). These are read-only verification runs.
5. Check for missing test evidence, failing validation, unmet acceptance criteria, "Remaining:" entries in progress journal that were not resolved, or contradictions between progress.md and the actual diff.

## Gap Classification

Treat the following as gaps:
- An acceptance criterion has no recorded evidence it was tested/validated.
- A "Remaining:" entry in the journal was not addressed, unless it is explicitly manual-verification-only or final-check-only.
- Validation commands referenced in the spec fail or are missing.
- The diff contradicts a claim in progress.md (e.g., a file listed as created does not exist).
- A Definition of Done step is not satisfied with documented evidence.

Do not report gaps for manual demos, product review, unavailable credentials, human approval, or other user-only verification when the journal explicitly says no autonomous implementation or automatable validation work remains. Mention those manual follow-ups in the summary instead.

## Output Format

After your evaluation, output EXACTLY ONE JSON block using this structure (no trailing text after the block):

"#;

const EVALUATION_INSTRUCTIONS_TAIL: &str = "\n\nRegardless of which tools, subagents, or skills you used during evaluation, your final message must end with the RALPH_FINAL_CHECK_RESULT block. Findings expressed in any other format - review reports, issue lists, structured tool output - are not counted. Translate each such finding into one gaps[] entry.";

/// Inputs of [`build_final_check_prompt`].
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalCheckPromptInput {
    pub original_goal: String,
    pub progress_path: String,
    pub session_id: String,
    pub workspace_id: String,
    pub loop_index: f64,
    pub source_iteration: f64,
}

fn goal_section(original_goal: &str) -> String {
    let goal = js_trim(original_goal);
    if goal.starts_with('/') {
        format!("Read the original goal from: {goal}")
    } else {
        format!("Original goal:\n{goal}")
    }
}

/// The user prompt of one read-only final-check task.
pub fn build_final_check_prompt(input: &FinalCheckPromptInput) -> String {
    [
        FINAL_CHECK_INSTRUCTIONS.to_owned(),
        String::new(),
        "---".into(),
        String::new(),
        "## Session Context".into(),
        format!("Session ID: {}", input.session_id),
        format!("Workspace ID: {}", input.workspace_id),
        format!(
            "Loop just completed: {} (last iteration: {})",
            number_string(input.loop_index),
            number_string(input.source_iteration)
        ),
        String::new(),
        "## Goal Reference".into(),
        goal_section(&input.original_goal),
        String::new(),
        "## Progress Journal".into(),
        format!("Read the Ralph progress journal from: {}", input.progress_path),
        String::new(),
        format!("{EVALUATION_INSTRUCTIONS_HEAD}{FINAL_CHECK_RESULT_SCHEMA}{EVALUATION_INSTRUCTIONS_TAIL}"),
    ]
    .join("\n")
}

/// The follow-up asking a checker to re-emit only its result block.
pub fn build_final_check_repair_prompt(parse_error: Option<&str>) -> String {
    let mut lines =
        vec!["Your previous response did not contain a parseable RALPH_FINAL_CHECK_RESULT block."
            .to_owned()];
    if let Some(error) = parse_error.filter(|e| !e.is_empty()) {
        lines.push(format!("Parse error: {error}"));
    }
    lines.extend([
        String::new(),
        "Do not re-run any validation, re-read any files, or call any tools. Using only the findings you already reported above, reply with nothing but the RALPH_FINAL_CHECK_RESULT block.".into(),
        String::new(),
        "Every issue you reported becomes one entry in gaps[]. If you reported issues, hasGaps is true and gapFixGoal must be a non-empty string. If you reported no issues, hasGaps is false and gaps must be an empty array.".into(),
        String::new(),
        FINAL_CHECK_RESULT_SCHEMA.into(),
    ]);
    lines.join("\n")
}

const SUBMIT_RESULT_CONTRACT: &str = r#"## Result Contract

End your response with EXACTLY ONE RALPH_SUBMIT_RESULT JSON block using this structure (no trailing text after the block):

RALPH_SUBMIT_RESULT
```json
{
  "status": "submitted" | "failed",
  "prUrl": "<pull request URL - required when status is submitted>",
  "prNumber": <pull request number when known>,
  "commitShas": ["<sha>", "..."],
  "error": "<failure or abort reason - required when status is failed>"
}
```

Rules:
- "status" must be "submitted" when the pull request was created, "failed" otherwise.
- When submitted, include "prUrl" (and "prNumber" when known) and list the submitted commit SHAs oldest first in "commitShas".
- When failed, include a clear "error" explaining what went wrong (the create_pull_request tool error, cherry-pick conflict with the conflicting SHA, no commits found)."#;

/// Inputs of [`build_ralph_submit_prompt`].
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitPromptInput {
    pub original_goal: String,
    pub progress_path: String,
    pub session_id: String,
    pub submit_index: f64,
    pub baseline_sha: Option<String>,
    pub end_sha: Option<String>,
    pub exclude_shas: Option<Vec<String>>,
    pub session_started_at: String,
    pub session_completed_at: Option<String>,
}

/// The user prompt of one Ralph PR-submit task.
pub fn build_ralph_submit_prompt(input: &SubmitPromptInput) -> String {
    let excluded: Vec<&str> = input
        .exclude_shas
        .iter()
        .flatten()
        .map(String::as_str)
        .filter(|sha| !js_trim(sha).is_empty())
        .collect();
    let omit = || {
        format!(
            "Earlier submits of this session already submitted these commits — OMIT them from this PR: {}.",
            excluded.join(", ")
        )
    };
    let baseline = non_empty(&input.baseline_sha);
    let end = non_empty(&input.end_sha);
    let commit_strategy = match (baseline, end) {
        (Some(baseline), Some(end)) => {
            let mut parts = vec![
                format!("This session recorded baseline SHA {baseline} at creation and end SHA {end} after its last completed iteration."),
                format!("The session's commits are exactly the closed range {baseline}..{end} on the current branch"),
                format!("(run: git --no-pager log --format=%H {baseline}..{end})."),
                "Do NOT use HEAD as the upper bound — commits made after the session ended must not be included.".to_owned(),
            ];
            if !excluded.is_empty() {
                parts.push(omit());
            }
            parts.join(" ")
        }
        (Some(baseline), None) => {
            let mut parts = vec![
                format!("This session recorded baseline SHA {baseline} at creation but no end SHA."),
                format!("Candidate commits are the range {baseline}..HEAD on the current branch"),
                format!("(run: git --no-pager log --format=%H {baseline}..HEAD)."),
                "CAUTION: the upper bound is unverified — HEAD may include commits made after this session ended.".to_owned(),
                "Cross-check every candidate against the commit SHAs mentioned in the progress journal before submitting,".to_owned(),
                "submit only the verified list, and note any mismatches in your response.".to_owned(),
            ];
            if !excluded.is_empty() {
                parts.push(omit());
            }
            parts.join(" ")
        }
        _ => [
            "This legacy session has no recorded baseline SHA. Determine candidate commits from"
                .to_owned(),
            format!(
                "`git log` on the current branch between {} and {},",
                input.session_started_at,
                input.session_completed_at.as_deref().unwrap_or("now")
            ),
            "cross-check the candidates against commit SHAs mentioned in the progress journal,"
                .to_owned(),
            "submit only the verified list, and note any mismatches in your response.".to_owned(),
        ]
        .join(" "),
    };

    [
        format!(
            "Submit the commits produced by Ralph session {} as a pull request. This is PR submit {} for the session.",
            input.session_id,
            number_string(input.submit_index)
        ),
        String::new(),
        "## Goal Reference".into(),
        goal_section(&input.original_goal),
        String::new(),
        "## Progress Journal".into(),
        format!("Read the Ralph progress journal from: {}", input.progress_path),
        String::new(),
        "## Determine the Session Commits".into(),
        commit_strategy,
        String::new(),
        "Scope: include the commits from ALL loops of this session — including gap-fix loops — not just the latest loop.".into(),
        String::new(),
        "## Submit the Pull Request".into(),
        "Prefer the `create_pull_request` tool: call it once with `commits` set to the explicit list of commit SHAs you determined above, oldest first.".into(),
        "Derive the PR title and body from the Ralph goal plus a short summary of what was accomplished per the progress journal.".into(),
        "Pass `autoMerge: true` and `draft: false`. The tool cherry-picks the commits in a temporary linked worktree, pushes, opens the PR (GitHub or Azure DevOps), and links it to this chat — the active worktree is never touched, and a dirty worktree is fine.".into(),
        "If the tool is unavailable or fails, verify no PR already exists before using an authorized CLI or provider API in the same writable repository. Use an isolated temporary worktree from the requested base, cherry-pick only the selected SHAs oldest first, abort on conflict, and preserve the original checkout. Do not bypass permissions or silently switch accounts. Report the actual PR URL and any binding or auto-merge limitations.".into(),
        "If the tool reports a cherry-pick or rebase conflict, it has already aborted and cleaned up. Do NOT attempt to resolve conflicts — report a failed result with the conflicting SHA from the tool error.".into(),
        "If the tool result includes an auto-merge warning, still report the PR as submitted and mention the warning.".into(),
        String::new(),
        SUBMIT_RESULT_CONTRACT.into(),
    ]
    .join("\n")
}

/// The fixed head of the ask-to-Ralph synthesis prompt.
pub const RALPH_SYNTHESIS_PROMPT_BASE: &str = "Load and follow the `ultra-ralph` skill, `synthesis` section. The skill file is at ~/.coc/skills/ultra-ralph/SKILL.md.\n\nMachine contract (parser-required): Emit exactly one Markdown block starting with `## Goal`. Do not include anything outside that block.";

const SEED_HEADER: &str = "\n\nThe conversation already contains a goal spec. Treat the existing ## Goal below as authoritative — preserve all [decision] tags and constraints verbatim; you may only expand missing ACs or Definition of Done slots.\n\n";
const HINT_HEADER: &str = "\n\nThe user added this guidance to focus the synthesis (treat it as authoritative when it conflicts with earlier discussion):\n";

/// Hard cap for the user-supplied hint, in UTF-16 units.
pub const RALPH_SYNTHESIS_HINT_MAX_LENGTH: usize = 2000;

/// The synthesis prompt for promoting an ask-mode chat to Ralph.
pub fn build_ralph_synthesis_prompt(
    extra_guidance: Option<&str>,
    seed_goal: Option<&str>,
) -> String {
    let mut result = RALPH_SYNTHESIS_PROMPT_BASE.to_owned();
    let seed = js_trim(seed_goal.unwrap_or(""));
    if !seed.is_empty() {
        result = format!("{result}{SEED_HEADER}{seed}");
    }
    let hint = js_trim(extra_guidance.unwrap_or(""));
    if hint.is_empty() {
        return result;
    }
    let truncated = if utf16_len(hint) > RALPH_SYNTHESIS_HINT_MAX_LENGTH {
        format!("{}…", js_trim_end(&js_slice_head(hint, RALPH_SYNTHESIS_HINT_MAX_LENGTH)))
    } else {
        hint.to_owned()
    };
    format!("{result}{HINT_HEADER}{truncated}")
}

/// `text.slice(0, n)` in UTF-16 units; a cut surrogate pair loses its half
/// (a Rust string cannot hold the lone surrogate JavaScript kept).
fn js_slice_head(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut end = n.min(units.len());
    if end > 0 && end < units.len() && (0xD800..0xDC00).contains(&units[end - 1]) {
        end -= 1;
    }
    String::from_utf16_lossy(&units[..end])
}
