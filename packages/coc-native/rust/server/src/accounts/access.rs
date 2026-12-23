//! What a GitHub token can do, as far as GitHub tells. Only read calls: the
//! receive-pack advertisement Git asks for before a push, and `GET /repos`. A
//! call that fails means "unknown", never an error: a read-only token is a
//! valid choice.

use std::collections::HashSet;
use std::sync::Arc;

use auth::Secret;
use base64::Engine;
use coc_native_core::accounts;
use coc_native_core::providers::accounts::{github_api_base, AccountsFetch, FetchRequest};
use coc_native_core::ralph::json::Js;
use tokio::sync::Semaphore;

const MAX_REPOS: usize = 20;
const CONCURRENCY: usize = 4;

/// The `tokenAccess` answer for `token`, checked against `repos` (`owner/name`
/// on `host`). `scopes` are the ones GitHub reports for it.
pub async fn inspect(
    fetch: &AccountsFetch,
    token: &Secret,
    host: &str,
    scopes: Vec<String>,
    repos: Vec<String>,
) -> Result<Js, String> {
    let mut seen = HashSet::new();
    let repos: Vec<String> =
        repos.into_iter().filter(|repo| seen.insert(repo.clone())).take(MAX_REPOS).collect();
    let slots = Arc::new(Semaphore::new(CONCURRENCY));
    let checks: Vec<_> = repos
        .iter()
        .map(|repo| {
            let (fetch, token, slots) = (Arc::clone(fetch), token.clone(), Arc::clone(&slots));
            let (host, repo) = (host.to_owned(), repo.clone());
            tokio::spawn(async move {
                let _slot = slots.acquire_owned().await;
                push_state(&fetch, &token, &host, &repo).await
            })
        })
        .collect();
    let mut states = Vec::new();
    for (repo, check) in repos.into_iter().zip(checks) {
        let push = check.await.unwrap_or("unknown");
        states.push(Js::obj(vec![("repo", Js::Str(repo)), ("push", Js::str(push))]));
    }
    accounts::run(&Js::obj(vec![
        ("op", Js::str("tokenAccess")),
        ("prefix", Js::str(public_prefix(token.expose()))),
        ("scopes", Js::Arr(scopes.into_iter().map(Js::Str).collect())),
        ("repos", Js::Arr(states)),
    ]))
}

/// The part of a token that names its kind, such as `ghp_`; empty for others.
fn public_prefix(token: &str) -> &str {
    let word = token.find(|c: char| !c.is_ascii_lowercase()).unwrap_or(0);
    if word == 0 || !token[word..].starts_with('_') {
        return "";
    }
    let end = word + 1;
    &token[..if token[end..].starts_with("pat_") { end + 4 } else { end }]
}

async fn push_state(fetch: &AccountsFetch, token: &Secret, host: &str, repo: &str) -> &'static str {
    let get = |url: String, headers: Vec<(String, String)>| {
        fetch(FetchRequest { url, method: "GET".into(), headers, body: None })
    };
    let pair = base64::engine::general_purpose::STANDARD
        .encode(format!("x-access-token:{}", token.expose()));
    let advertised = get(
        format!("https://{host}/{repo}.git/info/refs?service=git-receive-pack"),
        vec![("Authorization".into(), format!("Basic {pair}"))],
    );
    match advertised.await.map(|response| response.status) {
        Ok(200) => return "can-push",
        Ok(403) => return "read-only",
        _ => {}
    }
    let details = get(
        format!("{}/repos/{repo}", github_api_base(host)),
        vec![
            ("Accept".into(), "application/vnd.github+json".into()),
            ("Authorization".into(), format!("Bearer {}", token.expose())),
            ("X-GitHub-Api-Version".into(), "2022-11-28".into()),
        ],
    );
    // `false` is read-only; `true` is only the person's role, so it says nothing.
    let refused = details.await.ok().filter(|response| response.ok()).is_some_and(|response| {
        serde_json::from_str::<serde_json::Value>(&response.body)
            .is_ok_and(|body| body["permissions"]["push"] == false)
    });
    if refused {
        "read-only"
    } else {
        "unknown"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_native_core::providers::accounts::FetchResponse;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[test]
    fn only_the_public_prefix_is_passed_on() {
        let prefixes = ["github_pat_a", "ghp_a", "gho_", "secret", "", "_x", "A_b", "é_"];
        assert_eq!(
            prefixes.map(public_prefix),
            ["github_pat_", "ghp_", "gho_", "", "", "", "", ""]
        );
    }

    #[tokio::test]
    async fn receive_pack_decides_and_few_checks_run_at_once() {
        let (active, peak) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let most = Arc::clone(&peak);
        let fetch: AccountsFetch = Arc::new(move |request| {
            let (active, peak) = (Arc::clone(&active), Arc::clone(&peak));
            Box::pin(async move {
                assert!(!request.url.contains("ghp_x"));
                peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(2)).await;
                active.fetch_sub(1, Ordering::SeqCst);
                let (status, body) = match request.url.as_str() {
                    "https://github.com/a/yes.git/info/refs?service=git-receive-pack" => (200, ""),
                    "https://github.com/a/no.git/info/refs?service=git-receive-pack" => (403, ""),
                    "https://api.github.com/repos/a/reader" => {
                        (200, r#"{"permissions":{"push":false}}"#)
                    }
                    "https://api.github.com/repos/a/admin" => {
                        (200, r#"{"permissions":{"push":true}}"#)
                    }
                    url if url.contains("offline") => return Err("offline".into()),
                    _ => (404, "{}"),
                };
                Ok(FetchResponse { status, body: body.into(), ..Default::default() })
            })
        });
        let mut repos: Vec<String> =
            ["yes", "no", "reader", "admin", "offline", "yes"].map(|r| format!("a/{r}")).into();
        repos.extend((0..30).map(|n| format!("a/r{n}")));
        let scopes = vec!["repo".to_owned()];
        let token = Secret::new("ghp_x".into());
        let access = inspect(&fetch, &token, "github.com", scopes, repos).await.unwrap();
        let access: serde_json::Value = serde_json::from_str(&access.to_json()).unwrap();
        let states: Vec<_> =
            access["repos"].as_array().unwrap().iter().map(|r| r["push"].clone()).collect();
        assert_eq!(states.len(), MAX_REPOS);
        assert_eq!(states[..5], ["can-push", "read-only", "read-only", "unknown", "unknown"]);
        assert_eq!(access["tokenKind"], "classic");
        assert_eq!(access["warnings"][0], "This classic token has no `workflow` scope.");
        assert!(most.load(Ordering::SeqCst) <= CONCURRENCY);
    }
}
