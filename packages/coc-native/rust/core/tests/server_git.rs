//! Replays `fixtures/server_git/golden.json`, recorded from coc's pre-port
//! `server/git` TypeScript (see `generate-golden.cjs`).

use std::fs;
use std::path::PathBuf;

use coc_native_core::preferences::Val;
use coc_native_core::server_git::{
    auto_pull_state, create_pr, out::Out, patch_metadata, pr_query, rebase_prompt,
};

fn golden() -> Val {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/server_git/golden.json");
    Val::parse(&fs::read_to_string(path).expect("golden.json")).expect("golden parses")
}

fn cases<'a>(golden: &'a Val, key: &str) -> &'a [Val] {
    match golden.get(key) {
        Some(Val::Arr(items)) => items,
        _ => panic!("missing {key}"),
    }
}

fn s<'a>(case: &'a Val, key: &str) -> &'a str {
    case.get(key).and_then(Val::as_str).unwrap_or_else(|| panic!("{key} in {case:?}"))
}

fn v<'a>(case: &'a Val, key: &str) -> &'a Val {
    case.get(key).unwrap_or(&Val::Undef)
}

/// Golden values recorded as `{ undefined: true }` stand for `undefined`.
fn maybe(value: &Val) -> Option<&Val> {
    match value {
        Val::Obj(_) if value.get("undefined") == Some(&Val::Bool(true)) => None,
        Val::Undef => None,
        other => Some(other),
    }
}

fn err_text(code: &str, message: &str) -> String {
    Out::obj(vec![(
        "error",
        Out::obj(vec![("code", Out::str(code)), ("message", Out::str(message))]),
    )])
    .stringify()
}

fn opt_text(value: Option<Out>) -> String {
    value.map_or_else(|| "undefined".to_owned(), |o| o.stringify())
}

#[test]
fn parse_pr_query_request() {
    let g = golden();
    for case in cases(&g, "parsePrQueryRequest") {
        let actual = match pr_query::parse_pr_query_request(v(case, "args")) {
            Ok(request) => request.stringify(),
            Err(e) => err_text(e.code, &e.message),
        };
        assert_eq!(actual, s(case, "expected"), "args {:?}", case.get("args"));
    }
}

#[test]
fn encode_pr_query_cursor() {
    let g = golden();
    for case in cases(&g, "encodePrQueryCursor") {
        let actual = pr_query::encode_pr_query_cursor(
            v(case, "identity"),
            v(case, "filters"),
            v(case, "position"),
        );
        assert_eq!(actual, s(case, "expected"));
    }
}

#[test]
fn pr_query_errors() {
    let g = golden();
    for case in cases(&g, "prQueryErrors") {
        let probe = v(case, "probe");
        let label = s(case, "label");
        let status = pr_query::status_of(probe);
        let status_text = status.map_or_else(
            || "undefined".to_owned(),
            |n| {
                if n.is_nan() {
                    "NaN".to_owned()
                } else if n.is_infinite() {
                    "Infinity".to_owned()
                } else {
                    Out::Num(n).stringify()
                }
            },
        );
        assert_eq!(status_text, s(case, "status"), "{label}");
        assert_eq!(
            Val::Bool(pr_query::is_rate_limited(probe, status)),
            *v(case, "rateLimited"),
            "{label}"
        );
        for provider in ["github", "ado"] {
            for (context, repository) in [("repository", true), ("request", false)] {
                let e = pr_query::to_pr_query_error(probe, provider, repository);
                assert_eq!(
                    e.to_out().stringify(),
                    s(v(case, provider), context),
                    "{label} {provider} {context}"
                );
            }
        }
        assert_eq!(
            pr_query::to_github_search_error(probe).to_out().stringify(),
            s(case, "githubSearch"),
            "{label}"
        );
    }
}

#[test]
fn summarize_checks() {
    let g = golden();
    for case in cases(&g, "summarizeChecks") {
        let Val::Arr(statuses) = v(case, "statuses") else { panic!() };
        let actual = pr_query::summarize_checks(statuses.iter().filter_map(Val::as_str));
        assert_eq!(actual.stringify(), s(case, "expected"));
    }
}

fn result_text(result: Result<Out, String>) -> String {
    match result {
        Ok(out) => out.stringify(),
        Err(message) => err_text("TypeError", &message),
    }
}

#[test]
fn github_and_ado_mapping() {
    let g = golden();
    for case in cases(&g, "githubSearchNodes") {
        assert_eq!(
            result_text(pr_query::map_github_search_nodes(v(case, "nodes"))),
            s(case, "expected")
        );
    }
    for case in cases(&g, "latestGitHubVotes") {
        assert_eq!(
            result_text(pr_query::latest_github_votes(v(case, "reviewers"))),
            s(case, "expected")
        );
    }
    for case in cases(&g, "adoCandidates") {
        let actual = result_text(pr_query::ado_candidate(
            v(case, "pr"),
            "https://dev.azure.com/o/p%20x/_git/r",
        ));
        assert_eq!(actual, s(case, "expected"));
    }
    for case in cases(&g, "adoMergeability") {
        let status = maybe(v(case, "status")).cloned().unwrap_or(Val::Undef);
        assert_eq!(pr_query::ado_mergeability(&status).stringify(), s(case, "expected"));
    }
    for case in cases(&g, "adoVotes") {
        let vote = maybe(v(case, "vote")).cloned().unwrap_or(Val::Undef);
        assert_eq!(Out::str(pr_query::ado_vote(&vote)).stringify(), s(case, "expected"));
    }
}

#[test]
fn create_pull_request_rules() {
    let g = golden();
    for case in cases(&g, "detectPullRequestProvider") {
        let actual = match create_pr::detect_pull_request_provider(s(case, "url")) {
            Ok(p) => Out::str(p).stringify(),
            Err(message) => err_text("unknown-remote", &message),
        };
        assert_eq!(actual, s(case, "expected"), "{}", s(case, "url"));
    }
    for case in cases(&g, "createErrors") {
        let probe = v(case, "probe");
        let label = s(case, "label");
        assert_eq!(
            Val::Bool(create_pr::is_auth_refusal(probe)),
            *v(case, "isAuthRefusal"),
            "{label}"
        );
        assert_eq!(create_pr::error_text(probe), s(case, "errorText"), "{label}");
        assert_eq!(
            Val::Bool(create_pr::is_transient_auto_merge_failure(probe)),
            *v(case, "transient"),
            "{label}"
        );
        assert_eq!(
            create_pr::auto_merge_failure(probe, 1).stringify(),
            s(case, "autoMergeFailure1"),
            "{label}"
        );
        assert_eq!(
            create_pr::auto_merge_failure(probe, 3).stringify(),
            s(case, "autoMergeFailure3"),
            "{label}"
        );
    }
    for case in cases(&g, "notAuthorizedMessage") {
        assert_eq!(
            create_pr::not_authorized_message(s(case, "provider"), s(case, "detail")),
            s(case, "expected")
        );
    }
    for case in cases(&g, "branchBaseName") {
        assert_eq!(
            create_pr::branch_base_name(s(case, "sha"), s(case, "subject")),
            s(case, "expected")
        );
    }
}

#[test]
fn patch_transfer_metadata() {
    let g = golden();
    for case in cases(&g, "sanitizeMetadataString") {
        let max = match v(case, "max") {
            Val::Num(n) => *n as usize,
            _ => 200,
        };
        let actual =
            patch_metadata::sanitize_metadata_string(maybe(v(case, "value")), max).map(Out::Str);
        assert_eq!(opt_text(actual), s(case, "expected"), "{:?}", case.get("value"));
    }
    for case in cases(&g, "sanitizeHash") {
        let actual = patch_metadata::sanitize_hash(maybe(v(case, "value"))).map(Out::Str);
        assert_eq!(opt_text(actual), s(case, "expected"), "{:?}", case.get("value"));
    }
    for case in cases(&g, "sanitizeNormalizedRemoteUrl") {
        let actual =
            patch_metadata::sanitize_normalized_remote_url(maybe(v(case, "value"))).map(Out::Str);
        assert_eq!(opt_text(actual), s(case, "expected"), "{:?}", case.get("value"));
    }
    for case in cases(&g, "buildPatchTransferMetadata") {
        let ws = v(case, "targetWorkspace");
        let actual = patch_metadata::build_patch_transfer_metadata(
            v(case, "body"),
            v(ws, "id"),
            ws.get("name"),
            v(case, "targetBranch"),
            Some(v(case, "targetHead")).filter(|h| !h.nullish()),
            v(case, "stashed"),
        );
        assert_eq!(actual.stringify(), s(case, "expected"), "{case:?}");
    }
    for case in cases(&g, "toGitOpCommitMetadata") {
        assert_eq!(
            patch_metadata::to_git_op_commit_metadata(v(case, "payload")).stringify(),
            s(case, "expected")
        );
    }
}

#[test]
fn rebase_reorder_prompt() {
    let g = golden();
    for case in cases(&g, "rebasePrompt") {
        let Val::Arr(commits) = v(case, "commits") else { panic!() };
        let commits: Vec<String> =
            commits.iter().filter_map(Val::as_str).map(str::to_owned).collect();
        let windows = v(case, "windows") == &Val::Bool(true);
        assert_eq!(
            rebase_prompt::build_rebase_reorder_prompt(s(case, "repoRoot"), &commits, windows),
            s(case, "expected")
        );
    }
}

#[test]
fn auto_pull_state_files() {
    let g = golden();
    for case in cases(&g, "autoPullRead") {
        let dir = tempfile::tempdir().unwrap();
        let file =
            dir.path().join("repos").join("ws").join(auto_pull_state::AUTO_PULL_STATE_FILE_NAME);
        if let Some(text) = v(case, "fileText").as_str() {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text).unwrap();
        }
        assert_eq!(
            opt_text(auto_pull_state::read_auto_pull_state(&file)),
            s(case, "expected"),
            "{case:?}"
        );
    }
    for case in cases(&g, "autoPullWrite") {
        let dir = tempfile::tempdir().unwrap();
        let file =
            dir.path().join("repos").join("ws").join(auto_pull_state::AUTO_PULL_STATE_FILE_NAME);
        auto_pull_state::write_auto_pull_state(&file, v(case, "state"));
        assert_eq!(fs::read_to_string(&file).unwrap(), s(case, "fileText"));
        let names: Vec<String> = fs::read_dir(file.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, vec![auto_pull_state::AUTO_PULL_STATE_FILE_NAME.to_owned()]);
    }
    for case in cases(&g, "autoPullFirstTickDelay") {
        let last = case.get("state").and_then(|st| st.get("lastRunAt")).and_then(Val::as_str);
        let num = |k: &str| match v(case, k) {
            Val::Num(n) => Some(*n),
            _ => None,
        };
        let actual = auto_pull_state::compute_first_tick_delay_ms(
            last,
            num("intervalMinutes").unwrap(),
            num("now").unwrap(),
            num("staggerIndex"),
        );
        assert_eq!(Val::Num(actual), *v(case, "expected"), "{case:?}");
    }
}
