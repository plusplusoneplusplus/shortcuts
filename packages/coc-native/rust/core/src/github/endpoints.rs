//! The Octokit REST methods CoC calls, by their `@octokit/rest` names.
//!
//! Routes are copied from `@octokit/plugin-rest-endpoint-methods`. Callers
//! may also pass a raw `"METHOD /path/{var}"` route, as `octokit.request`
//! takes one.

/// `(octokit method name, "METHOD /route")`.
pub const ENDPOINTS: &[(&str, &str)] = &[
    ("checks.listForRef", "GET /repos/{owner}/{repo}/commits/{ref}/check-runs"),
    ("git.getBlob", "GET /repos/{owner}/{repo}/git/blobs/{file_sha}"),
    ("issues.create", "POST /repos/{owner}/{repo}/issues"),
    ("issues.createComment", "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"),
    ("issues.get", "GET /repos/{owner}/{repo}/issues/{issue_number}"),
    ("issues.listComments", "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"),
    ("issues.update", "PATCH /repos/{owner}/{repo}/issues/{issue_number}"),
    ("pulls.create", "POST /repos/{owner}/{repo}/pulls"),
    ("pulls.get", "GET /repos/{owner}/{repo}/pulls/{pull_number}"),
    ("pulls.list", "GET /repos/{owner}/{repo}/pulls"),
    ("pulls.listCommits", "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits"),
    ("pulls.listFiles", "GET /repos/{owner}/{repo}/pulls/{pull_number}/files"),
    ("pulls.listReviewComments", "GET /repos/{owner}/{repo}/pulls/{pull_number}/comments"),
    ("pulls.listReviews", "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews"),
    (
        "pulls.requestReviewers",
        "POST /repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers",
    ),
    ("pulls.update", "PATCH /repos/{owner}/{repo}/pulls/{pull_number}"),
    ("repos.get", "GET /repos/{owner}/{repo}"),
    ("repos.getCombinedStatusForRef", "GET /repos/{owner}/{repo}/commits/{ref}/status"),
    (
        "repos.listPullRequestsAssociatedWithCommit",
        "GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls",
    ),
    ("repos.getContent", "GET /repos/{owner}/{repo}/contents/{path}"),
    ("search.issuesAndPullRequests", "GET /search/issues"),
    ("users.getAuthenticated", "GET /user"),
];

/// The route for an Octokit method name.
pub fn route_for(name: &str) -> Option<&'static str> {
    ENDPOINTS.iter().find(|(n, _)| *n == name).map(|(_, route)| *route)
}

/// Split `"METHOD /path"`, a bare `/path` (a `GET`, as Octokit reads it) or
/// an endpoint name into method and URL template.
pub fn resolve_route(route: &str) -> Option<(String, String)> {
    let full = match route_for(route) {
        Some(full) => full,
        None if route.starts_with('/') || route.starts_with("http") => {
            return Some(("GET".to_string(), route.to_string()));
        }
        None => route,
    };
    let mut parts = full.split(' ');
    let method = parts.next()?;
    let url = parts.next()?;
    if method.is_empty() || url.is_empty() {
        return None;
    }
    Some((method.to_ascii_uppercase(), url.to_string()))
}
