use super::{array, text, truthy, units};
use crate::transcripts::js_trim;
use serde_json::{json, Value};

type Line = Vec<u16>;
fn line(text: &str) -> Line {
    text.encode_utf16().collect()
}
pub(super) fn trim(mut text: Line, trailing_only: bool) -> Line {
    let whitespace = |unit: &u16| {
        char::from_u32(*unit as u32).is_some_and(|ch| js_trim(&ch.to_string()).is_empty())
    };
    while text.last().is_some_and(whitespace) {
        text.pop();
    }
    if !trailing_only {
        let start = text.iter().position(|unit| !whitespace(unit)).unwrap_or(text.len());
        text.drain(..start);
    }
    text
}
fn push_rules() -> Vec<Line> {
    [
        "After you push: check once that the push arrived (the PR head is your new commit), then end the turn.",
        "Do NOT sleep, poll or wait for CI (no `sleep`, no repeated `gh pr checks`, no `gh run watch`). CoC wakes this thread again if a check fails.",
    ].iter().map(|text| line(text)).collect()
}
fn branch_rules(branch: &Value) -> Vec<Line> {
    let branch = trim(units(branch), false);
    let mut target = line("the PR's existing branch");
    if !branch.is_empty() {
        target.extend(line(" `"));
        target.extend(branch);
        target.push(96);
    }
    let mut first = line("- Work ONLY on ");
    first.extend(target);
    first.extend(line(
        " in an isolated PR worktree; verify the PR identity and head before editing and pushing.",
    ));
    let mut lines = vec![line("How to deliver the fix (follow exactly):"), first];
    lines.extend([
        "- Validate, commit only the fix and push normally to that same branch. Preserve concurrent work and check for other PR writers.",
        "- Do NOT create a new pull request.",
        "- Do NOT switch branches while fixing this PR: no `git checkout`, no `git switch`. (This rule ends with this fix: once the PR merges, new work goes on a fresh branch from the latest base.)",
        "- Do NOT run `git reset --hard`.",
        "- Do NOT commit to `main`.",
        "- Do NOT resolve merge conflicts unless this monitor explicitly authorizes conflicts; report them as a blocker.",
    ].iter().map(|text| line(text)));
    lines.extend(push_rules().into_iter().map(|rule| [line("- "), rule].concat()));
    lines
}
fn failure_rules() -> Vec<Line> {
    [
        "Before you change anything:",
        "- Check that the failing run is for the PR's newest commit (compare the run's head SHA with the PR head, e.g. `gh pr view --json headRefOid`). If it is for an older commit, say so and end the turn.",
        "- Never run `gh run rerun` on a run that is not for the PR's newest commit. CI allows one run per branch, so that rerun cancels the run of the newest commit.",
        "- If the failure is not caused by this PR (it also fails on `main`, or a package server is broken), say so and end the turn. Do not fix it here.",
    ].iter().map(|text| line(text)).collect()
}
fn excerpt(value: &Value) -> Vec<Line> {
    let value = trim(units(value), true);
    if trim(value.clone(), false).is_empty() {
        return Vec::new();
    }
    let mut run = 0;
    let mut longest = 0;
    for unit in &value {
        if *unit == 96 {
            run += 1;
            longest = longest.max(run);
        } else {
            run = 0;
        }
    }
    let fence = vec![96; (longest + 1).max(3)];
    vec![
        line(
            "Recent failure log excerpt (truncated \u{2014} fetch the full logs if you need more):",
        ),
        [fence.clone(), line("text")].concat(),
        value,
        fence,
    ]
}
fn check_line(check: &Value) -> Line {
    let mut name = trim(units(&check["name"]), false);
    if name.is_empty() {
        name = line("unnamed check");
    }
    let mut result = [line("- "), name].concat();
    if truthy(&check["detailsUrl"]) {
        result.extend(line(" \u{2014} "));
        result.extend(units(&check["detailsUrl"]));
    }
    result
}
fn join(lines: Vec<Line>) -> Line {
    let mut result = Vec::new();
    for (index, line) in lines.into_iter().enumerate() {
        if index != 0 {
            result.push(10);
        }
        result.extend(line);
    }
    result
}
fn ci(args: &Value) -> Line {
    let mut first = line("The CI for PR #");
    first.extend(units(&args[0]));
    first.extend(line(
        " is failing. Please investigate and fix ALL of the failing CI checks below.",
    ));
    let checks = array(&args[1]);
    let mut lines = vec![first, Vec::new(), line(&format!("Failing checks ({}):", checks.len()))];
    if checks.is_empty() {
        lines.push(line("- (no check details available)"));
    } else {
        lines.extend(checks.iter().map(check_line));
    }
    for (key,heading) in [
        ("cancelledChecks","Cancelled checks (often stopped because another job failed; make sure they pass after your fix):"),
        ("pendingChecks","Still running when this was sent (their result is not known yet; check them once before you push):"),
    ] {
        if !array(&args[4][key]).is_empty() {
            lines.push(Vec::new()); lines.push(line(heading));
            lines.extend(array(&args[4][key]).iter().map(check_line));
        }
    }
    let excerpt = excerpt(&args[3]);
    if !excerpt.is_empty() {
        lines.push(Vec::new());
        lines.extend(excerpt);
    }
    lines.push(Vec::new());
    lines.extend(failure_rules());
    lines.push(Vec::new());
    lines.extend([
        "Fix every listed failure in ONE push: each CI round takes a long time, so never push a fix for one failure while another listed failure is still unaddressed.",
        "- Read the logs of EACH failing job (the excerpt above may be cut; fetch the full logs where needed) and find the root cause of each one before editing.",
        "- Re-run only the failing tests/steps locally to confirm your fixes; do not run the whole suite.",
        "- Do not push until every listed failure is either fixed or shown to be unrelated to this PR (say which, and why).",
        "Also read and address any unresolved review comments on the PR.",
    ].iter().map(|text| line(text)));
    lines.push(Vec::new());
    lines.extend(branch_rules(&args[2]));
    join(lines)
}
fn conflict(args: &Value) -> Line {
    let mut lines = vec![
        [line("PR #"),units(&args["prNumber"]),line(" has a confirmed merge conflict. This existing-PR repair is explicitly authorized.")].concat(),
        [line("Provider-qualified PR: "),units(&args["prKey"])].concat(),
        [line("Expected source branch: "),super::browser::quote(&args["headRef"]),line("; head: "),units(&args["headSha"]),line(".")].concat(),
        [line("Observed target branch: "),super::browser::quote(args.get("baseRef").filter(|value| !value.is_null() && !super::undefined(value)).unwrap_or(&json!(""))),
            line("; tip when the conflict was detected: "),units(&args["baseSha"]),line(".")].concat(),
    ];
    lines.extend([
        "Re-read the PR in this owning workspace/server before editing and before pushing. Stop if the PR identity, PR head, target branch name or permissions changed; a newer target-branch commit alone is not a reason to stop.",
        "If the conflict is already gone, report that and end without pushing.",
        "Use an isolated PR worktree on the existing PR branch; never switch the active workspace branch or modify its unrelated work.",
        "Check for other PR writers first. If the branch is already being repaired, wait; do not race it.",
        "Merge the latest commit from the named target branch into the PR branch. Inspect both sides and their commit history; preserve both sides' intended behavior.",
        "If the target branch advances again before the push, still attempt the normal push; stop only if the provider reports that the PR now conflicts.",
        "No blind ours/theirs resolution, destructive resets, force pushes, weakened coverage, or unrelated commits.",
        "If intent is genuinely ambiguous, do not guess or push: report the exact ambiguity and request human resolution.",
        "Validate the resolved behavior with the existing targeted tests/build, add regression coverage, then commit only the resolution and push normally to this same PR branch.",
        "Do NOT create another PR or invoke create_pull_request or the submission workflow to resolve conflicts.",
        "Do not bypass provider policies, approvals or permission blockers. Report them.",
    ].iter().map(|text| line(text)));
    lines.extend(push_rules());
    lines.push(line("Report the new head SHA; this monitor checks fresh CI on that head, not stale green checks."));
    join(lines)
}
pub(super) fn call(operation: &str, args: &Value) -> Result<Value, String> {
    Ok(match operation {
        "buildPushThenStopRules" => json!(push_rules()),
        "buildBranchDeliveryContract" => json!(branch_rules(&args[0])),
        "buildFailureScopeRules" => json!(failure_rules()),
        "buildLogExcerptBlock" => json!(excerpt(&args[0])),
        "buildCiFixPrompt" => json!(ci(args)),
        "buildConflictRepairPrompt" => json!(conflict(&args[0])),
        _ => return Err(format!("Unknown repair prompt helper: {}", text(&json!(operation)))),
    })
}
