//! Reading `accounts.json`. Only a missing file means "no accounts": read as
//! empty, a damaged one would hand every remote to the machine's credentials,
//! and the next change would overwrite the accounts in it.

use std::path::Path;

use crate::providers::accounts::{empty_accounts_file, AccountsFile};
use crate::ralph::json::Js;

pub const ACCOUNTS_FILE: &str = "accounts.json";

const REPAIR: &str = "Connected accounts can't be used until it is repaired, or moved away and the accounts connected again under Settings > Accounts.";

/// The file's text as the account list; a part an older version did not write
/// is empty.
pub(super) fn parse(text: &str) -> Result<Js, String> {
    let damaged = || format!("{ACCOUNTS_FILE} in CoC's data folder is damaged. {REPAIR}");
    let file = Js::parse(text).filter(|file| matches!(file, Js::Obj(_))).ok_or_else(damaged)?;
    let mut parts = vec![("version", Js::Num(1.0))];
    for (key, empty) in [
        ("accounts", Js::Arr(vec![])),
        ("defaults", Js::obj(vec![])),
        ("rules", Js::Arr(vec![])),
        ("bindings", Js::Arr(vec![])),
    ] {
        let part = match (file.prop(key), &empty) {
            (Js::Undef, _) => empty,
            (part @ Js::Arr(_), Js::Arr(_)) | (part @ Js::Obj(_), Js::Obj(_)) => part,
            _ => return Err(damaged()),
        };
        parts.push((key, part));
    }
    Ok(Js::obj(parts))
}

/// The error for a file that is there but can't be read.
pub(super) fn unreadable(reason: &str) -> String {
    format!("{ACCOUNTS_FILE} in CoC's data folder can't be read ({reason}). {REPAIR}")
}

/// The accounts connected in `data_dir`.
pub fn read(data_dir: &Path) -> Result<AccountsFile, String> {
    let text = match std::fs::read(data_dir.join(ACCOUNTS_FILE)) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(empty_accounts_file())
        }
        Err(error) => return Err(unreadable(&error.kind().to_string())),
    };
    // An entry the resolver can't use stops here too: skipping it could pick
    // another account.
    serde_json::from_str(&parse(&text)?.to_json())
        .map_err(|_| format!("{ACCOUNTS_FILE} in CoC's data folder has a damaged entry. {REPAIR}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_missing_file_is_empty() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()), Ok(empty_accounts_file()));

        let file = dir.path().join(ACCOUNTS_FILE);
        for damaged in ["", "{", "null", "[]", r#"{"accounts":{}}"#, r#"{"defaults":[]}"#] {
            std::fs::write(&file, damaged).unwrap();
            assert!(read(dir.path()).unwrap_err().contains("is damaged"), "{damaged:?}");
        }
        std::fs::write(&file, r#"{"accounts":[{"id":"x"}]}"#).unwrap();
        assert!(read(dir.path()).unwrap_err().contains("has a damaged entry"));

        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(read(dir.path()).unwrap_err().contains("can't be read"));
    }

    #[test]
    fn parts_an_older_version_did_not_write_are_empty() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(ACCOUNTS_FILE),
            r#"{"version":1,"defaults":{"github.com":"me"}}"#,
        )
        .unwrap();
        let file = read(dir.path()).unwrap();
        assert_eq!(file.defaults["github.com"], "me");
        assert!(file.accounts.is_empty() && file.rules.is_empty() && file.bindings.is_empty());
    }
}
