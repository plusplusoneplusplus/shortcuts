//! What coc's pull request reads and repo file actions decide: how long a read
//! stays cached, which pull requests a list page holds, what status a provider
//! failure answers, whether a pull request may be merged, and which spans may
//! be replaced. coc keeps the provider calls, the caches and the requests.

use url::Url;

use crate::forge_utils::js_trim;
use crate::providers::factory::{parse_ado_remote, parse_github_remote};
use crate::ralph::json::Js;
use crate::sandbox_lifecycle::base_ref_error;
use crate::shared_git::pull_requests::parse_url;

/// How long past its expiry a cached read may still be served while it
/// refreshes.
const STALE_SERVE_MS: f64 = 60.0 * 60.0 * 1000.0;
/// Detail of a merged or closed pull request, and checks that all passed.
const SETTLED_TTL_MS: f64 = 10.0 * 60.0 * 1000.0;
/// What is still moving on an open or draft pull request. It stays under the
/// dashboard row's 60 s timer: an entry stored just after the timer fired must
/// be expired by the next one.
const OPEN_TTL_MS: f64 = 45.0 * 1000.0;
/// Finished checks with a failure: a rerun starts without a new commit.
const FAILED_CHECKS_TTL_MS: f64 = 3.0 * 60.0 * 1000.0;

/// Runs one operation; `op` names it. An error is the message to throw.
pub fn run(op: &Js) -> Result<Js, String> {
    Ok(match string(&op.prop("op")).as_str() {
        "cacheRead" => Js::str(cache_read(op)),
        "detailLifetime" => detail_lifetime(&op.prop("status")),
        "checksLifetime" => checks_lifetime(&op.prop("status"), &op.prop("checks")),
        "listPage" => list_page(op),
        "errorStatus" => Js::opt_num(error_status(op)),
        "missingCommit" => Js::Bool(missing_commit(&string(&op.prop("message")))),
        "mergeRefusal" => Js::opt_str(merge_refusal(op).as_deref()),
        "viewerIsAuthor" => viewer_is_author(&op.prop("viewer"), &op.prop("author")),
        "checksSnapshot" => checks_snapshot(&op.prop("first"), &op.prop("current")),
        "patchSource" => patch_source(op)?,
        "replaceProblem" => Js::opt_str(replace_problem(op).as_deref()),
        "replaceErrorKind" => replace_error_kind(op),
        "explorerChange" => explorer_change(op),
        "worktreeRequest" => worktree_request(&op.prop("request")),
        other => return Err(format!("unknown repo operation {other}")),
    })
}

/// The opt-in `worktree` field of a launch: `{ value }` with the request, `{}`
/// when omitted or `enabled: false`, or `{ error }`, a client-facing message.
pub fn worktree_request(raw: &Js) -> Js {
    let error = |message: String| Js::obj(vec![("error", Js::Str(message))]);
    let request = |base_ref: Option<&str>| {
        let value = Js::obj(vec![("enabled", true.into()), ("baseRef", Js::opt_str(base_ref))]);
        Js::obj(vec![("value", value)])
    };
    if raw.is_nullish() {
        return Js::obj(vec![]);
    }
    if !matches!(raw, Js::Obj(_)) {
        return error("worktree must be an object".into());
    }
    match raw.prop("enabled") {
        Js::Bool(true) => {}
        Js::Bool(false) => return Js::obj(vec![]),
        _ => return error("worktree.enabled must be a boolean".into()),
    }
    match raw.prop("baseRef") {
        Js::Undef | Js::Null => request(None),
        Js::Str(text) => {
            let base_ref = js_trim(&text);
            let units: Vec<u16> = base_ref.encode_utf16().collect();
            match base_ref_error(&units) {
                Some(problem) => error(format!("worktree.{problem}")),
                // An empty base ref means the current HEAD.
                None => request(Some(base_ref).filter(|text| !text.is_empty())),
            }
        }
        _ => error("worktree.baseRef must be a string".into()),
    }
}

fn string(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

fn is(value: &Js, texts: &[&str]) -> bool {
    matches!(value, Js::Str(text) if texts.contains(&text.as_str()))
}

/// `hit` answers from the entry, `stale` answers from it and refreshes behind
/// the reader, `expired` waits for the provider but keeps the entry for a
/// failed read, `miss` has nothing to keep.
fn cache_read(op: &Js) -> &'static str {
    let (entry, tag) = (op.prop("entry"), op.prop("tag"));
    if op.prop("force").truthy() || entry.is_nullish() {
        return "miss";
    }
    if !tag.is_nullish() && !entry.prop("tag").strict_eq(&tag) {
        return "miss";
    }
    let age = op.prop("now").to_number() - entry.prop("expiresAt").to_number();
    if age < 0.0 {
        "hit"
    } else if age < STALE_SERVE_MS && !matches!(entry.prop("serveStale"), Js::Bool(false)) {
        "stale"
    } else {
        "expired"
    }
}

fn lifetime(ttl_ms: f64) -> Js {
    Js::obj(vec![("ttlMs", Js::Num(ttl_ms))])
}

/// Readers of a moving target wait for the provider once the entry expires.
fn moving() -> Js {
    Js::obj(vec![("ttlMs", Js::Num(OPEN_TTL_MS)), ("serveStale", Js::Bool(false))])
}

fn settled(status: &Js) -> bool {
    is(status, &["merged", "closed"])
}

fn detail_lifetime(status: &Js) -> Js {
    if settled(status) {
        lifetime(SETTLED_TTL_MS)
    } else {
        moving()
    }
}

/// Checks of an open or draft pull request stay current for a minute-ish while
/// any is unfinished (or none are listed), 3 minutes with a failure, else as
/// long as the head commit stays the same.
fn checks_lifetime(status: &Js, checks: &Js) -> Js {
    let checks = items(checks);
    if settled(status) {
        lifetime(SETTLED_TTL_MS)
    } else if checks.is_empty()
        || checks.iter().any(|check| is(check, &["pending", "running", "unknown"]))
    {
        moving()
    } else if checks.iter().any(|check| is(check, &["failure"])) {
        lifetime(FAILED_CHECKS_TTL_MS)
    } else {
        lifetime(SETTLED_TTL_MS)
    }
}

/// The places in the sorted list that one page shows. The filters apply to the
/// page, so a filtered page can be shorter than `top`.
fn list_page(op: &Js) -> Js {
    let prs = op.prop("prs");
    let prs = items(&prs);
    let number = |key: &str, default: f64| match op.prop(key) {
        value if value.is_nullish() => default,
        value => value.to_number(),
    };
    let (skip, top) = (number("skip", 0.0), number("top", 25.0).min(100.0));
    // `Array.prototype.slice` bounds: negative counts from the end.
    let at = |index: f64| {
        let length = prs.len() as f64;
        let index = if index.is_nan() { 0.0 } else { index.trunc() };
        (if index < 0.0 { (length + index).max(0.0) } else { index.min(length) }) as usize
    };
    let (start, end) = (at(skip), at(skip + top));
    let contains = |value: Js, filter: &Js| match value {
        Js::Str(text) => text.to_lowercase().contains(&string(filter).to_lowercase()),
        _ => false,
    };
    let (author, search) = (op.prop("author"), op.prop("search"));
    let shown = |pr: &Js| {
        (!author.truthy()
            || contains(pr.prop("authorName"), &author)
            || contains(pr.prop("authorId"), &author))
            && (!search.truthy() || contains(pr.prop("title"), &search))
    };
    let page = (start..end.max(start)).filter(|&index| shown(&prs[index]));
    Js::Arr(page.map(|index| Js::Num(index as f64)).collect())
}

/// An authentication or authorization failure, by the error's code or, for any
/// other error, its text.
fn is_auth_error(op: &Js) -> bool {
    if let Js::Str(code) = op.prop("authCode") {
        return matches!(
            code.as_str(),
            "LoginRequired"
                | "InteractionRequired"
                | "AccountMismatch"
                | "TokenExpired"
                | "RefreshDisabled"
                | "AccessDenied"
        );
    }
    let message = string(&op.prop("message")).to_lowercase();
    op.prop("isError").truthy()
        && ["401", "403", "unauthorized", "forbidden"].iter().any(|text| message.contains(text))
}

/// The status a provider failure answers; `None` passes the error on. A read
/// names only sign-in failures; a write also names a failed precondition (409),
/// a refused request (400) and a missing target (404).
fn error_status(op: &Js) -> Option<f64> {
    if op.prop("write").truthy() {
        if op.prop("precondition").truthy() {
            return Some(409.0);
        }
        match op.prop("status") {
            Js::Num(404.0) => return Some(404.0),
            Js::Num(400.0) | Js::Num(422.0) => return Some(400.0),
            Js::Num(409.0) => return Some(409.0),
            _ => {}
        }
    }
    is_auth_error(op).then_some(401.0)
}

/// Whether git failed because the clone does not hold a commit.
fn missing_commit(message: &str) -> bool {
    let message = message.to_lowercase();
    [
        "bad object",
        "unknown revision",
        "ambiguous argument",
        "invalid object",
        "needed a single revision",
        "not a valid object name",
    ]
    .iter()
    .any(|text| message.contains(text))
}

/// Why the pull request can't be merged now, read from its fresh detail.
fn merge_refusal(op: &Js) -> Option<String> {
    let (pr, expected) = (op.prop("pr"), op.prop("expectedHeadSha"));
    let (status, head) = (pr.prop("status"), pr.prop("headSha"));
    let reason = if is(&status, &["draft"]) || pr.prop("isDraft").truthy() {
        "is a draft".to_string()
    } else if !is(&status, &["open"]) {
        format!("is {}, not open", status.js_string())
    } else if is(&pr.prop("mergeState"), &["conflicting"]) {
        "has merge conflicts".to_string()
    } else if expected.truthy() && head.truthy() && !expected.strict_eq(&head) {
        format!("head moved to {}", head.js_string())
    } else {
        return None;
    };
    Some(format!("Pull request {} {reason}", op.prop("prId").js_string()))
}

/// Compared by login when both sides have one, else by id; null when neither
/// can be compared.
fn viewer_is_author(viewer: &Js, author: &Js) -> Js {
    for key in ["login", "id"] {
        let (viewer, author) = (viewer.prop(key), author.prop(key));
        if viewer.truthy() && author.truthy() {
            let (viewer, author) = (viewer.js_string(), author.js_string());
            return Js::Bool(viewer.to_lowercase() == author.to_lowercase());
        }
    }
    Js::Null
}

/// One pull request with the state its checks were read for, from its detail
/// before and after the checks. When the head or base moved in between, the
/// checks belong to another commit: `stable` is false and no merge state is
/// claimed.
fn checks_snapshot(first: &Js, current: &Js) -> Js {
    let same = |key: &str| current.prop(key).strict_eq(&first.prop(key));
    let stable = same("headSha") && same("baseSha");
    let trimmed = |key: &str| match current.prop(key) {
        Js::Str(text) if !js_trim(&text).is_empty() => Some(js_trim(&text).to_string()),
        _ => None,
    };
    let url = string(&current.prop("url"));
    let mut snapshot =
        vec![("prStatus", current.prop("status")), ("prNumber", current.prop("number"))];
    if !url.is_empty() {
        snapshot.push(("prUrl", Js::str(url.as_str())));
    }
    let auto_merge = current.prop("autoMerge");
    if auto_merge != Js::Undef {
        snapshot.push(("autoMerge", auto_merge));
    }
    if let Some(head_ref) = trimmed("sourceBranch") {
        snapshot.push(("headRef", Js::Str(head_ref)));
    }
    let head_sha = trimmed("headSha");
    if let Some(head_sha) = &head_sha {
        snapshot.push(("headSha", Js::str(head_sha.as_str())));
    }
    snapshot.push(("baseSha", current.prop("baseSha")));
    snapshot.push(("baseRef", current.prop("targetBranch")));
    if let Some(pr) = parse_url(&url) {
        let key = Js::Arr(vec![
            Js::str(pr.provider),
            Js::str(pr.host),
            Js::str(pr.repo_path.to_lowercase()),
            Js::Num(pr.number),
        ]);
        snapshot.push(("prKey", Js::opt_str(key.stringify().as_deref())));
    }
    let unknown = || Js::obj(vec![("state", Js::str("unknown"))]);
    snapshot.push(("mergeability", if stable { current.prop("mergeability") } else { unknown() }));
    if let Some(head_sha) = head_sha.filter(|_| stable) {
        snapshot.push(("checksHeadSha", Js::Str(head_sha)));
    }
    Js::obj(vec![("stable", Js::Bool(stable)), ("snapshot", Js::obj(snapshot))])
}

/// Who a pull request's stored patch belongs to: the provider, its host and the
/// repository there.
fn patch_source(op: &Js) -> Result<Js, String> {
    let remote = string(&op.prop("remoteUrl"));
    let source = |provider: &str, host: String, repository: String| {
        Js::obj(vec![
            ("provider", Js::str(provider)),
            ("host", Js::Str(host)),
            ("repository", Js::Str(repository)),
            ("sourceId", Js::Str(op.prop("prId").js_string())),
        ])
    };
    if let Some(github) = parse_github_remote(&remote) {
        let repository = format!("github:{}/{}", github.owner, github.repo);
        return Ok(source("github", "github.com".into(), repository));
    }
    let ado =
        parse_ado_remote(&remote).ok_or("Cannot resolve pull request patch provider identity")?;
    let configured = op.prop("adoOrgUrl");
    let org = if configured.is_nullish() { ado.org_url } else { configured.js_string() };
    let org = Url::parse(&org).map_err(|_| "Invalid URL")?;
    let host = match (org.host_str(), org.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (host, _) => host.unwrap_or_default().to_string(),
    };
    let path = org.path().trim_end_matches('/');
    Ok(source("ado", host, format!("ado:{path}/{}/{}", ado.project, ado.repo)))
}

/// What is wrong with a replace request's spans. Strict on purpose: this writes
/// to disk, and a malformed target would otherwise reach the engine and be
/// reported as a stale file rather than as the client bug it is.
fn replace_problem(op: &Js) -> Option<String> {
    if !op.prop("query").truthy() {
        return Some("Missing required field: query".into());
    }
    items(&op.prop("files")).iter().find_map(|file| {
        let (path, lines) = (string(&file.prop("path")), file.prop("lines"));
        if path.is_empty() {
            return Some("Each file needs a non-empty \"path\"".into());
        }
        if ['/', '\\'].iter().any(|separator| path.split(*separator).any(|part| part == "..")) {
            return Some("Invalid path: directory traversal not allowed".into());
        }
        if items(&lines).is_empty() {
            return Some(format!("File \"{path}\" needs at least one target"));
        }
        items(&lines)
            .iter()
            .any(|line| line.to_number() < 1.0)
            .then(|| "Each target needs a one-based \"line\"".into())
    })
}

/// `invalid` for the caller's mistake (a bad query, an escaping path),
/// `not-found` for a missing repo or file, null for anything else.
fn replace_error_kind(op: &Js) -> Js {
    let message = string(&op.prop("message")).to_ascii_lowercase();
    if is(&op.prop("code"), &["InvalidArg"]) || message.contains("path traversal") {
        Js::str("invalid")
    } else if message.contains("not found") {
        Js::str("not-found")
    } else {
        Js::Null
    }
}

/// The directories of changed paths, each once.
pub fn changed_dirs(paths: &[String]) -> Vec<String> {
    let mut dirs: Vec<String> = Vec::new();
    for path in paths {
        let path = path.replace('\\', "/");
        let dir = path.trim_end_matches('/').rsplit_once('/').map_or("", |(dir, _)| dir);
        if !dirs.iter().any(|known| known == dir) {
            dirs.push(dir.to_string());
        }
    }
    dirs
}

/// The folders whose listings a watch batch changed (`""` is the root), or
/// `rescan` when the watcher cannot say which.
fn explorer_change(op: &Js) -> Js {
    let rescan = op.prop("rescan").truthy();
    let paths: Vec<String> = items(&op.prop("paths")).iter().map(string).collect();
    let dirs = if rescan { vec![] } else { changed_dirs(&paths) };
    Js::obj(vec![
        ("dirs", Js::Arr(dirs.into_iter().map(Js::Str).collect())),
        ("rescan", Js::Bool(rescan)),
    ])
}
