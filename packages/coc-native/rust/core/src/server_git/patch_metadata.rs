//! Patch-transfer provenance sanitization. The source side is untrusted (it
//! may come from another CoC server) and the metadata is persisted and
//! rendered, so every field is length-capped, stripped of newlines and
//! screened for local filesystem paths.

use super::out::{utf16_prefix, Out};
use crate::preferences::{js_trim, Val};
use crate::shared_git::normalize_remote_url;

/// Absolute POSIX path, Windows drive path, or UNC share.
pub fn looks_like_local_absolute_path(value: &str) -> bool {
    let b = value.as_bytes();
    value.starts_with('/')
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'\\' | b'/'))
        || value.starts_with("\\\\")
}

/// Trim, collapse newline/tab runs to one space, reject local paths, and cap
/// the length in UTF-16 code units.
pub fn sanitize_metadata_string(value: Option<&Val>, max_length: usize) -> Option<Vec<u16>> {
    let text = value?.as_str()?;
    let mut collapsed = String::with_capacity(text.len());
    let mut in_run = false;
    for c in js_trim(text).chars() {
        if matches!(c, '\r' | '\n' | '\t') {
            if !in_run {
                collapsed.push(' ');
            }
            in_run = true;
        } else {
            collapsed.push(c);
            in_run = false;
        }
    }
    if collapsed.is_empty() || looks_like_local_absolute_path(&collapsed) {
        return None;
    }
    Some(utf16_prefix(&collapsed, max_length))
}

/// A 4–40 digit hex object name, lowercased.
pub fn sanitize_hash(value: Option<&Val>) -> Option<Vec<u16>> {
    let hash = sanitize_metadata_string(value, 40)?;
    let ok = (4..=40).contains(&hash.len())
        && hash.iter().all(|u| u8::try_from(*u).is_ok_and(|b| b.is_ascii_hexdigit()));
    ok.then(|| {
        hash.iter()
            .map(|u| u8::try_from(*u).map_or(*u, |b| u16::from(b.to_ascii_lowercase())))
            .collect()
    })
}

pub fn sanitize_normalized_remote_url(value: Option<&Val>) -> Option<Vec<u16>> {
    let raw = value.and_then(Val::as_str).map(js_trim).unwrap_or("");
    if raw.is_empty() || looks_like_local_absolute_path(raw) {
        return None;
    }
    let normalized = normalize_remote_url(raw);
    let normalized = js_trim(&normalized);
    if normalized.is_empty() || looks_like_local_absolute_path(normalized) {
        return None;
    }
    Some(utf16_prefix(normalized, 500))
}

fn record(value: Option<&Val>) -> Option<&Val> {
    value.filter(|v| matches!(v, Val::Obj(_)))
}

fn id_with(value: Option<&Val>, second: &str) -> Option<Out> {
    let value = record(value)?;
    let id = sanitize_metadata_string(value.get("id"), 200)?;
    let mut entries = vec![("id", Out::Str(id))];
    if let Some(extra) = sanitize_metadata_string(value.get(second), 200) {
        entries.push((second, Out::Str(extra)));
    }
    Some(Out::obj(entries))
}

pub fn sanitize_author_metadata(value: Option<&Val>) -> Option<Out> {
    let value = record(value)?;
    let entries: Vec<(&str, Out)> = ["name", "email", "date"]
        .into_iter()
        .filter_map(|k| sanitize_metadata_string(value.get(k), 200).map(|v| (k, Out::Str(v))))
        .collect();
    (!entries.is_empty()).then(|| Out::obj(entries))
}

pub fn sanitize_commit_metadata(value: Option<&Val>) -> Option<Out> {
    let value = record(value)?;
    let hash = sanitize_hash(value.get("hash"))?;
    let mut entries = vec![("hash", Out::Str(hash))];
    if let Some(subject) = sanitize_metadata_string(value.get("subject"), 500) {
        entries.push(("subject", Out::Str(subject)));
    }
    if let Some(author) = sanitize_author_metadata(value.get("author")) {
        entries.push(("author", author));
    }
    Some(Out::obj(entries))
}

pub fn sanitize_commit_metadata_array(value: Option<&Val>) -> Option<Out> {
    let Some(Val::Arr(items)) = value else {
        return None;
    };
    let commits: Vec<Out> =
        items.iter().filter_map(|c| sanitize_commit_metadata(Some(c))).collect();
    (!commits.is_empty()).then_some(Out::Arr(commits))
}

/// The `cherry-pick-transfer` job metadata from the untrusted request body
/// plus the target state. An explicit `normalizedSourceRemoteUrl: null`
/// (the source has no remote) is kept.
pub fn build_patch_transfer_metadata(
    body: &Val,
    workspace_id: &Val,
    workspace_name: Option<&Val>,
    target_branch: &Val,
    target_head: Option<&Val>,
    stashed: &Val,
) -> Out {
    let mut workspace = vec![("id", Out::Raw(workspace_id.clone()))];
    if let Some(name) = sanitize_metadata_string(workspace_name, 200) {
        workspace.push(("name", Out::Str(name)));
    }
    let mut entries = vec![
        ("kind", Out::str("patch-transfer")),
        ("targetWorkspace", Out::obj(workspace)),
        (
            "targetBranch",
            sanitize_metadata_string(Some(target_branch), 200).map_or(Out::Null, Out::Str),
        ),
        ("stashed", Out::Raw(stashed.clone())),
    ];
    if let Some(head) = sanitize_hash(target_head) {
        entries.push(("targetHead", Out::Str(head.clone())));
        entries.push(("newCommitHash", Out::Str(head)));
    }
    if let Some(server) = id_with(body.get("sourceServer"), "label") {
        entries.push(("sourceServer", server));
    }
    if let Some(workspace) = id_with(body.get("sourceWorkspace"), "name") {
        entries.push(("sourceWorkspace", workspace));
    }
    if let Some(commit) = sanitize_commit_metadata(body.get("sourceCommit")) {
        entries.push(("sourceCommit", commit));
    }
    if let Some(commits) = sanitize_commit_metadata_array(body.get("sourceCommits")) {
        entries.push(("sourceCommits", commits));
    }
    if body.get("normalizedSourceRemoteUrl") == Some(&Val::Null) {
        entries.push(("normalizedSourceRemoteUrl", Out::Null));
    } else if let Some(url) = sanitize_normalized_remote_url(body.get("normalizedSourceRemoteUrl"))
    {
        entries.push(("normalizedSourceRemoteUrl", Out::Str(url)));
    }
    Out::obj(entries)
}

/// A `BranchService` patch-export payload as provenance metadata.
pub fn to_git_op_commit_metadata(payload: &Val) -> Out {
    let field = |k: &str| Out::Raw(payload.get(k).cloned().unwrap_or(Val::Undef));
    Out::obj(vec![
        ("hash", field("commitHash")),
        ("subject", field("subject")),
        (
            "author",
            Out::obj(vec![
                ("name", field("authorName")),
                ("email", field("authorEmail")),
                ("date", field("authorDate")),
            ]),
        ),
    ])
}
