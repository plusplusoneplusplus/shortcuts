//! Machine-scoped physical workspace IDs: `ws-v2-<hash>`, where `<hash>` is
//! the first 24 hex digits of sha256 over `<hostname>\0<root path>`.
//!
//! The same repository at the same path on two machines gets two IDs, so the
//! dashboard can aggregate clones from several CoC servers. The root path is
//! resolved as Node's `path.resolve` does on the given platform, with
//! trailing separators stripped; the hostname is trimmed as JavaScript's
//! `trim` does, with `unknown-host` for an empty one. Ported from forge's
//! `workspace-id.ts`; `tests/fixtures/workspace_id/golden.json` pins it for
//! POSIX and Windows paths.

use coc_base::workspace::node_path_resolve;
use sha2::{Digest, Sha256};

/// Prefix of a machine-scoped (v2) physical workspace ID.
pub const WORKSPACE_ID_V2_PREFIX: &str = "ws-v2-";

/// Hostname used when the OS hostname is empty or unavailable.
const UNKNOWN_HOSTNAME: &str = "unknown-host";

/// Hex digits of the sha256 digest kept in an ID.
const HASH_LENGTH: usize = 24;

/// JavaScript's `WhiteSpace` and `LineTerminator`, which `String.prototype.trim` strips.
fn is_js_whitespace(ch: char) -> bool {
    matches!(
        ch,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// The trimmed hostname, or `unknown-host` when nothing is left.
pub fn normalize_workspace_hostname(raw_hostname: Option<&str>) -> &str {
    let trimmed = raw_hostname.unwrap_or("").trim_matches(is_js_whitespace);
    if trimmed.is_empty() {
        UNKNOWN_HOSTNAME
    } else {
        trimmed
    }
}

/// `path.resolve(root)` (Windows rules when `win32`) without trailing
/// separators, except where that would leave nothing (`/`).
pub fn normalize_workspace_root_path(win32: bool, root_path: &str) -> String {
    let resolved = node_path_resolve(win32, root_path);
    if resolved.chars().count() > 1 {
        let stripped = resolved.trim_end_matches(['/', '\\']);
        if !stripped.is_empty() {
            return stripped.to_owned();
        }
    }
    resolved
}

/// The machine-scoped physical workspace ID of a repository root.
pub fn compute_workspace_id_for(
    win32: bool,
    raw_hostname: Option<&str>,
    root_path: &str,
) -> String {
    let input = format!(
        "{}\0{}",
        normalize_workspace_hostname(raw_hostname),
        normalize_workspace_root_path(win32, root_path)
    );
    let digest = format!("{:x}", Sha256::digest(input.as_bytes()));
    format!("{WORKSPACE_ID_V2_PREFIX}{}", &digest[..HASH_LENGTH])
}

/// [`compute_workspace_id_for`] with this platform's path rules.
pub fn compute_workspace_id(raw_hostname: Option<&str>, root_path: &str) -> String {
    compute_workspace_id_for(cfg!(windows), raw_hostname, root_path)
}
