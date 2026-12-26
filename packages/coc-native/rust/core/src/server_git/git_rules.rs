//! The rules of coc's `server/git` that read no repository: hash checks, the
//! name a clone gets, the GitHub repository behind a remote, the prompt for an
//! AI commit message and its clean-up, why a patch cannot be applied, and the
//! auto-pull schedule.

use url::Url;

use super::auto_pull_state::{compute_first_tick_delay_ms, date_parse};
use crate::executors::js_trim_end;
use crate::forge_git::{check_git_argument, check_transport};
use crate::language_servers::runtimes::npath::NodePath;
use crate::ralph::json::Js;
use crate::refusal::{bad_request, missing, Refusal};
use crate::schedules::js_trim;
use crate::shared_git::{is_same_repo_clone, resolve_repo_identity, RepoIdentity};

/// Max diff characters (UTF-16 units) sent to the model; the file list is
/// always sent.
const COMMIT_DIFF_MAX_CHARS: usize = 60_000;
/// Max file rows listed in the prompt.
const COMMIT_FILE_LIST_MAX: usize = 200;

const COMMIT_MESSAGE_STYLE: &str = "\
Write the message in the Conventional Commits format:
- First line: `type(scope): subject` — type is one of feat, fix, refactor, perf, test, docs, build, ci, chore, style, revert; scope is optional and short (e.g. a package or area name).
- The subject is imperative mood (\"add\", not \"added\"), lower case, no trailing period, and the whole first line is at most 72 characters.
- Then one blank line, then a short body (1-4 lines or a few bullets) explaining what changed and why. Wrap body lines at 72 characters.
- Output ONLY the commit message text. No code fences, no quotes, no preamble.";

/// Runs one rule; `op` names it. A refusal answers `{ error }`. An `Err` is a
/// caller mistake.
pub fn run(op: &Js) -> Result<Js, String> {
    let or_refusal = |result: Result<Js, Refusal>| result.unwrap_or_else(Js::from);
    Ok(match text(&op.prop("op")) {
        "hashList" => or_refusal(hash_list(&op.prop("value"), text(&op.prop("field")))),
        "commitHash" => or_refusal(commit_hash(&op.prop("value"), text(&op.prop("field")))),
        "cloneArgs" => {
            let args = clone_args(text(&op.prop("url")), text(&op.prop("dirName")));
            let args = args.map(|args| Js::Arr(args.into_iter().map(Js::Str).collect()));
            or_refusal(args.map_err(bad_request))
        }
        "cloneName" => Js::str(clone_name(text(&op.prop("url")))),
        "githubRemote" => github_remote(text(&op.prop("url"))).unwrap_or(Js::Null),
        "commitPrompt" => commit_prompt(op),
        "cleanMessage" => Js::Str(clean_message(text(&op.prop("raw")))),
        "patchRefusal" => or_refusal(patch_refusal(op)),
        "patchRepoState" => patch_repo_state(&op.prop("repoState")),
        "patchBranch" => or_refusal(patch_branch(&op.prop("branch"))),
        "patchFailure" => or_refusal(patch_failure(&op.prop("result"))),
        "statusFromChar" => {
            Js::str(super::git_reads::status_from_char(&op.prop("char").js_string()))
        }
        "autoPullArm" => auto_pull_arm(op),
        "autoPullStatus" => auto_pull_status(op),
        other => return Err(format!("unknown git rule {other}")),
    })
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

fn is_true(value: &Js) -> bool {
    matches!(value, Js::Bool(true))
}

/// An answer the route sends as it is.
fn response(status: u16, payload: Js) -> Js {
    Js::obj(vec![("status", Js::Num(f64::from(status))), ("payload", payload)])
}

// ---------------------------------------------------------------------------
// Hashes, clone names and remotes
// ---------------------------------------------------------------------------

fn is_git_hash(text: &str) -> bool {
    (4..=40).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The trimmed, non-empty strings of a list, all of them git hashes.
fn hash_list(value: &Js, field: &str) -> Result<Js, Refusal> {
    let items = if let Js::Arr(items) = value { items.as_slice() } else { &[] };
    let hashes: Vec<&str> =
        items.iter().map(|item| js_trim(text(item))).filter(|hash| !hash.is_empty()).collect();
    if hashes.is_empty() {
        return Err(missing(field));
    }
    if !hashes.iter().all(|hash| is_git_hash(hash)) {
        return Err(bad_request("Missing or invalid hash"));
    }
    Ok(Js::obj(vec![("hashes", Js::Arr(hashes.into_iter().map(Js::str).collect()))]))
}

/// A commit's hash as chats are bound to it: lower case.
/// A commit's hash, or the start of one, as Git writes it.
pub fn is_commit_hash(hash: &str) -> bool {
    is_git_hash(hash) && !hash.bytes().any(|b| b.is_ascii_uppercase())
}

fn commit_hash(value: &Js, field: &str) -> Result<Js, Refusal> {
    if !is_commit_hash(text(value)) {
        return Err(bad_request(format!("Missing or invalid field: {field}")));
    }
    Ok(Js::Null)
}

/// The arguments of a `git clone` of `url` into `dir_name`; blank: the name
/// git derives from the URL.
pub fn clone_args(url: &str, dir_name: &str) -> Result<Vec<String>, String> {
    let (url, dir_name) = (js_trim(url), js_trim(dir_name));
    check_git_argument("The repository URL", url)?;
    check_transport("The repository URL", url)?;
    let mut args = vec!["clone".to_owned(), "--".to_owned(), url.to_owned()];
    args.extend(Some(dir_name.to_owned()).filter(|name| !name.is_empty()));
    Ok(args)
}

/// The folder name git derives from a clone URL.
pub fn clone_name(url: &str) -> &str {
    let url = js_trim(url);
    // A query or fragment ends at a line break, so only one on the last line goes.
    let last_line = url.rfind(['\n', '\r', '\u{2028}', '\u{2029}']).map_or(0, |at| at + 1);
    let end = url[last_line..].find(['?', '#']).map_or(url.len(), |at| last_line + at);
    let path = url[..end].trim_end_matches(['/', '\\']);
    let name = path.rsplit(['/', '\\', ':']).next().unwrap_or("");
    name.strip_suffix(".git").unwrap_or(name)
}

fn strip_git_suffix(name: &str) -> &str {
    match name.len().checked_sub(4).and_then(|at| name.split_at_checked(at)) {
        Some((stem, suffix)) if suffix.eq_ignore_ascii_case(".git") => stem,
        _ => name,
    }
}

/// `owner`, `repo` and web `url` of a github.com remote.
fn github_remote(remote: &str) -> Option<Js> {
    const HOST: &str = "github.com";
    let remote = js_trim(remote);
    let remote = remote.strip_prefix("git+").unwrap_or(remote);
    let (owner, repo) = if let Some((host, owner, repo)) = scp_remote(remote) {
        if host.to_lowercase() != HOST {
            return None;
        }
        (owner.to_owned(), repo.to_owned())
    } else {
        let url = Url::parse(remote).ok()?;
        if url.host_str()?.to_lowercase() != HOST || url.port().is_some() {
            return None;
        }
        let mut parts = url.path().trim_start_matches('/').split('/');
        (parts.next()?.to_owned(), parts.next()?.to_owned())
    };
    let (owner, repo) = (js_trim(&owner), strip_git_suffix(js_trim(&repo)));
    if owner.is_empty() || repo.is_empty() || repo.contains('/') {
        return None;
    }
    Some(Js::obj(vec![
        ("owner", Js::str(owner)),
        ("repo", Js::str(repo)),
        ("url", Js::Str(format!("https://{HOST}/{owner}/{repo}"))),
    ]))
}

/// `git@host:owner/repo` as its three parts.
fn scp_remote(remote: &str) -> Option<(&str, &str, &str)> {
    let rest = remote.get(..4).filter(|user| user.eq_ignore_ascii_case("git@"))?;
    let (host, path) = remote[rest.len()..].split_once(':')?;
    let (owner, repo) = path.split_once('/')?;
    let broken = repo.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    (!host.is_empty() && !owner.is_empty() && !repo.is_empty() && !broken)
        .then_some((host, owner, repo))
}

// ---------------------------------------------------------------------------
// AI commit messages
// ---------------------------------------------------------------------------

/// The prompt that asks for a commit message for `context`: the file list,
/// and as much of the diff as fits.
fn commit_prompt(op: &Js) -> Js {
    let context = op.prop("context");
    let (root, files) = (op.prop("repoRoot"), context.prop("files"));
    let paths = NodePath::new(is_true(&op.prop("windows")), "");
    let files = if let Js::Arr(files) = &files { files.as_slice() } else { &[] };

    let mut lines = vec![
        "You write git commit messages.".to_owned(),
        String::new(),
        COMMIT_MESSAGE_STYLE.to_owned(),
        String::new(),
        format!(
            "The commit will include {} — {} file(s):",
            if text(&context.prop("mode")) == "staged" {
                "only the staged changes"
            } else {
                "all working-tree changes (including untracked files)"
            },
            files.len()
        ),
    ];
    for file in files.iter().take(COMMIT_FILE_LIST_MAX) {
        let path = file.prop("filePath").js_string();
        let path = if paths.is_absolute(&path) { paths.relative(text(&root), &path) } else { path };
        lines.push(format!(
            "- {} {}{}",
            file.prop("status").js_string(),
            path.replace(paths.sep(), "/"),
            if text(&file.prop("stage")) == "untracked" { " (new, untracked)" } else { "" }
        ));
    }
    if files.len() > COMMIT_FILE_LIST_MAX {
        lines.push(format!("- … and {} more files", files.len() - COMMIT_FILE_LIST_MAX));
    }
    let diff = context.prop("diff");
    let units: Vec<u16> = text(&diff).encode_utf16().collect();
    let shown = if units.len() > COMMIT_DIFF_MAX_CHARS {
        format!(
            "{}\n[diff truncated: showing the first {COMMIT_DIFF_MAX_CHARS} of {} characters; use the file list for the rest]",
            js_trim_end(&String::from_utf16_lossy(&units[..COMMIT_DIFF_MAX_CHARS])),
            units.len()
        )
    } else {
        js_trim_end(text(&diff)).to_owned()
    };
    lines.extend(["", "Diff:", "<diff>", &shown, "</diff>"].map(str::to_owned));
    Js::Str(lines.join("\n"))
}

/// The model's answer as a commit message: no code fence, one blank line
/// after the subject, no longer gaps.
fn clean_message(raw: &str) -> String {
    let raw = raw.replace("\r\n", "\n");
    let mut message = js_trim(&raw);
    if let Some((_, inner)) = message.strip_prefix("```").and_then(|rest| rest.split_once('\n')) {
        if let Some(inner) = inner.strip_suffix("\n```") {
            message = js_trim(inner);
        }
    }
    let (subject, body) = message.split_once('\n').unwrap_or((message, ""));
    let mut joined = String::new();
    let mut breaks = 0;
    for (at, line) in body.split('\n').map(js_trim_end).enumerate() {
        breaks += usize::from(at > 0);
        if !line.is_empty() {
            joined.push_str(&"\n".repeat(breaks.min(2)));
            joined.push_str(line);
            breaks = 0;
        }
    }
    let (subject, body) = (js_trim(subject), js_trim(&joined));
    if body.is_empty() {
        subject.to_owned()
    } else {
        format!("{subject}\n\n{body}")
    }
}

// ---------------------------------------------------------------------------
// Patch transfer
// ---------------------------------------------------------------------------

/// The repository an (untrusted) request says its patch comes from: its
/// origin, else its name.
fn patch_source(body: &Js) -> Option<RepoIdentity> {
    let (origin, name) = (body.prop("normalizedSourceRemoteUrl"), body.prop("sourceRepoName"));
    let (origin, name) = (js_trim(text(&origin)), js_trim(text(&name)));
    if !origin.is_empty() {
        return Some(resolve_repo_identity(Some(origin), None, None));
    }
    (!name.is_empty()).then(|| resolve_repo_identity(None, Some(name), None))
}

/// Why a patch cannot go to the workspace `name`: a bad request, or a source
/// that is not a clone of `target`. Null when it can. Without a `target` only
/// the request is checked.
fn patch_refusal(op: &Js) -> Result<Js, Refusal> {
    let body = op.prop("body");
    let patch = body.prop("patch");
    if text(&patch.prop("format")) != "format-patch"
        || js_trim(text(&patch.prop("body"))).is_empty()
    {
        return Err(bad_request("Missing or invalid format-patch payload"));
    }
    let mismatch = |message: String, repos: Vec<(&str, Js)>| {
        let mut payload = vec![("error", Js::Str(message)), ("code", Js::str("repo-mismatch"))];
        payload.extend(repos.into_iter().filter(|(_, repo)| repo.truthy()));
        Ok(response(400, Js::obj(payload)))
    };
    let Some(source) = patch_source(&body) else {
        return mismatch(
            "Patch request does not identify its source repository, so it cannot be verified as a clone of the target.".into(),
            Vec::new(),
        );
    };
    let target = op.prop("target");
    if target.is_nullish() {
        return Ok(Js::Null);
    }
    let target = RepoIdentity {
        normalized_origin: Some(target.prop("normalizedOrigin"))
            .filter(Js::truthy)
            .map(|origin| origin.js_string()),
        repo_name: text(&target.prop("repoName")).to_owned(),
    };
    if is_same_repo_clone(&source, &target) {
        return Ok(Js::Null);
    }
    let label = |repo: RepoIdentity| Js::Str(repo.normalized_origin.unwrap_or(repo.repo_name));
    mismatch(
        format!(
            "Target workspace \"{}\" is not a clone of the source repository",
            op.prop("name").js_string()
        ),
        vec![("sourceRepo", label(source)), ("targetRepo", label(target))],
    )
}

/// The 409 for a target with a git operation in progress, or null.
fn patch_repo_state(state: &Js) -> Js {
    let (operation, git_operation) = (state.prop("operation"), state.prop("gitOperation"));
    if text(&operation) == "none" {
        return Js::Null;
    }
    let shown = if git_operation.is_nullish() { &operation } else { &git_operation };
    let error =
        format!("Target workspace already has a {} operation in progress", shown.js_string());
    response(
        409,
        Js::obj(vec![
            ("error", Js::Str(error)),
            ("operation", operation),
            ("gitOperation", git_operation),
            ("conflictFiles", state.prop("conflictFiles")),
        ]),
    )
}

/// The 409 for a target on a detached HEAD, or null for a branch.
fn patch_branch(branch: &Js) -> Result<Js, Refusal> {
    if branch.is_nullish() {
        return Err(bad_request("Target workspace is not a usable git repository"));
    }
    if !branch.prop("isDetached").truthy() {
        return Ok(Js::Null);
    }
    Ok(response(
        409,
        Js::obj(vec![
            ("error", Js::str("Target workspace is in detached HEAD state")),
            ("targetBranch", Js::Null),
            ("detachedHash", branch.prop("detachedHash")),
        ]),
    ))
}

/// The answer for a patch git did not apply: a 409 for local changes or
/// conflicts, else a refusal.
fn patch_failure(result: &Js) -> Result<Js, Refusal> {
    let message = result.prop("message");
    let mut payload = vec![("error", message.clone())];
    let stashed = ("stashed", Js::Bool(is_true(&result.prop("stashed"))));
    if result.prop("dirty").truthy() {
        payload.extend([("dirty", Js::Bool(true)), stashed]);
    } else if result.prop("conflicts").truthy() {
        payload.extend([
            ("conflicts", Js::Bool(true)),
            stashed,
            ("gitState", result.prop("gitState")),
            ("appliedCount", result.prop("appliedCount")),
        ]);
    } else {
        return Err(bad_request(format!("Patch apply failed: {}", message.js_string())));
    }
    Ok(response(409, Js::obj(payload)))
}

// ---------------------------------------------------------------------------
// Auto-pull schedule
// ---------------------------------------------------------------------------

/// A preference's interval when it is a positive whole number of minutes.
fn interval_minutes(preference: &Js) -> Option<f64> {
    match preference.prop("intervalMinutes") {
        Js::Num(n) if n > 0.0 && n.is_finite() && n.fract() == 0.0 => Some(n),
        _ => None,
    }
}

/// What to do with a repo's timer, armed at `armed` minutes: `clear` it,
/// `keep` it, or `arm` a new one. `overdue` when the first tick is the short
/// one after a restart, which is staggered against the other repos'.
fn auto_pull_arm(op: &Js) -> Js {
    let preference = op.prop("preference");
    let interval = interval_minutes(&preference).filter(|_| is_true(&preference.prop("enabled")));
    let Some(interval) = interval else {
        return Js::str("clear");
    };
    if matches!(op.prop("armed"), Js::Num(armed) if armed == interval) {
        return Js::str("keep");
    }
    let (now, last) = (op.prop("now").to_number(), op.prop("lastRunAt"));
    let last = if let Js::Str(last) = &last { Some(last.as_str()) } else { None };
    let last_ms = last.map_or(f64::NAN, date_parse);
    let overdue = last_ms.is_finite() && (last_ms > now || last_ms + interval * 60_000.0 <= now);
    let stagger = op.prop("staggerIndex").to_number();
    let delay = compute_first_tick_delay_ms(last, interval, now, Some(stagger));
    Js::obj(vec![(
        "arm",
        Js::obj(vec![
            ("intervalMinutes", Js::Num(interval)),
            ("delayMs", Js::Num(delay)),
            ("overdue", Js::Bool(overdue)),
        ]),
    )])
}

/// A repo's schedule and last run, as clients see them.
fn auto_pull_status(op: &Js) -> Js {
    let (preference, state) = (op.prop("preference"), op.prop("state"));
    let interval = interval_minutes(&preference);
    let enabled = is_true(&preference.prop("enabled")) && interval.is_some();
    let entries = vec![
        ("enabled", Js::Bool(enabled)),
        ("intervalMinutes", interval.map_or(Js::Undef, Js::Num)),
        ("nextRunAt", op.prop("nextRunAt")),
        ("lastRunAt", state.prop("lastRunAt")),
        ("outcome", state.prop("outcome")),
        ("message", state.prop("message")),
    ];
    Js::obj(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_diff_cut_inside_a_character_stays_text() {
        let diff = format!("a{}", "😀".repeat(COMMIT_DIFF_MAX_CHARS));
        let context = Js::obj(vec![("files", Js::Arr(vec![])), ("diff", Js::Str(diff))]);
        let prompt = commit_prompt(&Js::obj(vec![("context", context)])).js_string();
        assert!(prompt.contains("😀\u{fffd}\n[diff truncated"));
    }
}
