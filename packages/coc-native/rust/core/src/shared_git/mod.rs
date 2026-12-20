//! Browser/server Git identity rules. Persisted IDs must match coc-shared byte for byte.

use std::sync::LazyLock;

use regress::Regex;
use sha2::{Digest, Sha256};

use crate::transcripts::js_trim;

pub mod pull_requests;

macro_rules! pattern {
    ($name:ident, $source:literal, $flags:literal) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| {
            Regex::with_flags($source, $flags).expect("shared Git patterns are valid")
        });
    };
}

pattern!(SSH, r"^[\w.-]+@([\w.-]+):(.+)$", "");
pattern!(PROTOCOL, r"^(?:https?|ssh|git)://", "");
pattern!(USERINFO, r"^[^@]+@", "");
pattern!(GIT_SUFFIX, r"\.git/?$", "");
pattern!(SLASHES, r"/+$", "");
pattern!(ADO_SSH, r"^ssh\.dev\.azure\.com/v3/", "");
pattern!(VISUAL_STUDIO, r"^([^./]+)\.visualstudio\.com/(?:DefaultCollection/)?(.+)$", "i");
pattern!(ADO_GIT, r"/_git/", "");
pattern!(HASH_AUTH, r"^(https?://)([^@]+@)", "");
pattern!(SLASH, r"/$", "");
pattern!(HASH_GIT, r"\.git$", "");
pattern!(REPO_GIT, r"\.git$", "i");
pattern!(PATH_SLASHES, r"[/\\]+$", "");

fn replace_first(text: &str, re: &Regex, replacement: &str) -> String {
    match re.find(text) {
        Some(hit) => {
            let range = hit.range();
            format!("{}{replacement}{}", &text[..range.start], &text[range.end..])
        }
        None => text.into(),
    }
}

pub fn normalize_remote_url(raw: &str) -> String {
    let trimmed = js_trim(raw);
    let mut url = if let Some(hit) = SSH.find(trimmed) {
        format!("{}/{}", &trimmed[hit.group(1).unwrap()], &trimmed[hit.group(2).unwrap()])
    } else {
        replace_first(&replace_first(trimmed, &PROTOCOL, ""), &USERINFO, "")
    };
    url = replace_first(&url, &GIT_SUFFIX, "");
    url = replace_first(&url, &SLASHES, "");
    url = replace_first(&url, &ADO_SSH, "dev.azure.com/");
    if let Some(hit) = VISUAL_STUDIO.find(&url) {
        url = format!(
            "dev.azure.com/{}/{}",
            &url[hit.group(1).unwrap()],
            &url[hit.group(2).unwrap()]
        );
    }
    if url.starts_with("dev.azure.com/") {
        url = replace_first(&url, &ADO_GIT, "/");
    }
    url
}

/// Historical protocol-sensitive normalization, distinct from grouping.
pub fn normalize_remote_url_for_hash(raw: &str) -> String {
    let mut url = raw.to_lowercase();
    if let Some(hit) = HASH_AUTH.find(&url) {
        url = format!("{}{}", &url[hit.group(1).unwrap()], &url[hit.end()..]);
    }
    url = replace_first(&url, &SLASH, "");
    url = replace_first(&url, &HASH_GIT, "");
    replace_first(&url, &SLASH, "")
}

fn remote_hash(normalized: &str) -> String {
    format!("{:x}", Sha256::digest(normalized.as_bytes()))[..16].into()
}

pub fn compute_remote_hash(raw: &str) -> String {
    remote_hash(&normalize_remote_url_for_hash(raw))
}

/// `decodeURIComponent` is all-or-nothing, including malformed UTF-8.
fn decode_segment(segment: &str) -> String {
    strict_decode_segment(segment).unwrap_or_else(|| segment.into())
}

pub(super) fn strict_decode_segment(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = bytes.get(index + 1..index + 3).and_then(|pair| {
                let high = (pair[0] as char).to_digit(16)?;
                let low = (pair[1] as char).to_digit(16)?;
                Some((high * 16 + low) as u8)
            });
            let byte = hex?;
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn encode_segment(segment: &str) -> String {
    let decoded = decode_segment(segment);
    let lower = js_trim(&decoded).to_lowercase();
    let mut encoded = String::new();
    for byte in lower.bytes() {
        match byte {
            b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' => encoded.push(byte as char),
            b'_' => encoded.push_str("_u"),
            byte => encoded.push_str(&format!("_x{byte:02x}")),
        }
    }
    encoded
}

#[derive(Debug, PartialEq, Eq)]
pub struct OriginIdentity {
    pub origin_id: String,
    pub provider: &'static str,
    pub remote_url: Option<String>,
    pub normalized_remote_url: Option<String>,
    pub workspace_id: Option<String>,
    pub owner: Option<String>,
    pub repo: Option<String>,
    pub org: Option<String>,
    pub project: Option<String>,
    pub remote_hash: Option<String>,
}

pub fn resolve_canonical_origin(
    remote_url: Option<&str>,
    workspace_id: Option<&str>,
) -> Result<OriginIdentity, &'static str> {
    let remote = js_trim(remote_url.unwrap_or(""));
    let workspace = js_trim(workspace_id.unwrap_or(""));
    if remote.is_empty() && workspace.is_empty() {
        return Err("workspaceId is required when resolving a local origin without a remote URL");
    }
    let normalized = js_trim(&normalize_remote_url(remote))
        .to_lowercase()
        .split('/')
        .map(decode_segment)
        .collect::<Vec<_>>()
        .join("/");
    let mut identity = OriginIdentity {
        origin_id: String::new(),
        provider: "local",
        remote_url: (!remote.is_empty()).then(|| remote.into()),
        normalized_remote_url: (!remote.is_empty()).then(|| normalized.clone()),
        workspace_id: (!workspace.is_empty()).then(|| workspace.into()),
        owner: None,
        repo: None,
        org: None,
        project: None,
        remote_hash: None,
    };
    if remote.is_empty() {
        identity.origin_id = format!("local_{}", encode_segment(workspace));
        return Ok(identity);
    }
    let parts: Vec<_> = normalized.split('/').filter(|part| !part.is_empty()).collect();
    match parts.as_slice() {
        ["github.com", owner, repo, ..] => {
            let owner = encode_segment(owner);
            let repo = encode_segment(repo);
            identity.origin_id = format!("gh_{owner}_{repo}");
            identity.provider = "github";
            identity.owner = Some(owner);
            identity.repo = Some(repo);
        }
        ["dev.azure.com", org, project, rest @ ..] => {
            let org = encode_segment(org);
            let project = encode_segment(project);
            identity.origin_id = format!("ado_{org}_{project}");
            identity.provider = "azure-devops";
            identity.org = Some(org);
            identity.project = Some(project);
            identity.repo = rest.first().map(|repo| encode_segment(repo));
        }
        _ => {
            let hash_input = if normalized.is_empty() {
                normalize_remote_url_for_hash(remote)
            } else {
                normalized
            };
            let hash = remote_hash(&hash_input);
            identity.origin_id = format!("git_{hash}");
            identity.provider = "git";
            identity.remote_hash = Some(hash);
        }
    }
    Ok(identity)
}

#[derive(Debug, PartialEq, Eq)]
pub struct RepoIdentity {
    pub normalized_origin: Option<String>,
    pub repo_name: String,
}

fn repo_name(value: &str) -> String {
    let path = replace_first(js_trim(value), &PATH_SLASHES, "");
    let base = path.rsplit(['/', '\\']).next().unwrap_or("");
    replace_first(base, &REPO_GIT, "").to_lowercase()
}

pub fn resolve_repo_identity(
    remote_url: Option<&str>,
    name: Option<&str>,
    root_path: Option<&str>,
) -> RepoIdentity {
    let remote = js_trim(remote_url.unwrap_or(""));
    let normalized = if remote.is_empty() { String::new() } else { normalize_remote_url(remote) };
    let normalized_origin = (!normalized.is_empty()).then_some(normalized);
    let repo_name = if let Some(origin) = &normalized_origin {
        repo_name(origin)
    } else {
        let name = repo_name(name.unwrap_or(""));
        if name.is_empty() {
            repo_name(root_path.unwrap_or(""))
        } else {
            name
        }
    };
    RepoIdentity { normalized_origin, repo_name }
}

pub fn is_same_normalized_origin(a: Option<&str>, b: Option<&str>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() => {
            a.to_lowercase() == b.to_lowercase()
        }
        _ => false,
    }
}

pub fn is_same_repo_clone(source: &RepoIdentity, target: &RepoIdentity) -> bool {
    if source.normalized_origin.as_deref().is_some_and(|s| !s.is_empty())
        && target.normalized_origin.as_deref().is_some_and(|s| !s.is_empty())
    {
        return is_same_normalized_origin(
            source.normalized_origin.as_deref(),
            target.normalized_origin.as_deref(),
        );
    }
    !source.repo_name.is_empty()
        && !target.repo_name.is_empty()
        && source.repo_name == target.repo_name
}
