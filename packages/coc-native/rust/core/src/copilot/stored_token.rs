//! The token the Copilot CLI stored for its selected account in its
//! `config.json` (coc's `cli-stored-token.ts`).
//!
//! Only the account the CLI itself selected counts. A config that is there
//! but malformed is an error, so CoC never slips over to another account or
//! to an older token. Errors say nothing about what the file holds.

use std::fs::File;
use std::io::{ErrorKind, Read};
use std::path::Path;

use super::trusted_folders::strip_jsonc_comments;
use crate::ralph::json::Js;

const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
const TOKEN_PREFIXES: [&str; 3] = ["gho_", "ghu_", "github_pat_"];

/// The config can't be read, or its credentials are malformed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidConfig;

/// The selected account's token; `None` without a config, a selected account
/// or a token for it.
pub fn stored_token(config_path: &Path) -> Result<Option<String>, InvalidConfig> {
    let Some(text) = read_config(config_path)? else { return Ok(None) };
    let config = Js::parse(&strip_jsonc_comments(&text)).ok_or(InvalidConfig)?;
    if !is_record(&config) {
        return Err(InvalidConfig);
    }
    let account = config.prop("lastLoggedInUser");
    if account.is_nullish() {
        return Ok(None);
    }
    match (account.prop("host"), account.prop("login")) {
        (Js::Str(host), Js::Str(login)) if !host.is_empty() && !login.is_empty() => {
            account_token(&config, &format!("{host}:{login}"))
        }
        _ => Err(InvalidConfig),
    }
}

/// The file's text, at most 1 MB; `None` when there is no file.
fn read_config(path: &Path) -> Result<Option<String>, InvalidConfig> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(InvalidConfig),
    };
    if !file.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err(InvalidConfig);
    }
    let mut bytes = Vec::new();
    file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes).map_err(|_| InvalidConfig)?;
    if bytes.len() as u64 > MAX_CONFIG_BYTES {
        return Err(InvalidConfig);
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

/// The token of exactly this account: the CLI's GitHub entry, its plain
/// entry, then the older `copilotTokens`. The first one set is the only one
/// considered.
fn account_token(config: &Js, key: &str) -> Result<Option<String>, InvalidConfig> {
    let (auth_tokens, copilot_tokens) = (config.prop("authTokens"), config.prop("copilotTokens"));
    if ![&auth_tokens, &copilot_tokens].into_iter().all(|t| is_record(t) || *t == Js::Undef) {
        return Err(InvalidConfig);
    }
    let auth_token = |key: &str| match auth_tokens.prop(key) {
        entry if entry.is_nullish() => Ok(Js::Undef),
        entry if is_record(&entry) => Ok(entry.prop("token")),
        _ => Err(InvalidConfig),
    };
    let candidates =
        [auth_token(&format!("{key}:github"))?, auth_token(key)?, copilot_tokens.prop(key)];
    match candidates.into_iter().find(|token| !token.is_nullish() && *token != Js::str("")) {
        None => Ok(None),
        Some(Js::Str(token)) if is_token(&token) => Ok(Some(token)),
        Some(_) => Err(InvalidConfig),
    }
}

fn is_record(value: &Js) -> bool {
    matches!(value, Js::Obj(_))
}

fn is_token(token: &str) -> bool {
    TOKEN_PREFIXES.iter().any(|prefix| {
        token.strip_prefix(prefix).is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        })
    })
}

#[cfg(test)]
mod tests;
