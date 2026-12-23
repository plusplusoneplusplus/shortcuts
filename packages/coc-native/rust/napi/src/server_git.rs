//! N-API binding for coc's `server/git` helpers (`core::server_git`).
//!
//! Values cross as JSON text: the wrapper sends `JSON.stringify` of what the
//! caller passed (error objects as the probes `src/server-git.ts` builds) and
//! `JSON.parse`s what comes back. File paths are built by the wrapper.

use std::path::Path;

use coc_native_core::preferences::Val;
use coc_native_core::server_git::out::Out;
use coc_native_core::server_git::{
    auto_pull_state, create_pr, patch_metadata, pr_query, rebase_prompt,
};
use napi::{Error, Result};
use napi_derive::napi;

fn parse(text: &str) -> Result<Val> {
    Val::parse(text).ok_or_else(|| Error::from_reason("server-git: invalid JSON from the wrapper"))
}

fn parse_opt(text: Option<String>) -> Result<Option<Val>> {
    text.map(|t| parse(&t)).transpose()
}

/// `{"value": …}` or `{"error": {"code", "message"}}`.
fn envelope(result: std::result::Result<Out, (&str, String)>) -> String {
    match result {
        Ok(value) => Out::obj(vec![("value", value)]).stringify(),
        Err((code, message)) => Out::obj(vec![(
            "error",
            Out::obj(vec![("code", Out::str(code)), ("message", Out::str(&message))]),
        )])
        .stringify(),
    }
}

fn type_error(result: std::result::Result<Out, String>) -> String {
    envelope(result.map_err(|m| ("TypeError", m)))
}

#[napi]
pub fn server_git_parse_pr_query_request(args_json: String) -> Result<String> {
    Ok(envelope(
        pr_query::parse_pr_query_request(&parse(&args_json)?).map_err(|e| (e.code, e.message)),
    ))
}

#[napi]
pub fn server_git_encode_pr_query_cursor(
    identity_json: String,
    filters_json: String,
    position_json: String,
) -> Result<String> {
    Ok(pr_query::encode_pr_query_cursor(
        &parse(&identity_json)?,
        &parse(&filters_json)?,
        &parse(&position_json)?,
    ))
}

/// `toPrQueryError` (`context` `repository` or `request`) or, for context
/// `search`, `toGitHubSearchError`: `{ code, message }` as JSON.
#[napi]
pub fn server_git_pr_query_error(
    probe_json: String,
    provider: String,
    context: String,
) -> Result<String> {
    let probe = parse(&probe_json)?;
    let error = match context.as_str() {
        "search" => pr_query::to_github_search_error(&probe),
        other => pr_query::to_pr_query_error(&probe, &provider, other == "repository"),
    };
    Ok(error.to_out().stringify())
}

#[napi(object)]
pub struct PrErrorInfo {
    /// The HTTP status, when the error carries a numeric one.
    pub status: Option<f64>,
    pub rate_limited: bool,
}

#[napi]
pub fn server_git_pr_error_info(probe_json: String) -> Result<PrErrorInfo> {
    let probe = parse(&probe_json)?;
    let status = pr_query::status_of(&probe);
    Ok(PrErrorInfo { status, rate_limited: pr_query::is_rate_limited(&probe, status) })
}

#[napi]
pub fn server_git_summarize_checks(statuses: Vec<String>) -> String {
    pr_query::summarize_checks(statuses.iter().map(String::as_str)).stringify()
}

#[napi]
pub fn server_git_map_github_search_nodes(nodes_json: String) -> Result<String> {
    Ok(type_error(pr_query::map_github_search_nodes(&parse(&nodes_json)?)))
}

#[napi]
pub fn server_git_latest_github_votes(reviewers_json: String) -> Result<String> {
    Ok(type_error(pr_query::latest_github_votes(&parse(&reviewers_json)?)))
}

#[napi]
pub fn server_git_map_ado_pull_requests(prs_json: String, web_repo_url: String) -> Result<String> {
    Ok(type_error(pr_query::map_ado_pull_requests(&parse(&prs_json)?, &web_repo_url)))
}

#[napi]
pub fn server_git_ado_mergeability(status_json: Option<String>) -> Result<String> {
    Ok(pr_query::ado_mergeability(&parse_opt(status_json)?.unwrap_or(Val::Undef)).stringify())
}

#[napi]
pub fn server_git_ado_vote(vote_json: Option<String>) -> Result<String> {
    Ok(pr_query::ado_vote(&parse_opt(vote_json)?.unwrap_or(Val::Undef)).to_owned())
}

#[napi]
pub fn server_git_to_pr_author(identity_json: Option<String>) -> Result<String> {
    Ok(pr_query::to_pr_author(parse_opt(identity_json)?.as_ref()).stringify())
}

#[napi]
pub fn server_git_detect_pull_request_provider(remote_url: String) -> String {
    envelope(
        create_pr::detect_pull_request_provider(&remote_url)
            .map(Out::str)
            .map_err(|m| ("unknown-remote", m)),
    )
}

#[napi(object)]
pub struct CreatePrErrorInfo {
    pub is_auth_refusal: bool,
    pub error_text: String,
    pub transient_auto_merge_failure: bool,
    /// The `autoMerge` result for this failure after `attempts` tries, as JSON.
    pub auto_merge_failure_json: String,
}

#[napi]
pub fn server_git_create_pr_error_info(
    probe_json: String,
    attempts: u32,
) -> Result<CreatePrErrorInfo> {
    let probe = parse(&probe_json)?;
    Ok(CreatePrErrorInfo {
        is_auth_refusal: create_pr::is_auth_refusal(&probe),
        error_text: create_pr::error_text(&probe),
        transient_auto_merge_failure: create_pr::is_transient_auto_merge_failure(&probe),
        auto_merge_failure_json: create_pr::auto_merge_failure(&probe, attempts).stringify(),
    })
}

#[napi]
pub fn server_git_not_authorized_message(provider: String, detail: String) -> String {
    create_pr::not_authorized_message(&provider, &detail)
}

#[napi]
pub fn server_git_branch_base_name(short_sha: String, subject: String) -> String {
    create_pr::branch_base_name(&short_sha, &subject)
}

#[napi]
pub fn server_git_build_patch_transfer_metadata(
    body_json: String,
    workspace_json: String,
    target_branch_json: String,
    target_head_json: Option<String>,
    stashed_json: String,
) -> Result<String> {
    let workspace = parse(&workspace_json)?;
    let head = parse_opt(target_head_json)?;
    Ok(patch_metadata::build_patch_transfer_metadata(
        &parse(&body_json)?,
        workspace.get("id").unwrap_or(&Val::Undef),
        workspace.get("name"),
        &parse(&target_branch_json)?,
        head.as_ref(),
        &parse(&stashed_json)?,
    )
    .stringify())
}

#[napi]
pub fn server_git_to_git_op_commit_metadata(payload_json: String) -> Result<String> {
    Ok(patch_metadata::to_git_op_commit_metadata(&parse(&payload_json)?).stringify())
}

#[napi]
pub fn server_git_rebase_reorder_prompt(
    repo_root: String,
    commits: Vec<String>,
    windows: bool,
) -> String {
    rebase_prompt::build_rebase_reorder_prompt(&repo_root, &commits, windows)
}

#[napi]
pub fn server_git_read_auto_pull_state(file: String) -> Option<String> {
    auto_pull_state::read_auto_pull_state(Path::new(&file)).map(|o| o.stringify())
}

#[napi]
pub fn server_git_write_auto_pull_state(file: String, state_json: String) -> Result<()> {
    auto_pull_state::write_auto_pull_state(Path::new(&file), &parse(&state_json)?);
    Ok(())
}

#[napi]
pub fn server_git_first_tick_delay_ms(
    last_run_at: Option<String>,
    interval_minutes: f64,
    now: f64,
    stagger_index: Option<f64>,
) -> f64 {
    auto_pull_state::compute_first_tick_delay_ms(
        last_run_at.as_deref(),
        interval_minutes,
        now,
        stagger_index,
    )
}
