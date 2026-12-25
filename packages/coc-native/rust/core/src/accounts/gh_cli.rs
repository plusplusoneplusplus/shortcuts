//! The accounts the GitHub CLI (`gh`) is signed in to, from its `hosts.yml`.
//! Only names are read here, never a token that file may hold.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use crate::forge_skills::node_fs::uv_code;
use crate::js_yaml_load::{load, Document, Mapping, Value};
use crate::ralph::json::Js;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GhAccount {
    pub host: String,
    pub login: String,
}

/// gh's config directory, as gh resolves it.
pub fn config_dir() -> Option<PathBuf> {
    let set = |name| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
    if let Some(dir) = set("GH_CONFIG_DIR") {
        return Some(dir);
    }
    if let Some(dir) = set("XDG_CONFIG_HOME") {
        return Some(dir.join("gh"));
    }
    if let Some(dir) = set("AppData").filter(|_| cfg!(windows)) {
        return Some(dir.join("GitHub CLI"));
    }
    Some(std::env::home_dir()?.join(".config").join("gh"))
}

/// The accounts gh is signed in to; none when it was never set up, an error
/// that names the file when it can't be read.
pub fn signed_in(config_dir: &Path) -> Result<Vec<GhAccount>, String> {
    let file = config_dir.join("hosts.yml");
    match std::fs::read(&file) {
        Ok(text) => Ok(parse_hosts(&String::from_utf8_lossy(&text))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => {
            let reason = uv_code(&error).map_or_else(|| error.to_string(), |(code, _)| code.into());
            Err(format!("Could not read the GitHub CLI's {}: {reason}", file.display()))
        }
    }
}

/// Every (host, login) of a `hosts.yml`: the `users` map, and the single
/// `user` of older versions.
pub fn parse_hosts(text: &str) -> Vec<GhAccount> {
    // Company-managed logins end in `_` and the company's short code.
    static LOGIN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("^[A-Za-z0-9_-]+$").expect("a valid pattern"));
    let Ok(Some(document)) = load(text) else { return Vec::new() };
    let mut accounts: Vec<GhAccount> = Vec::new();
    for (host, entry) in mapping(&document, Some(&document.root)).map_or(&[][..], Mapping::entries)
    {
        let host = String::from_utf16_lossy(host).to_lowercase();
        let Some(entry) = mapping(&document, Some(entry)) else { continue };
        let users = mapping(&document, entry.get("users")).map_or(&[][..], Mapping::entries);
        let user = match entry.get("user") {
            Some(Value::Str(login)) => Some(login),
            _ => None,
        };
        let mut users: Vec<_> = users.iter().map(|(u, _)| String::from_utf16_lossy(u)).collect();
        // The order of a JavaScript object, which decides who is imported first.
        users.sort_by_key(|u| {
            u.parse::<u32>().ok().filter(|n| n.to_string() == *u).unwrap_or(u32::MAX)
        });
        for login in users.into_iter().chain(user.map(|u| String::from_utf16_lossy(u))) {
            let known = |a: &GhAccount| a.host == host && a.login.eq_ignore_ascii_case(&login);
            if LOGIN.is_match(&login) && !accounts.iter().any(known) {
                accounts.push(GhAccount { host: host.clone(), login });
            }
        }
    }
    accounts
}

fn mapping<'a>(document: &'a Document, value: Option<&Value>) -> Option<&'a Mapping> {
    match value? {
        Value::Map(at) => document.mappings.get(*at),
        _ => None,
    }
}

pub(super) fn accounts(text: &str) -> Js {
    let account =
        |a: GhAccount| Js::obj(vec![("host", Js::Str(a.host)), ("login", Js::Str(a.login))]);
    Js::Arr(parse_hosts(text).into_iter().map(account).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_every_account_once() {
        let text = "github.com:\n    users:\n        alice:\n            oauth_token: gho_secret\n        bob_acme: {}\n    user: Alice\nGHE.Example.com:\n    user: carol\nbad.test:\n    user: \"../evil\"\nnone.test:\n";
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(signed_in(dir.path()), Ok(Vec::new()));
        std::fs::write(dir.path().join("hosts.yml"), text).unwrap();
        let listed: Vec<_> = signed_in(dir.path())
            .unwrap()
            .into_iter()
            .map(|a| format!("{}/{}", a.host, a.login))
            .collect();
        assert_eq!(listed, ["github.com/alice", "github.com/bob_acme", "ghe.example.com/carol"]);
        #[cfg(unix)]
        {
            let file = dir.path().join("hosts.yml");
            std::fs::remove_file(&file).unwrap();
            std::fs::create_dir(&file).unwrap();
            let expected = format!("Could not read the GitHub CLI's {}: EISDIR", file.display());
            assert_eq!(signed_in(dir.path()), Err(expected));
        }
        // Lists, which gh never writes, name no account.
        for other in ["- user: bob", "a.test:\n  users: [bob]"] {
            assert!(parse_hosts(other).is_empty(), "{other:?}");
        }
    }
}
