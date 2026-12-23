//! The single GitHub token CoC kept in `providers.json` before accounts could
//! be connected.

use std::path::Path;

use super::text;
use crate::ralph::json::Js;

const PROVIDERS_FILE: &str = "providers.json";

/// The old token of `data_dir`, read from the file each time. A file that is
/// missing or can't be read has none. Whether it may be used is the caller's
/// rule: an account chosen for the remote always comes first.
pub fn old_github_token(data_dir: &Path) -> Option<String> {
    let bytes = std::fs::read(data_dir.join(PROVIDERS_FILE)).ok()?;
    let providers = Js::parse(&String::from_utf8_lossy(&bytes))?.prop("providers");
    let token = providers.prop("github").prop("token");
    Some(text(&token)).filter(|token| !token.is_empty()).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_without_a_readable_token_has_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(old_github_token(dir.path()), None);
        for text in [
            "",
            "{",
            "null",
            "[]",
            "{}",
            r#"{"providers":null}"#,
            r#"{"providers":{"ado":{"orgUrl":"https://dev.azure.com/x"}}}"#,
            r#"{"providers":{"github":{"token":""}}}"#,
            r#"{"providers":{"github":{"token":5}}}"#,
        ] {
            std::fs::write(dir.path().join(PROVIDERS_FILE), text).unwrap();
            assert_eq!(old_github_token(dir.path()), None, "{text:?}");
        }
        let text = r#"{"providers":{"github":{"token":"ghp_old"}}}"#;
        std::fs::write(dir.path().join(PROVIDERS_FILE), text).unwrap();
        assert_eq!(old_github_token(dir.path()).as_deref(), Some("ghp_old"));
    }
}
