//! The pure and file-backed parts of coc's `server/git` services that need no
//! JavaScript callbacks:
//!
//! - [`pr_query`]: the `query_pull_request` tool's request parsing, cursors,
//!   provider error mapping, CI summaries and GitHub / Azure DevOps result
//!   mapping (was `query-pull-requests-service.ts`).
//! - [`query_pull_requests`]: that tool's provider calls and paging, for
//!   `coc-server`; Node keeps its own.
//! - [`create_pr`]: provider detection, credential-refusal and auto-merge
//!   failure classification and branch names of `createPullRequest` (was
//!   `create-pull-request-service.ts`).
//! - [`open_pull_request`]: the Git steps and provider calls of
//!   `createPullRequest`, for `coc-server`; Node keeps its own.
//! - [`patch_metadata`]: patch-transfer provenance sanitization (was
//!   `git-patch-transfer-metadata.ts`).
//! - [`rebase_prompt`]: the commit-reorder autopilot prompt.
//! - [`auto_pull_state`]: the per-repo `auto-pull-state.json` file and the
//!   boot scheduling math (was `auto-pull-state.ts`).
//! - [`git_reads`]: the Git tab's reads of a checkout and their cache.
//! - [`git_rules`]: request checks, clone and GitHub remote names, the AI
//!   commit message, patch-transfer refusals and the auto-pull schedule.
//! - [`safe_pull`]: one unattended `pull --rebase`.
//!
//! Values cross as JSON text in JavaScript's key order ([`out::Out`] writes
//! UTF-16 strings, so a cut inside a surrogate pair keeps its lone half as
//! `JSON.stringify` would). Error objects cross as small probes the wrapper
//! builds; see `src/server-git.ts`.

pub mod auto_pull_state;
pub mod create_pr;
pub mod git_reads;
pub mod git_rules;
pub mod open_pull_request;
pub mod out;
pub mod patch_metadata;
pub mod pr_query;
pub mod query_pull_requests;
pub mod rebase_prompt;
pub mod safe_pull;

use crate::preferences::Val;

/// A probe leaf: `null` for nullish, a number, `{ nonFinite: "NaN" | … }`
/// for a non-finite number, a string or boolean, or `{ type }` otherwise.
pub(crate) fn probe_number(value: Option<&Val>) -> Option<f64> {
    match value? {
        Val::Num(n) => Some(*n),
        obj @ Val::Obj(_) => match obj.get("nonFinite").and_then(Val::as_str) {
            Some("NaN") => Some(f64::NAN),
            Some("Infinity") => Some(f64::INFINITY),
            Some("-Infinity") => Some(f64::NEG_INFINITY),
            _ => None,
        },
        _ => None,
    }
}

/// A probe leaf that is present (not nullish).
pub(crate) fn probe_present(value: Option<&Val>) -> bool {
    value.is_some_and(|v| !v.nullish())
}

/// `String(n)` for a number.
pub(crate) fn js_number_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_owned();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_owned();
    }
    let mut out = String::new();
    crate::transcripts::json::write_js_number(&mut out, n);
    out
}

/// `obj?.[key]` for a JSON value: objects by key, arrays by index.
pub(crate) fn member<'a>(value: Option<&'a Val>, key: &str) -> Option<&'a Val> {
    match value? {
        Val::Obj(_) => value?.get(key),
        Val::Arr(items) => key.parse::<usize>().ok().and_then(|i| items.get(i)),
        _ => None,
    }
}

/// `a?.b?.c…` along `keys`.
pub(crate) fn path<'a>(value: Option<&'a Val>, keys: &[&str]) -> Option<&'a Val> {
    keys.iter()
        .try_fold(value?, |current, key| match current {
            Val::Undef | Val::Null => None,
            _ => member(Some(current), key),
        })
        .filter(|v| !matches!(v, Val::Undef))
}

/// `Math.min` (NaN wins).
pub(crate) fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}
