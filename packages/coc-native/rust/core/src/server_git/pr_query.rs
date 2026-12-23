//! The `query_pull_request` tool's pure rules: argument parsing, opaque
//! cursors, provider error mapping, CI summaries and the mapping of GitHub
//! search nodes and Azure DevOps pull requests into candidates.

use base64::Engine;
use sha2::{Digest, Sha256};

use super::out::Out;
use super::{js_number_string, path, probe_number, probe_present};
use crate::preferences::{js_trim, Val};

pub const DEFAULT_QUERY_LIMIT: f64 = 20.0;
pub const MAX_QUERY_LIMIT: f64 = 100.0;
pub const MAX_GET_IDS: usize = 20;
/// Provider page size; cursor offsets index into one page.
pub const QUERY_PAGE_SIZE: f64 = 100.0;
const CURSOR_VERSION: f64 = 1.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

const KNOWN_KEYS: [&str; 8] =
    ["provider", "repository", "ids", "status", "author", "ci", "limit", "cursor"];
const QUERY_ONLY_KEYS: [&str; 5] = ["status", "author", "ci", "limit", "cursor"];
const STATUSES: [&str; 4] = ["open", "merged", "closed", "all"];
const CI_STATES: [&str; 4] = ["passing", "failing", "pending", "none"];

/// A whole-call failure (`PrQueryError` in coc).
#[derive(Clone, Debug, PartialEq)]
pub struct PrQueryError {
    pub code: &'static str,
    pub message: String,
}

impl PrQueryError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        PrQueryError { code, message: message.into() }
    }

    pub fn to_out(&self) -> Out {
        Out::obj(vec![("code", Out::str(self.code)), ("message", Out::str(&self.message))])
    }
}

fn invalid(message: impl Into<String>) -> PrQueryError {
    PrQueryError::new("invalid-input", message)
}

fn malformed_cursor() -> PrQueryError {
    PrQueryError::new(
        "invalid-cursor",
        "`cursor` is malformed; pass a `nextCursor` from an earlier result.",
    )
}

fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.trunc() == n && n.abs() <= MAX_SAFE_INTEGER
}

fn present<'a>(input: &'a Val, key: &str) -> Option<&'a Val> {
    input.get(key).filter(|v| !matches!(v, Val::Undef))
}

// ── request parsing ─────────────────────────────────────────────────────────

/// `parsePrQueryRequest(args)`: the request as coc's `PrQueryRequest`.
pub fn parse_pr_query_request(args: &Val) -> Result<Out, PrQueryError> {
    let Val::Obj(entries) = args else {
        return Err(invalid("Arguments must be an object with `provider` and `repository`."));
    };
    let unknown: Vec<&str> = entries
        .iter()
        .filter(|(k, v)| !KNOWN_KEYS.contains(&k.as_str()) && !matches!(v, Val::Undef))
        .map(|(k, _)| k.as_str())
        .collect();
    if !unknown.is_empty() {
        return Err(invalid(format!("Unknown argument(s): {}.", unknown.join(", "))));
    }
    let identity = parse_identity(args.get("provider"), args.get("repository"))?;

    if let Some(ids) = present(args, "ids") {
        let mixed: Vec<String> = QUERY_ONLY_KEYS
            .iter()
            .filter(|k| present(args, k).is_some())
            .map(|k| format!("`{k}`"))
            .collect();
        if !mixed.is_empty() {
            return Err(invalid(format!("`ids` cannot be combined with {}.", mixed.join(", "))));
        }
        return Ok(Out::obj(vec![
            ("mode", Out::str("get")),
            ("identity", identity.to_out()),
            ("ids", parse_ids(ids)?),
        ]));
    }

    let filters = parse_filters(&identity, args)?;
    let limit = parse_limit(present(args, "limit"))?;
    let mut request = vec![
        ("mode", Out::str("query")),
        ("identity", identity.to_out()),
        ("filters", filters.to_out()),
        ("limit", Out::Num(limit)),
    ];
    if let Some(cursor) = present(args, "cursor") {
        let position =
            decode_cursor(cursor, identity.provider, &identity.repository, &filters.hash())?;
        request.push(("position", position.to_out()));
    }
    Ok(Out::obj(request))
}

/// The caller-named repository.
#[derive(Clone, Debug)]
pub struct Identity {
    pub provider: &'static str,
    pub repository: String,
    pub segments: Vec<String>,
}

impl Identity {
    fn to_out(&self) -> Out {
        let names: &[&str] = if self.provider == "github" {
            &["owner", "repo"]
        } else {
            &["organization", "project", "repo"]
        };
        let mut entries =
            vec![("provider", Out::str(self.provider)), ("repository", Out::str(&self.repository))];
        entries.extend(names.iter().zip(&self.segments).map(|(k, v)| (*k, Out::str(v))));
        Out::obj(entries)
    }
}

fn github_name(segment: &str) -> bool {
    !segment.is_empty()
        && segment.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn parse_identity(
    provider: Option<&Val>,
    repository: Option<&Val>,
) -> Result<Identity, PrQueryError> {
    let provider = match provider.and_then(Val::as_str) {
        Some("github") => "github",
        Some("ado") => "ado",
        _ => return Err(invalid("`provider` must be \"github\" or \"ado\".")),
    };
    let Some(repository) = repository.and_then(Val::as_str) else {
        return Err(invalid("`repository` is required."));
    };
    let segments: Vec<String> = repository.split('/').map(|s| js_trim(s).to_owned()).collect();
    if segments.iter().any(String::is_empty) {
        return Err(invalid("`repository` segments must be non-empty."));
    }
    if provider == "github" {
        if segments.len() != 2 {
            return Err(invalid("GitHub `repository` must be \"owner/repo\"."));
        }
        if !segments.iter().all(|s| github_name(s)) {
            return Err(invalid(
                "GitHub `repository` segments may only contain letters, digits, \".\", \"-\" and \"_\".",
            ));
        }
    } else if segments.len() != 3 {
        return Err(invalid(
            "Azure DevOps `repository` must be \"organization/project/repository\".",
        ));
    }
    Ok(Identity { provider, repository: segments.join("/"), segments })
}

fn parse_ids(raw: &Val) -> Result<Out, PrQueryError> {
    let ids: Vec<Val> = match raw {
        Val::Arr(items) => items.clone(),
        other => vec![other.clone()],
    };
    if ids.is_empty() {
        return Err(invalid("`ids` must contain at least one ID."));
    }
    if ids.len() > MAX_GET_IDS {
        return Err(invalid(format!("At most {MAX_GET_IDS} IDs per call.")));
    }
    let mut out = Vec::with_capacity(ids.len());
    for id in &ids {
        match id {
            Val::Num(n) if is_safe_integer(*n) && *n > 0.0 => out.push(Out::Num(*n)),
            _ => return Err(invalid("Every ID must be a positive integer.")),
        }
    }
    Ok(Out::Arr(out))
}

/// Validated query filters.
#[derive(Clone, Debug)]
pub struct Filters {
    pub status: String,
    pub author: Option<String>,
    pub ci: Option<String>,
}

impl Filters {
    fn to_out(&self) -> Out {
        let mut entries = vec![("status", Out::str(&self.status))];
        if let Some(ci) = &self.ci {
            entries.push(("ci", Out::str(ci)));
        }
        if let Some(author) = &self.author {
            entries.push(("author", Out::str(author)));
        }
        Out::obj(entries)
    }

    fn hash(&self) -> String {
        let opt = |v: &Option<String>| v.as_ref().map_or(Val::Null, |s| Val::Str(s.clone()));
        filters_hash(&Val::Str(self.status.clone()), &opt(&self.author), &opt(&self.ci))
    }
}

/// GitHub login: `^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$`.
fn github_login(author: &str) -> bool {
    let valid = |core: &str| {
        let bytes = core.as_bytes();
        (1..=39).contains(&bytes.len())
            && bytes[0].is_ascii_alphanumeric()
            && bytes[1..].iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-')
    };
    valid(author) || author.strip_suffix("[bot]").is_some_and(valid)
}

fn is_guid(text: &str) -> bool {
    let groups: Vec<&str> = text.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(g, n)| g.len() == n && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn parse_filters(identity: &Identity, input: &Val) -> Result<Filters, PrQueryError> {
    let status = match input.get("status") {
        None | Some(Val::Undef | Val::Null) => "open",
        Some(value) => value.as_str().unwrap_or(""),
    };
    if !STATUSES.contains(&status) {
        return Err(invalid("`status` must be one of open, merged, closed, all."));
    }
    let mut filters = Filters { status: status.to_owned(), author: None, ci: None };
    if let Some(ci) = present(input, "ci") {
        match ci.as_str() {
            Some(ci) if CI_STATES.contains(&ci) => filters.ci = Some(ci.to_owned()),
            _ => return Err(invalid("`ci` must be one of passing, failing, pending, none.")),
        }
    }
    if let Some(author) = present(input, "author") {
        let author = match author.as_str().map(js_trim) {
            Some(trimmed) if !trimmed.is_empty() => trimmed,
            _ => return Err(invalid("`author` must be a non-empty string.")),
        };
        if author.to_lowercase() == "me" {
            filters.author = Some("me".to_owned());
        } else if identity.provider == "github" {
            if !github_login(author) {
                return Err(invalid("GitHub `author` must be a login."));
            }
            filters.author = Some(author.to_owned());
        } else {
            if !is_guid(author) {
                return Err(PrQueryError::new(
                    "unsupported-filter",
                    "Azure DevOps `author` must be an identity GUID or \"me\"; display names and emails are not matched.",
                ));
            }
            filters.author = Some(author.to_ascii_lowercase());
        }
    }
    Ok(filters)
}

fn parse_limit(raw: Option<&Val>) -> Result<f64, PrQueryError> {
    match raw {
        None => Ok(DEFAULT_QUERY_LIMIT),
        Some(Val::Num(n))
            if n.is_finite() && n.trunc() == *n && (1.0..=MAX_QUERY_LIMIT).contains(n) =>
        {
            Ok(*n)
        }
        _ => Err(invalid("`limit` must be an integer from 1 to 100.")),
    }
}

// ── cursors ─────────────────────────────────────────────────────────────────

/// Where the next page starts.
#[derive(Clone, Debug, PartialEq)]
pub struct Position {
    pub after: Option<String>,
    pub offset: f64,
}

impl Position {
    fn to_out(&self) -> Out {
        let mut entries = Vec::new();
        if let Some(after) = &self.after {
            entries.push(("after", Out::str(after)));
        }
        entries.push(("offset", Out::Num(self.offset)));
        Out::obj(entries)
    }
}

/// `sha256(JSON.stringify([status, author ?? null, ci ?? null]))`, 16 hex digits.
fn filters_hash(status: &Val, author: &Val, ci: &Val) -> String {
    let nullish = |v: &Val| if v.nullish() { Val::Null } else { v.clone() };
    let text = Val::Arr(vec![status.clone(), nullish(author), nullish(ci)])
        .stringify()
        .unwrap_or_default();
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// `encodePrQueryCursor(identity, filters, position)`: values as the caller
/// passed them.
pub fn encode_pr_query_cursor(identity: &Val, filters: &Val, position: &Val) -> String {
    let field = |v: &Val, k: &str| v.get(k).cloned().unwrap_or(Val::Undef);
    let payload = Val::Obj(vec![
        ("v".to_owned(), Val::Num(CURSOR_VERSION)),
        ("provider".to_owned(), field(identity, "provider")),
        ("repository".to_owned(), field(identity, "repository")),
        (
            "filtersHash".to_owned(),
            Val::Str(filters_hash(
                &field(filters, "status"),
                &field(filters, "author"),
                &field(filters, "ci"),
            )),
        ),
        ("position".to_owned(), position.clone()),
    ]);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload.stringify().unwrap_or_default())
}

/// Node's lenient `Buffer.from(text, 'base64url')` for `[A-Za-z0-9_-]+`:
/// trailing bits that do not fill a byte are dropped.
fn decode_base64url(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for b in text.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            _ => 63,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}

fn decode_cursor(
    raw: &Val,
    provider: &str,
    repository: &str,
    hash: &str,
) -> Result<Position, PrQueryError> {
    let raw = match raw.as_str() {
        Some(s)
            if !s.is_empty()
                && s.len() <= 2048
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
        {
            s
        }
        _ => return Err(malformed_cursor()),
    };
    let text = String::from_utf8_lossy(&decode_base64url(raw)).into_owned();
    let payload = Val::parse(&text).ok_or_else(malformed_cursor)?;
    let position = payload.get("position");
    let Some(position @ Val::Obj(_)) = position else {
        return Err(malformed_cursor());
    };
    if payload.get("v") != Some(&Val::Num(CURSOR_VERSION)) {
        return Err(malformed_cursor());
    }
    let offset = match position.get("offset") {
        Some(Val::Num(n)) if is_safe_integer(*n) && *n >= 0.0 && *n < QUERY_PAGE_SIZE => *n,
        _ => return Err(malformed_cursor()),
    };
    let after = match position.get("after") {
        None | Some(Val::Undef) => None,
        Some(Val::Str(s)) if !js_trim(s).is_empty() => Some(s.clone()),
        Some(_) => return Err(malformed_cursor()),
    };
    let same = |k: &str, want: &str| payload.get(k).and_then(Val::as_str) == Some(want);
    if !same("provider", provider) || !same("repository", repository) || !same("filtersHash", hash)
    {
        return Err(PrQueryError::new(
            "invalid-cursor",
            "`cursor` belongs to a different provider, repository or filter set; repeat the original query arguments.",
        ));
    }
    if provider == "ado" {
        if let Some(after) = &after {
            let canonical = after == "0"
                || (after.starts_with(|c: char| ('1'..='9').contains(&c))
                    && after.bytes().all(|b| b.is_ascii_digit()));
            if !canonical || after.parse::<f64>().map_or(true, |n| n > MAX_SAFE_INTEGER) {
                return Err(malformed_cursor());
            }
        }
    }
    Ok(Position { after, offset })
}

// ── provider errors ─────────────────────────────────────────────────────────

pub(crate) fn provider_label(provider: &str) -> &'static str {
    if provider == "github" {
        "GitHub"
    } else {
        "Azure DevOps"
    }
}

/// `statusOf(err)`: the first non-nullish of `status`, `statusCode`,
/// `response.status`, when it is a number.
pub fn status_of(probe: &Val) -> Option<f64> {
    ["status", "statusCode", "responseStatus"]
        .iter()
        .map(|k| probe.get(k))
        .find(|v| probe_present(*v))
        .and_then(probe_number)
}

/// `isRateLimited(err, status)`.
pub fn is_rate_limited(probe: &Val, status: Option<f64>) -> bool {
    if status == Some(429.0) {
        return true;
    }
    if status != Some(403.0) {
        return false;
    }
    let is = |k: &str, v: &str| probe.get(k).and_then(Val::as_str) == Some(v);
    if is("errorKind", "rate-limited")
        || is("kind", "rate-limited")
        || is("rateLimitRemaining", "0")
    {
        return true;
    }
    probe
        .get("message")
        .and_then(Val::as_str)
        .is_some_and(|m| m.to_ascii_lowercase().contains("rate limit"))
}

/// `toPrQueryError(err, provider, context)` for an error that is not already
/// a `PrQueryError`.
pub fn to_pr_query_error(probe: &Val, provider: &str, repository_context: bool) -> PrQueryError {
    let label = provider_label(provider);
    let status = status_of(probe);
    if is_rate_limited(probe, status) {
        return PrQueryError::new(
            "provider-unavailable",
            format!("{label} rate limit reached; try again later."),
        );
    }
    if let Some(s @ (401.0 | 403.0)) = status {
        return PrQueryError::new(
            "auth-failed",
            format!("{label} rejected this server's credentials (HTTP {}).", js_number_string(s)),
        );
    }
    if status == Some(404.0) && repository_context {
        return PrQueryError::new(
            "repository-not-found",
            format!(
                "{label} repository was not found or is not visible to this server's credentials."
            ),
        );
    }
    match status.filter(|s| *s != 0.0 && !s.is_nan()) {
        Some(s) => PrQueryError::new(
            "provider-unavailable",
            format!("{label} request failed (HTTP {}).", js_number_string(s)),
        ),
        None => PrQueryError::new("provider-unavailable", format!("{label} could not be reached.")),
    }
}

/// `toGitHubSearchError(err)`: GraphQL error types first (they arrive with
/// HTTP 200), then HTTP 422, then [`to_pr_query_error`].
pub fn to_github_search_error(probe: &Val) -> PrQueryError {
    if let Some(Val::Arr(types)) = probe.get("errorTypes") {
        if !types.is_empty() {
            let has = |t: &str| types.iter().any(|v| v.as_str() == Some(t));
            if has("RATE_LIMITED") {
                return PrQueryError::new(
                    "provider-unavailable",
                    "GitHub rate limit reached; try again later.",
                );
            }
            if has("FORBIDDEN") {
                return PrQueryError::new(
                    "auth-failed",
                    "GitHub rejected this server's credentials for the search.",
                );
            }
            if has("UNPROCESSABLE") || has("INVALID") || has("INVALID_ARGUMENTS") {
                return PrQueryError::new(
                    "unsupported-filter",
                    "GitHub rejected the search filters.",
                );
            }
            return PrQueryError::new("provider-unavailable", "GitHub search failed.");
        }
    }
    if status_of(probe) == Some(422.0) {
        return PrQueryError::new(
            "unsupported-filter",
            "GitHub rejected the search filters (HTTP 422).",
        );
    }
    to_pr_query_error(probe, "github", false)
}

// ── CI ──────────────────────────────────────────────────────────────────────

/// `summarizeChecks(statuses)`.
pub fn summarize_checks<'a>(statuses: impl IntoIterator<Item = &'a str>) -> Out {
    let (mut success, mut failure, mut pending, mut other) = (0.0, 0.0, 0.0, 0.0);
    let (mut failing, mut is_pending, mut passing) = (false, false, false);
    for status in statuses {
        match status {
            "failure" | "cancelled" => {
                failure += 1.0;
                failing = true;
            }
            "pending" | "running" => {
                pending += 1.0;
                is_pending = true;
            }
            "success" | "warning" => {
                success += 1.0;
                passing = true;
            }
            "skipped" => success += 1.0,
            _ => other += 1.0,
        }
    }
    let state = if failing {
        "failing"
    } else if is_pending {
        "pending"
    } else if passing {
        "passing"
    } else {
        "none"
    };
    Out::obj(vec![
        ("state", Out::str(state)),
        (
            "counts",
            Out::obj(vec![
                ("success", Out::Num(success)),
                ("failure", Out::Num(failure)),
                ("pending", Out::Num(pending)),
                ("other", Out::Num(other)),
            ]),
        ),
    ])
}

/// Mirrors forge's REST check-run mapping for GraphQL rollup contexts.
fn github_rollup_context(context: &Val) -> &'static str {
    let is = |k: &str, v: &str| context.get(k).and_then(Val::as_str) == Some(v);
    let field = |k: &str| context.get(k).and_then(Val::as_str);
    if is("__typename", "StatusContext") {
        return match field("state") {
            Some("SUCCESS") => "success",
            Some("FAILURE" | "ERROR") => "failure",
            Some("PENDING" | "EXPECTED") => "pending",
            _ => "unknown",
        };
    }
    if !is("status", "COMPLETED") {
        return if is("status", "IN_PROGRESS") { "running" } else { "pending" };
    }
    match field("conclusion") {
        Some("SUCCESS" | "NEUTRAL") => "success",
        Some("FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE") => "failure",
        Some("CANCELLED") => "cancelled",
        Some("SKIPPED" | "STALE") => "skipped",
        Some("ACTION_REQUIRED") => "warning",
        _ => "unknown",
    }
}

const FILTER_NOT_A_FUNCTION: &str = "((intermediate value) ?? []).filter is not a function";

fn github_rollup_ci(node: &Val) -> Result<Out, String> {
    let rollup = path(Some(node), &["commits", "nodes", "0", "commit", "statusCheckRollup"]);
    let Some(rollup) = rollup.filter(|r| r.truthy()) else {
        return Ok(summarize_checks([]));
    };
    let contexts = match path(Some(rollup), &["contexts", "nodes"]) {
        None | Some(Val::Null) => Vec::new(),
        Some(Val::Arr(items)) => {
            items.iter().filter(|c| c.truthy()).map(github_rollup_context).collect()
        }
        Some(_) => return Err(FILTER_NOT_A_FUNCTION.to_owned()),
    };
    Ok(summarize_checks(contexts))
}

/// `toPrAuthor(identity)`: the truthy `id`, `login` and `displayName`.
pub fn to_pr_author(identity: Option<&Val>) -> Out {
    let mut entries = Vec::new();
    for key in ["id", "login", "displayName"] {
        if let Some(v) = identity.and_then(|i| i.get(key)).filter(|v| v.truthy()) {
            entries.push((key, Out::Raw(v.clone())));
        }
    }
    Out::obj(entries)
}

fn or_empty(value: Option<&Val>) -> Out {
    match value {
        Some(v) if !v.nullish() => Out::Raw(v.clone()),
        _ => Out::str(""),
    }
}

fn map_github_search_node(node: &Val) -> Result<Out, String> {
    let state = node.get("state").and_then(Val::as_str);
    let lifecycle = if state == Some("MERGED") || node.get("merged").is_some_and(Val::truthy) {
        "merged"
    } else if state == Some("CLOSED") {
        "closed"
    } else {
        "open"
    };
    let author = node.get("author").filter(|a| matches!(a, Val::Obj(_)));
    let mut author_entries = Vec::new();
    for (from, to) in [("id", "id"), ("login", "login"), ("name", "displayName")] {
        if let Some(value) = author.and_then(|a| a.get(from)).filter(|v| v.truthy()) {
            author_entries.push((to, Out::Raw(value.clone())));
        }
    }
    let author = Out::obj(author_entries);
    let mut entries = vec![
        ("id", Out::Raw(node.get("number").cloned().unwrap_or(Val::Undef))),
        ("title", or_empty(node.get("title"))),
        ("url", or_empty(node.get("url"))),
        ("author", author),
        ("lifecycle", Out::str(lifecycle)),
        ("isDraft", Out::Bool(node.get("isDraft") == Some(&Val::Bool(true)))),
        ("sourceBranch", or_empty(node.get("headRefName"))),
        ("targetBranch", or_empty(node.get("baseRefName"))),
        (
            "headSha",
            Out::Raw(
                path(Some(node), &["commits", "nodes", "0", "commit", "oid"])
                    .cloned()
                    .unwrap_or(Val::Undef),
            ),
        ),
    ];
    // A partial rollup cannot establish complete CI counts; coc resolves it
    // from the same head through the paginated adapter.
    let partial = path(
        Some(node),
        &[
            "commits",
            "nodes",
            "0",
            "commit",
            "statusCheckRollup",
            "contexts",
            "pageInfo",
            "hasNextPage",
        ],
    )
    .is_some_and(Val::truthy);
    if !partial {
        entries.push(("ci", github_rollup_ci(node)?));
    }
    Ok(Out::obj(entries))
}

/// The search nodes with a numeric `number`, as candidates. `Err` carries
/// the `TypeError` message the TypeScript threw.
pub fn map_github_search_nodes(nodes: &Val) -> Result<Out, String> {
    let Val::Arr(items) = nodes else {
        return Err("response.search.nodes.filter is not a function".to_owned());
    };
    items
        .iter()
        .filter(|n| matches!(n.get("number"), Some(Val::Num(_))))
        .map(map_github_search_node)
        .collect::<Result<Vec<_>, _>>()
        .map(Out::Arr)
}

/// GitHub returns every review in order. Keep one entry per user: the latest
/// deciding vote, or `no-vote` for users who only commented.
pub fn latest_github_votes(reviewers: &Val) -> Result<Out, String> {
    let Val::Arr(items) = reviewers else {
        return Err("reviewers is not iterable".to_owned());
    };
    let mut by_user: Vec<(Val, Out)> = Vec::new();
    for reviewer in items {
        let Some(identity) = reviewer.get("identity").filter(|i| !i.nullish()) else {
            return Err("Cannot read properties of undefined (reading 'id')".to_owned());
        };
        let field = |k: &str| identity.get(k).cloned().unwrap_or(Val::Undef);
        let key = [field("id"), field("login")]
            .into_iter()
            .find(Val::truthy)
            .unwrap_or_else(|| field("displayName"));
        let existing = by_user.iter().position(|(k, _)| *k == key);
        let vote = reviewer.get("vote").cloned().unwrap_or(Val::Undef);
        if existing.is_some() && vote.as_str() == Some("no-vote") {
            continue;
        }
        if let Some(index) = existing {
            by_user.remove(index);
        }
        let entry = Out::obj(vec![
            ("reviewer", to_pr_author(Some(identity))),
            ("vote", Out::Raw(vote)),
            ("isRequired", Out::Raw(reviewer.get("isRequired").cloned().unwrap_or(Val::Undef))),
        ]);
        by_user.push((key, entry));
    }
    Ok(Out::Arr(by_user.into_iter().map(|(_, v)| v).collect()))
}

// ── Azure DevOps ────────────────────────────────────────────────────────────

fn ado_status_is(status: Option<&Val>, name: &str, code: f64) -> bool {
    match status {
        Some(Val::Str(s)) => s.to_lowercase() == name,
        Some(Val::Num(n)) => *n == code,
        _ => false,
    }
}

fn strip_refs_heads(reference: Option<&Val>) -> Result<Out, String> {
    match reference {
        None | Some(Val::Undef | Val::Null) => Ok(Out::str("")),
        Some(Val::Str(s)) => Ok(Out::str(s.strip_prefix("refs/heads/").unwrap_or(s))),
        Some(_) => Err("(ref ?? \"\").replace is not a function".to_owned()),
    }
}

/// `adoVote(vote)`.
pub fn ado_vote(vote: &Val) -> &'static str {
    match vote {
        Val::Num(n) if *n == 10.0 => "approved",
        Val::Num(n) if *n == 5.0 => "approved-with-suggestions",
        Val::Num(n) if *n == -5.0 => "waiting-for-author",
        Val::Num(n) if *n == -10.0 => "rejected",
        _ => "no-vote",
    }
}

/// `adoMergeability(mergeStatus)`, as forge's ADO adapter maps it.
pub fn ado_mergeability(status: &Val) -> Out {
    let status = Some(status);
    if ado_status_is(status, "conflicts", 2.0) {
        return Out::obj(vec![("state", Out::str("conflicting"))]);
    }
    if ado_status_is(status, "succeeded", 3.0) {
        return Out::obj(vec![("state", Out::str("mergeable"))]);
    }
    if ado_status_is(status, "rejectedbypolicy", 4.0) || ado_status_is(status, "failure", 5.0) {
        return Out::obj(vec![
            ("state", Out::str("blocked")),
            (
                "blockedReason",
                Out::str("Provider policy or merge preview failure requires attention"),
            ),
        ]);
    }
    Out::obj(vec![("state", Out::str("unknown"))])
}

/// `adoCandidate(pr, webRepoUrl)`.
pub fn ado_candidate(pr: &Val, web_repo_url: &str) -> Result<Out, String> {
    let id = pr.get("pullRequestId").cloned().unwrap_or(Val::Undef);
    let id_text = match &id {
        Val::Num(n) => js_number_string(*n),
        other => other.stringify().unwrap_or_else(|| "undefined".to_owned()),
    };
    let created_by = pr.get("createdBy");
    let by = |k: &str| path(created_by, &[k]).cloned().unwrap_or(Val::Undef);
    let author_source = Val::Obj(vec![
        ("id".to_owned(), by("id")),
        ("login".to_owned(), by("uniqueName")),
        ("displayName".to_owned(), by("displayName")),
    ]);
    let status = pr.get("status");
    let lifecycle = if ado_status_is(status, "completed", 3.0) {
        "merged"
    } else if ado_status_is(status, "abandoned", 2.0) {
        "closed"
    } else {
        "open"
    };
    let mut entries = vec![
        ("id", Out::Raw(id)),
        ("title", or_empty(pr.get("title"))),
        ("url", Out::str(&format!("{web_repo_url}/pullrequest/{id_text}"))),
        ("author", to_pr_author(Some(&author_source))),
        ("lifecycle", Out::str(lifecycle)),
        ("isDraft", Out::Bool(pr.get("isDraft") == Some(&Val::Bool(true)))),
        ("sourceBranch", strip_refs_heads(pr.get("sourceRefName"))?),
        ("targetBranch", strip_refs_heads(pr.get("targetRefName"))?),
    ];
    if let Some(sha) = path(pr.get("lastMergeSourceCommit"), &["commitId"]).filter(|v| v.truthy()) {
        entries.push(("headSha", Out::Raw(sha.clone())));
    }
    Ok(Out::obj(entries))
}

/// The pull requests with a numeric `pullRequestId`, as candidates.
pub fn map_ado_pull_requests(prs: &Val, web_repo_url: &str) -> Result<Out, String> {
    let Val::Arr(items) = prs else {
        return Err("prs.filter is not a function".to_owned());
    };
    items
        .iter()
        .filter(|pr| matches!(pr.get("pullRequestId"), Some(Val::Num(_))))
        .map(|pr| ado_candidate(pr, web_repo_url))
        .collect::<Result<Vec<_>, _>>()
        .map(Out::Arr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lenient_base64url_drops_partial_bytes() {
        assert_eq!(decode_base64url("e30"), b"{}");
        assert_eq!(decode_base64url("e30A"), b"{}\0");
        assert_eq!(decode_base64url("A"), b"");
    }

    #[test]
    fn github_logins() {
        assert!(github_login("dependabot[bot]"));
        assert!(github_login(&"a".repeat(39)));
        assert!(!github_login(&"a".repeat(40)));
        assert!(!github_login("-x"));
        assert!(!github_login("[bot]"));
    }
}
