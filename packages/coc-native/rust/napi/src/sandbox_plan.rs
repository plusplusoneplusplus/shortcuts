use coc_native_core::sandbox_plan as core;
use napi_derive::napi;
use serde_json::Value;

use crate::sandbox_repo_url::NativeSandboxParsedRepoUrl;

#[napi(object)]
pub struct NativeSandboxPlannedRepo {
    pub parsed: NativeSandboxParsedRepoUrl,
    pub name: String,
    pub base_ref: Option<String>,
    pub read_only: bool,
    pub setup_command: Option<String>,
}

#[napi(object)]
pub struct NativeSandboxPlan {
    pub ok: bool,
    pub repos: Vec<NativeSandboxPlannedRepo>,
    pub available: Vec<NativeSandboxPlannedRepo>,
    pub error: Option<String>,
}

fn convert(planned: Vec<core::PlannedRepo>) -> Vec<NativeSandboxPlannedRepo> {
    planned
        .into_iter()
        .map(|repo| NativeSandboxPlannedRepo {
            parsed: NativeSandboxParsedRepoUrl {
                url: repo.parsed.url,
                host: repo.parsed.host,
                segments: repo.parsed.segments,
                name: repo.parsed.name,
            },
            name: repo.name,
            base_ref: repo.base_ref,
            read_only: repo.read_only,
            setup_command: repo.setup_command,
        })
        .collect()
}

/// Plans a create request's `repos` and `available` lists, or the first 400 message.
#[napi]
pub fn sandbox_plan_request(repos: Option<Value>, available: Option<Value>) -> NativeSandboxPlan {
    let result = core::plan_repos(repos.as_ref()).and_then(|planned| {
        let extra = core::plan_available(available.as_ref(), &planned)?;
        Ok((planned, extra))
    });
    match result {
        Ok((planned, extra)) => NativeSandboxPlan {
            ok: true,
            repos: convert(planned),
            available: convert(extra),
            error: None,
        },
        Err(error) => NativeSandboxPlan {
            ok: false,
            repos: Vec::new(),
            available: Vec::new(),
            error: Some(error),
        },
    }
}

#[napi(object)]
pub struct NativeSandboxRequestId {
    pub ok: bool,
    pub value: Option<String>,
    pub error: Option<String>,
}

#[napi]
pub fn sandbox_parse_request_id(value: Option<Value>) -> NativeSandboxRequestId {
    match core::parse_request_id(value.as_ref()) {
        Ok(value) => NativeSandboxRequestId { ok: true, value, error: None },
        Err(error) => NativeSandboxRequestId { ok: false, value: None, error: Some(error) },
    }
}

#[napi]
pub fn sandbox_base_ref_candidates(base_ref: Option<String>, head: Option<String>) -> Vec<String> {
    core::base_ref_candidates(base_ref.as_deref(), head.as_deref())
}

#[napi]
pub fn sandbox_same_repo_url(a: String, b: String) -> bool {
    core::same_repo_url(&a, &b)
}
