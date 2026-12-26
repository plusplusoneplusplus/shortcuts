//! forge's `src/git` logic: parsing of git command output, push failure
//! cleanup and commit hash checks, plus the branch service
//! ([`branch_service`]), its host/WSL command routing ([`transport`]) and the
//! `safe.directory` entry ([`safe_directory`]), the working-tree and range
//! services ([`services`]) and the local patch loaders ([`local_patch`]).

pub mod branch_service;
pub mod local_patch;
pub mod ops_store;
pub mod pull_request;
pub mod repo;
pub mod safe_directory;
pub mod services;
mod submodules;
pub mod transport;

use std::sync::LazyLock;

use regress::Regex;

use crate::forge_utils::{is_js_whitespace, js_trim};

fn re(pattern: &str) -> Regex {
    re_flags(pattern, "")
}

fn re_flags(pattern: &str, flags: &str) -> Regex {
    Regex::with_flags(pattern, flags).expect("valid forge git regex")
}

/// Refuse a Git address, remote or branch that git would read as an option.
pub fn check_git_argument(name: &str, value: &str) -> Result<(), String> {
    if js_trim(value).starts_with('-') {
        return Err(format!("{name} must not start with \"-\""));
    }
    Ok(())
}

/// Refuse an empty ref or branch name, and one that git would read as an
/// option. `kind` names the value: "branch name", "merge source", "commit".
pub fn check_ref(kind: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("A {kind} can't be empty"));
    }
    if value.starts_with('-') {
        return Err(format!("A {kind} can't start with -"));
    }
    Ok(())
}

/// A commit: a hex id or a ref that passes [`check_ref`].
pub fn check_commit(value: &str) -> Result<(), String> {
    if is_valid_commit_hash(value) {
        return Ok(());
    }
    if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("A commit can't contain spaces, line breaks or control characters".to_owned());
    }
    check_ref("commit", value)
}

/// A commit id as text for a prompt: 4 to 40 hex digits and nothing else.
pub fn check_commit_id(value: &str) -> Result<(), String> {
    match is_valid_commit_hash(value) {
        true => Ok(()),
        false => Err("A commit id must be 4 to 40 hex digits".to_owned()),
    }
}

/// A remote must be one the repo has; the name then can't be an option.
pub fn check_remote(known: &[String], value: &str) -> Result<(), String> {
    check_ref("remote name", value)?;
    if known.iter().any(|remote| remote == value) {
        return Ok(());
    }
    Err(format!("The remote name {value} is not a remote of this repository"))
}

/// A clone URL that is not an option and not a transport that runs a program.
pub fn check_clone_url(value: &str) -> Result<(), String> {
    let value = js_trim(value);
    if value.starts_with('-') {
        return Err("A clone URL can't start with -".to_owned());
    }
    let lower = value.to_ascii_lowercase();
    if lower.starts_with("ext::") || lower.starts_with("fd::") {
        return Err("A clone URL can't use the ext:: or fd:: transport".to_owned());
    }
    Ok(())
}

/// `git version` output to `[major, minor]`: the first `digits.digits` in it.
pub fn parse_git_version(text: &str) -> Option<[f64; 2]> {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"(\d+)\.(\d+)"));
    let found = VERSION.find(text)?;
    let number = |n: usize| {
        let range = found.group(n).expect("both groups match");
        text[range].parse::<f64>().expect("ascii digits")
    };
    Some([number(1), number(2)])
}

/// A failed `merge-tree --write-tree` with nothing after `failed:` is a conflict.
pub fn is_merge_tree_conflict(message: &str) -> bool {
    message.trim_end_matches(is_js_whitespace).ends_with("failed:")
}

static PUSH_NOISE: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"^remote:\s*$",
        r"~^remote:\s*Create a pull request for .* by visiting:?\s*$",
        r"~^remote:\s*To create a merge request for ",
        r"^remote:\s*https?://\S+\s*$",
        r"~^remote:\s*(Resolving deltas|Analyzing objects|Storing packfile|Storing index|Counting objects|Compressing objects|Total \d+|Powered by)\b",
        r"^(Enumerating objects|Counting objects|Delta compression|Compressing objects|Writing objects|Total \d+)\b",
        r"^To \S+\s*$",
        r"^\*\s+\[new (branch|tag)\]",
        r"^[0-9a-f]{7,}\.\.[0-9a-f]{7,}\s+\S+\s+->\s+\S+$",
        r"^branch '.*' set up to track ",
    ]
    .iter()
    .map(|pattern| match pattern.strip_prefix('~') {
        Some(body) => re_flags(body, "i"),
        None => re(pattern),
    })
    .collect()
});

/// Split on `\r?\n` like JS `split(/\r?\n/)`.
fn split_lines(text: &str) -> Vec<&str> {
    let mut parts: Vec<&str> = text.split('\n').collect();
    let last = parts.len() - 1;
    for part in parts.iter_mut().take(last) {
        if let Some(stripped) = part.strip_suffix('\r') {
            *part = stripped;
        }
    }
    parts
}

/// The failure text of a `git push` with success noise removed.
pub fn push_failure_detail(text: &str) -> String {
    let kept: Vec<&str> = split_lines(text)
        .into_iter()
        .filter(|line| {
            let trimmed = js_trim(line);
            !PUSH_NOISE.iter().any(|noise| noise.find(trimmed).is_some())
        })
        .collect();
    js_trim(&kept.join("\n")).to_string()
}

/// True when `git push` reported nothing to push (a whole line, any line).
pub fn is_push_up_to_date(text: &str) -> bool {
    // JS `m` flag: `\n`, `\r`, U+2028 and U+2029 all end a line.
    text.split(['\n', '\r', '\u{2028}', '\u{2029}']).any(|line| {
        line.strip_prefix("Everything up-to-date")
            .is_some_and(|rest| rest.chars().all(is_js_whitespace))
    })
}

/// The branch name from `ls-remote --symref origin HEAD` output.
pub fn parse_symref_default_branch(output: &str) -> Option<String> {
    static SYMREF: LazyLock<Regex> =
        LazyLock::new(|| re_flags(r"^ref:\s+refs/heads/(\S+)\s+HEAD", "m"));
    let found = SYMREF.find(output)?;
    Some(output[found.group(1)?].to_string())
}

/// Non-empty pieces of `text` split on JS whitespace (`/\s+/` plus `filter(Boolean)`).
pub fn split_whitespace_tokens(text: &str) -> Vec<String> {
    text.split(is_js_whitespace).filter(|token| !token.is_empty()).map(str::to_string).collect()
}

/// Non-blank, trimmed lines of `git config --get-all` output.
pub fn parse_config_values(output: &str) -> Vec<String> {
    split_lines(output)
        .into_iter()
        .map(js_trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect()
}

/// JS `parseInt(token, 10) || 0` for a git count.
pub fn parse_count(token: &str) -> f64 {
    let token = js_trim(token);
    let (negative, digits) = match token.as_bytes().first() {
        Some(b'-') => (true, &token[1..]),
        Some(b'+') => (false, &token[1..]),
        _ => (false, token),
    };
    let end = digits.bytes().position(|b| !b.is_ascii_digit()).unwrap_or(digits.len());
    match digits[..end].parse::<f64>() {
        Ok(value) if value != 0.0 => {
            if negative {
                -value
            } else {
                value
            }
        }
        _ => 0.0,
    }
}

/// `rev-list --left-right --count` output `"<behind>\t<ahead>"` to `[behind, ahead]`.
pub fn parse_behind_ahead(output: &str) -> [f64; 2] {
    let trimmed = js_trim(output);
    let mut parts = trimmed.split(is_js_whitespace);
    let behind = parts.next().unwrap_or("");
    let ahead = parts.next().unwrap_or("");
    [parse_count(behind), parse_count(ahead)]
}

/// A 4 to 40 character hex commit hash.
pub fn is_valid_commit_hash(text: &str) -> bool {
    (4..=40).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A `cherry-pick` failure message that mentions a conflict (any case).
pub fn is_cherry_pick_conflict(message: &str) -> bool {
    static CONFLICT: LazyLock<Regex> = LazyLock::new(|| re_flags("conflict", "i"));
    CONFLICT.find(message).is_some()
}

/// A `git am` failure message that points at a conflict or a patch that did not apply.
pub fn is_am_conflict(message: &str) -> bool {
    static AM_CONFLICT: LazyLock<Regex> = LazyLock::new(|| {
        re_flags(
            "CONFLICT|conflict|Patch failed|patch does not apply|git am --continue|Resolve all conflicts",
            "i",
        )
    });
    AM_CONFLICT.find(message).is_some()
}

/// Non-empty lines of git output after a JS `trim` (`trim().split('\n').filter(Boolean)`).
pub fn parse_name_list(output: &str) -> Vec<String> {
    js_trim(output).split('\n').filter(|line| !line.is_empty()).map(str::to_string).collect()
}
