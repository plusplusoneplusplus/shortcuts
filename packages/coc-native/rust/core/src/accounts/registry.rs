//! Changes to `accounts.json`. A change answers `{ file, result }`: the whole
//! file to write, key order and unknown fields kept, and what the caller asks.

use super::{items, text};
use crate::providers::accounts::normalize_rule_pattern;
use crate::ralph::json::Js;
use crate::voice::js::trim;

fn changed(file: Js, result: Js) -> Js {
    Js::obj(vec![("file", file), ("result", result)])
}

/// `account[key].toLowerCase()`. A damaged entry stops the operation: skipping
/// it could pick another account.
fn lower(account: &Js, key: &str) -> Result<String, String> {
    match account.prop(key) {
        Js::Str(text) => Ok(text.to_lowercase()),
        _ => Err(format!("an account has no {key}")),
    }
}

fn position(file: &Js, id: &Js) -> Option<usize> {
    items(&file.prop("accounts")).iter().position(|account| account.prop("id").strict_eq(id))
}

/// Whether the host's default is this account.
fn is_default(file: &Js, account: &Js) -> Result<bool, String> {
    match file.prop("defaults").prop(text(&account.prop("host"))) {
        Js::Str(login) => Ok(login.to_lowercase() == lower(account, "login")?),
        _ => Ok(false),
    }
}

/// Every account with whether it is its host's default.
pub(super) fn list(file: &Js) -> Result<Js, String> {
    let mut accounts = Vec::new();
    for account in items(&file.prop("accounts")) {
        accounts.push(account.spread(vec![("isDefault", is_default(file, account)?.into())]));
    }
    Ok(Js::Arr(accounts))
}

/// Adds or refreshes `account`; `cleared` names the fields it holds without a
/// value. The first account on a host becomes its default.
pub(super) fn save(op: &Js) -> Result<Js, String> {
    let (mut file, account) = (op.prop("file"), op.prop("account"));
    let mut accounts = items(&file.prop("accounts")).to_vec();
    let saved = match position(&file, &account.prop("id")) {
        Some(index) => {
            let existing = &accounts[index];
            let mut saved = existing.clone();
            for (key, value) in account.spread_entries() {
                saved.set(&key, value);
            }
            for key in items(&op.prop("cleared")) {
                saved.remove(text(key));
            }
            saved.set("addedAt", existing.prop("addedAt"));
            saved.remove("needsSignIn");
            accounts[index] = saved.clone();
            saved
        }
        None => {
            accounts.push(account.clone());
            account
        }
    };
    file.set("accounts", Js::Arr(accounts));
    let host = saved.prop("host");
    let mut defaults = file.prop("defaults");
    if !defaults.prop(text(&host)).truthy() {
        defaults.set(text(&host), Js::Str(text(&saved.prop("login")).to_owned()));
        file.set("defaults", defaults);
    }
    Ok(changed(file, saved))
}

/// Forgets an account. Its host's default moves to the next account there.
pub(super) fn remove(op: &Js) -> Result<Js, String> {
    let (mut file, id) = (op.prop("file"), op.prop("id"));
    let mut accounts = items(&file.prop("accounts")).to_vec();
    let Some(index) = position(&file, &id) else {
        return Ok(changed(file, false.into()));
    };
    let account = accounts[index].clone();
    let was_default = is_default(&file, &account)?;
    accounts.retain(|other| !other.prop("id").strict_eq(&id));
    if was_default {
        let host = account.prop("host");
        let mut defaults = file.prop("defaults");
        match accounts.iter().find(|other| other.prop("host").strict_eq(&host)) {
            Some(next) => defaults.set(text(&host), next.prop("login")),
            None => defaults.remove(text(&host)),
        }
        file.set("defaults", defaults);
    }
    file.set("accounts", Js::Arr(accounts));
    Ok(changed(file, true.into()))
}

pub(super) fn set_default(op: &Js) -> Js {
    let mut file = op.prop("file");
    let Some(index) = position(&file, &op.prop("id")) else {
        return changed(file, false.into());
    };
    let account = items(&file.prop("accounts"))[index].clone();
    let mut defaults = file.prop("defaults");
    defaults.set(text(&account.prop("host")), account.prop("login"));
    file.set("defaults", defaults);
    changed(file, true.into())
}

/// The rule list in the form the resolver matches: `{ rules }`, or `{ invalid }`
/// with the patterns that have no such form or name no login.
pub(super) fn set_rules(op: &Js) -> Js {
    let (mut rules, mut invalid) = (Vec::new(), Vec::new());
    for rule in items(&op.prop("rules")) {
        let (pattern, login) = (rule.prop("pattern"), rule.prop("login"));
        let login = trim(text(&login));
        match normalize_rule_pattern(text(&pattern)) {
            Some(pattern) if !login.is_empty() => {
                rules.push(Js::obj(vec![("pattern", Js::Str(pattern)), ("login", Js::str(login))]));
            }
            _ => invalid.push(pattern),
        }
    }
    if invalid.is_empty() {
        Js::obj(vec![("rules", Js::Arr(rules))])
    } else {
        Js::obj(vec![("invalid", Js::Arr(invalid))])
    }
}

/// Sets, or with a null login clears, what a repo or project uses on a host.
pub(super) fn set_binding(op: &Js) -> Js {
    let (mut file, scope, key) = (op.prop("file"), op.prop("scope"), op.prop("key"));
    let host = Js::Str(trim(text(&op.prop("host"))).to_lowercase());
    let mut bindings = items(&file.prop("bindings")).to_vec();
    bindings.retain(|binding| {
        !(binding.prop("scope").strict_eq(&scope)
            && binding.prop("key").strict_eq(&key)
            && binding.prop("host").strict_eq(&host))
    });
    let login = op.prop("login");
    if login.truthy() {
        let login = Js::str(trim(text(&login)));
        bindings.push(Js::obj(vec![
            ("scope", scope),
            ("key", key),
            ("host", host),
            ("login", login),
        ]));
    }
    file.set("bindings", Js::Arr(bindings));
    changed(file, Js::Null)
}

pub(super) fn set_needs_sign_in(op: &Js) -> Js {
    let mut file = op.prop("file");
    if let Some(index) = position(&file, &op.prop("id")) {
        let mut accounts = items(&file.prop("accounts")).to_vec();
        if op.prop("value").truthy() {
            accounts[index].set("needsSignIn", true.into());
        } else {
            accounts[index].remove("needsSignIn");
        }
        file.set("accounts", Js::Arr(accounts));
    }
    changed(file, Js::Null)
}

/// The connected GitHub account with exactly this login on this host, or null.
pub(super) fn github_account(op: &Js) -> Result<Js, String> {
    let (host, login) = (op.prop("host"), text(&op.prop("login")).to_lowercase());
    for account in items(&op.prop("file").prop("accounts")) {
        if account.prop("provider").strict_eq(&Js::str("github"))
            && account.prop("host").strict_eq(&host)
            && lower(account, "login")? == login
        {
            return Ok(account.clone());
        }
    }
    Ok(Js::Null)
}

/// The Azure CLI account with this user name and tenant, or null.
pub(super) fn azure_account(op: &Js) -> Result<Js, String> {
    let wanted = (lower(op, "upn")?, lower(op, "tenant")?);
    for account in items(&op.prop("accounts")) {
        if (lower(account, "upn")?, lower(account, "tenant")?) == wanted {
            return Ok(account.clone());
        }
    }
    Ok(Js::Null)
}

/// The account an `az login` added; when it only renewed one, the account the
/// CLI has active now. Null when neither exists.
pub(super) fn new_azure_account(op: &Js) -> Result<Js, String> {
    let (before, after) = (op.prop("before"), op.prop("after"));
    let mut known = Vec::new();
    for account in items(&before) {
        known.push((lower(account, "upn")?, lower(account, "tenant")?));
    }
    for account in items(&after) {
        if !known.contains(&(lower(account, "upn")?, lower(account, "tenant")?)) {
            return Ok(account.clone());
        }
    }
    let active = items(&after).iter().find(|account| account.prop("isActive").truthy());
    Ok(active.cloned().unwrap_or(Js::Null))
}
