//! The `azure-devops-node-api` methods CoC calls, as data.
//!
//! Each entry is what the SDK's generated method hard-codes: the HTTP verb,
//! the resource area and location id the route template is looked up by, the
//! API version it asks for, which parameters fill the route and which go in
//! the query (in the SDK's order, not the caller's), the `Accept` media type
//! and whether the response goes through typed-rest-client's JSON handling or
//! comes back as the raw stream. The SDK names (`git.getPullRequests`) are
//! the method names on `GitApi`, `WorkItemTrackingApi`, `BuildApi`, `PolicyApi` and
//! `LocationsApi`.

/// How a response is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResponseKind {
    /// `RestClient.get/create/update`: JSON, 404 as a `null` result, other
    /// statuses above 299 as errors.
    Rest,
    /// `HttpClient.get(...).message`: the body of any status, as bytes.
    Raw,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub name: &'static str,
    pub verb: &'static str,
    /// The location area: `git`, `wit`, `build` or `Location`.
    pub area: &'static str,
    pub location_id: &'static str,
    /// The version the SDK requests; negotiated against the server's location.
    pub api_version: &'static str,
    pub route: &'static [&'static str],
    pub query: &'static [&'static str],
    /// `Accept` media type, before `;api-version=`.
    pub accept: &'static str,
    /// A `Content-Type` the SDK sets instead of `application/json; charset=utf-8`.
    pub content_type: Option<&'static str>,
    /// Whether the call sends the caller's body (`RestClient.create/update`).
    pub has_body: bool,
    pub response: ResponseKind,
}

const JSON: &str = "application/json";
const JSON_PATCH: Option<&str> = Some("application/json-patch+json");

const PR_ROUTE: &[&str] = &["project", "repositoryId", "pullRequestId"];
const REPO_ROUTE: &[&str] = &["project", "repositoryId"];
const ITEM_QUERY: &[&str] = &[
    "path",
    "scopePath",
    "recursionLevel",
    "includeContentMetadata",
    "latestProcessedChange",
    "download",
    "versionDescriptor",
    "includeContent",
    "resolveLfs",
    "sanitize",
];
const WORK_ITEM_WRITE_QUERY: &[&str] =
    &["validateOnly", "bypassRules", "suppressNotifications", "$expand"];

const fn rest(
    name: &'static str,
    verb: &'static str,
    area: &'static str,
    location_id: &'static str,
    api_version: &'static str,
    route: &'static [&'static str],
    query: &'static [&'static str],
) -> Endpoint {
    Endpoint {
        name,
        verb,
        area,
        location_id,
        api_version,
        route,
        query,
        accept: JSON,
        content_type: None,
        has_body: matches!(verb.as_bytes(), b"POST" | b"PATCH" | b"PUT"),
        response: ResponseKind::Rest,
    }
}

const fn raw(name: &'static str, accept: &'static str) -> Endpoint {
    Endpoint {
        name,
        verb: "GET",
        area: "git",
        location_id: "fb93c0db-47ed-4a31-8c20-47552878fb44",
        api_version: "7.2-preview.1",
        route: REPO_ROUTE,
        query: ITEM_QUERY,
        accept,
        content_type: None,
        has_body: false,
        response: ResponseKind::Raw,
    }
}

const fn json_patch(mut endpoint: Endpoint) -> Endpoint {
    endpoint.content_type = JSON_PATCH;
    endpoint
}

pub const ENDPOINTS: &[Endpoint] = &[
    // ── Location ─────────────────────────────────────────────
    rest(
        "location.getResourceAreas",
        "GET",
        "Location",
        "e81700f7-3be2-46de-8624-2eb35882fcaa",
        "7.2-preview.1",
        &[],
        &["enterpriseName", "organizationName"],
    ),
    // ── Git ──────────────────────────────────────────────────
    rest(
        "git.getPullRequests",
        "GET",
        "git",
        "9946fd70-0d40-406e-b686-b4744cbbcc37",
        "7.2-preview.2",
        REPO_ROUTE,
        &["searchCriteria", "maxCommentLength", "$skip", "$top"],
    ),
    rest(
        "git.getRepository",
        "GET",
        "git",
        "225f7195-f9c7-4d14-ab28-a83f7ff77e1f",
        "7.2-preview.2",
        REPO_ROUTE,
        &[],
    ),
    rest(
        "git.getPullRequestById",
        "GET",
        "git",
        "01a46dea-7d46-4d40-bc84-319e7c260d99",
        "7.2-preview.2",
        &["project", "pullRequestId"],
        &[],
    ),
    rest(
        "git.createPullRequest",
        "POST",
        "git",
        "9946fd70-0d40-406e-b686-b4744cbbcc37",
        "7.2-preview.2",
        REPO_ROUTE,
        &["supportsIterations"],
    ),
    rest(
        "git.updatePullRequest",
        "PATCH",
        "git",
        "9946fd70-0d40-406e-b686-b4744cbbcc37",
        "7.2-preview.2",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.createThread",
        "POST",
        "git",
        "ab6e2e5d-a0b7-4153-b64a-a4efe0d49449",
        "7.2-preview.1",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.getThreads",
        "GET",
        "git",
        "ab6e2e5d-a0b7-4153-b64a-a4efe0d49449",
        "7.2-preview.1",
        PR_ROUTE,
        &["$iteration", "$baseIteration"],
    ),
    rest(
        "git.createPullRequestReviewers",
        "POST",
        "git",
        "4b6702c7-aa35-4b89-9c96-b9abf6d3e540",
        "7.2-preview.1",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.getPullRequestReviewers",
        "GET",
        "git",
        "4b6702c7-aa35-4b89-9c96-b9abf6d3e540",
        "7.2-preview.1",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.createPullRequestReviewer",
        "PUT",
        "git",
        "4b6702c7-aa35-4b89-9c96-b9abf6d3e540",
        "7.2-preview.1",
        &["project", "repositoryId", "pullRequestId", "reviewerId"],
        &[],
    ),
    rest(
        "git.updateThread",
        "PATCH",
        "git",
        "ab6e2e5d-a0b7-4153-b64a-a4efe0d49449",
        "7.2-preview.1",
        &["project", "repositoryId", "pullRequestId", "threadId"],
        &[],
    ),
    rest(
        "git.createComment",
        "POST",
        "git",
        "965a3ec7-5ed8-455a-bdcb-835a5ea7fe7b",
        "7.2-preview.1",
        &["project", "repositoryId", "pullRequestId", "threadId"],
        &[],
    ),
    rest(
        "git.getPullRequestIterations",
        "GET",
        "git",
        "d43911ee-6958-46b0-a42b-8445b8a0d004",
        "7.2-preview.2",
        PR_ROUTE,
        &["includeCommits"],
    ),
    rest(
        "git.getPullRequestIterationChanges",
        "GET",
        "git",
        "4216bdcf-b6b1-4d59-8b82-c34cc183fc8b",
        "7.2-preview.1",
        &["project", "repositoryId", "pullRequestId", "iterationId"],
        &["$top", "$skip", "$compareTo"],
    ),
    rest(
        "git.getRefs",
        "GET",
        "git",
        "2d874a60-a811-4f62-9c9f-963a6ea0a55b",
        "7.2-preview.2",
        REPO_ROUTE,
        &[
            "filter",
            "includeLinks",
            "includeStatuses",
            "includeMyBranches",
            "latestStatusesOnly",
            "peelTags",
            "filterContains",
        ],
    ),
    rest(
        "git.getPullRequestQuery",
        "POST",
        "git",
        "b3a6eebe-9cf0-49ea-b6cb-1a4c5f5007b0",
        "7.2-preview.1",
        REPO_ROUTE,
        &[],
    ),
    rest(
        "git.getPullRequestCommits",
        "GET",
        "git",
        "52823034-34a8-4576-922c-8d8b77e9e4c4",
        "7.2-preview.1",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.getPullRequestStatuses",
        "GET",
        "git",
        "b5f6bb4f-8d1e-4d79-8d11-4c9172c99c35",
        "7.2-preview.2",
        PR_ROUTE,
        &[],
    ),
    rest(
        "git.getStatuses",
        "GET",
        "git",
        "428dd4fb-fda5-4722-af02-9313b80305da",
        "7.2-preview.2",
        &["project", "commitId", "repositoryId"],
        &["top", "skip", "latestOnly"],
    ),
    raw("git.getItemText", "text/plain"),
    raw("git.getItemContent", "application/octet-stream"),
    // ── Work item tracking ───────────────────────────────────
    rest(
        "wit.getWorkItem",
        "GET",
        "wit",
        "72c7ddf8-2cdc-4f60-90cd-ab71c14a399b",
        "7.1-preview.3",
        &["project", "id"],
        &["fields", "asOf", "$expand"],
    ),
    rest(
        "wit.getWorkItems",
        "GET",
        "wit",
        "72c7ddf8-2cdc-4f60-90cd-ab71c14a399b",
        "7.1-preview.3",
        &["project"],
        &["ids", "fields", "asOf", "$expand", "errorPolicy"],
    ),
    json_patch(rest(
        "wit.createWorkItem",
        "POST",
        "wit",
        "62d3d110-0047-428c-ad3c-4fe872c91c74",
        "7.1-preview.3",
        &["project", "type"],
        WORK_ITEM_WRITE_QUERY,
    )),
    json_patch(rest(
        "wit.updateWorkItem",
        "PATCH",
        "wit",
        "72c7ddf8-2cdc-4f60-90cd-ab71c14a399b",
        "7.1-preview.3",
        &["project", "id"],
        WORK_ITEM_WRITE_QUERY,
    )),
    rest(
        "wit.queryByWiql",
        "POST",
        "wit",
        "1a9c53f7-f243-4447-b110-35ef023636e4",
        "7.1-preview.2",
        &["project", "team"],
        &["timePrecision", "$top"],
    ),
    rest(
        "wit.getComments",
        "GET",
        "wit",
        "608aac0a-32e1-4493-a863-b9cf4566d257",
        "7.1-preview.3",
        &["project", "workItemId"],
        &["$top", "continuationToken", "includeDeleted", "$expand", "order"],
    ),
    rest(
        "wit.addComment",
        "POST",
        "wit",
        "608aac0a-32e1-4493-a863-b9cf4566d257",
        "7.1-preview.3",
        &["project", "workItemId"],
        &[],
    ),
    // ── Build ────────────────────────────────────────────────
    rest(
        "build.getBuildTimeline",
        "GET",
        "build",
        "8baac422-4c6e-4de5-8532-db96d92acffa",
        "7.2-preview.3",
        &["project", "buildId", "timelineId"],
        &["changeId", "planId"],
    ),
    rest(
        "build.getBuildLogLines",
        "GET",
        "build",
        "35a80daf-7f30-45fc-86e8-6b813d9c90df",
        "7.2-preview.2",
        &["project", "buildId", "logId"],
        &["startLine", "endLine"],
    ),
    // ── Policy ───────────────────────────────────────────────
    rest(
        "policy.getPolicyEvaluations",
        "GET",
        "policy",
        "c23ddff5-229c-4d04-a80b-0fdce9f360c8",
        "7.2-preview.1",
        &["project"],
        &["artifactId", "includeNotApplicable", "$top", "$skip"],
    ),
];

pub fn endpoint(name: &str) -> Option<&'static Endpoint> {
    ENDPOINTS.iter().find(|endpoint| endpoint.name == name)
}
