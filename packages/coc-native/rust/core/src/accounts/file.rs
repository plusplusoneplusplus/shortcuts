//! Reading and changing `accounts.json`. Only a missing file means "no accounts": read as
//! empty, a damaged one would hand every remote to the machine's credentials,
//! and the next change would overwrite the accounts in it.

use std::path::Path;
use std::sync::Mutex;

use crate::providers::accounts::AccountsFile;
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

/// The account list in `data_dir`, as stored.
pub fn load(data_dir: &Path) -> Result<Js, String> {
    match std::fs::read(data_dir.join(ACCOUNTS_FILE)) {
        Ok(bytes) => parse(&String::from_utf8_lossy(&bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => parse("{}"),
        Err(error) => Err(unreadable(&error.kind().to_string())),
    }
}

/// Runs one change (`op` names it) on the account list in `data_dir`, writes
/// the file and answers the change's result. Only the `accounts` store's owner
/// may call this: changes are serialized within one process.
pub fn change(data_dir: &Path, op: &Js) -> Result<Js, String> {
    static CHANGING: Mutex<()> = Mutex::new(());
    let _changing = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
    let mut file = load(data_dir)?;
    let done = super::run(&op.spread(vec![("file", file.clone())]))?;
    let result = match super::text(&op.prop("op")) {
        "save" | "remove" | "setDefault" | "setBinding" | "setNeedsSignIn" => {
            file = done.prop("file");
            done.prop("result")
        }
        "setRules" => match done.prop("invalid") {
            Js::Undef => {
                file.set("rules", done.prop("rules"));
                Js::Arr(vec![])
            }
            invalid => return Ok(invalid),
        },
        other => return Err(format!("{other} is not a change to the accounts")),
    };
    let path = data_dir.join(ACCOUNTS_FILE);
    let temporary = data_dir.join(format!("{ACCOUNTS_FILE}.{}.tmp", std::process::id()));
    std::fs::create_dir_all(data_dir)
        .and_then(|()| std::fs::write(&temporary, file.to_pretty_json().unwrap_or_default()))
        .and_then(|()| std::fs::rename(&temporary, &path))
        .map_err(|error| {
            let _ = std::fs::remove_file(&temporary);
            format!("{ACCOUNTS_FILE} in CoC's data folder can't be written ({})", error.kind())
        })?;
    Ok(result)
}

/// The accounts connected in `data_dir`.
pub fn read(data_dir: &Path) -> Result<AccountsFile, String> {
    // An entry the resolver can't use stops here too: skipping it could pick
    // another account.
    serde_json::from_str(&load(data_dir)?.to_json())
        .map_err(|_| format!("{ACCOUNTS_FILE} in CoC's data folder has a damaged entry. {REPAIR}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::accounts::empty_accounts_file;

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

    #[test]
    fn a_change_writes_the_file_and_keeps_what_it_does_not_know() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(ACCOUNTS_FILE);
        let run = |op: &str| change(dir.path(), &Js::parse(op).unwrap());
        let saved = run(
            r#"{"op":"save","account":{"id":"a","host":"github.com","login":"me","new":1},"cleared":[]}"#,
        )
        .unwrap();
        assert_eq!(saved.prop("new"), Js::Num(1.0));
        assert_eq!(
            run(r#"{"op":"setRules","rules":[{"pattern":" ","login":"me"}]}"#).unwrap(),
            Js::Arr(vec![Js::str(" ")])
        );
        assert_eq!(
            run(r#"{"op":"setRules","rules":[{"pattern":"github.com/acme/*","login":"me"}]}"#)
                .unwrap(),
            Js::Arr(vec![])
        );
        assert_eq!(run(r#"{"op":"setDefault","id":"none"}"#).unwrap(), Js::Bool(false));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("{\n  \"version\": 1,\n  \"accounts\": [\n"), "{text}");
        let file = Js::parse(&text).unwrap();
        assert_eq!(file.prop("defaults").prop("github.com"), Js::str("me"));
        assert!(text.contains("\"new\": 1") && text.contains(r#""github.com/acme""#), "{text}");
        assert!(run(r#"{"op":"list"}"#).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temporary file is left");
    }

    #[test]
    fn a_damaged_file_is_never_written() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(ACCOUNTS_FILE);
        std::fs::write(&path, "{").unwrap();
        let op = Js::parse(r#"{"op":"remove","id":"a"}"#).unwrap();
        assert!(change(dir.path(), &op).unwrap_err().contains("is damaged"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{");
    }

    #[test]
    fn changes_at_once_all_land() {
        let dir = tempfile::tempdir().unwrap();
        std::thread::scope(|scope| {
            for n in 0..16 {
                let dir = dir.path();
                scope.spawn(move || {
                    let op = format!(
                        r#"{{"op":"setBinding","scope":"repo","key":"{n}","host":"h","login":"me"}}"#
                    );
                    change(dir, &Js::parse(&op).unwrap()).unwrap();
                });
            }
        });
        assert_eq!(read(dir.path()).unwrap().bindings.len(), 16);
    }
}
