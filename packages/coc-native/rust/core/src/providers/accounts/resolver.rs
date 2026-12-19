//! Remote parsing and account choice (`accounts/resolver.ts`).

use std::collections::BTreeMap;

use regex::Regex;
use serde::{Deserialize, Serialize};

use super::types::{
    AccountChoiceReason, AccountContext, AccountProvider, AccountResolution, AccountsFile,
    BindingScope, ConnectedAccount,
};

pub const ADO_HOST: &str = "dev.azure.com";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedRemote {
    /// Lower-case host; Azure DevOps remotes (any form) map to `dev.azure.com`.
    pub host: String,
    /// GitHub owner or Azure DevOps organization, lower-case.
    pub owner: String,
    pub provider: AccountProvider,
}

/// `decodeURIComponent`; `None` for a malformed escape (JavaScript throws).
fn decode_component(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Host + owner of a git remote. HTTPS, `ssh://` and scp-style forms;
/// `*.visualstudio.com` and `ssh.dev.azure.com/v3/...` map to
/// `dev.azure.com/<org>`. Any other host is GitHub (github.com or Enterprise).
pub fn parse_account_remote(remote_url: &str) -> Option<ParsedRemote> {
    let url = remote_url.trim();
    let scp = Regex::new(r"^[^@/]+@([^:/]+):(.+)$").ok()?;
    let (host, path): (String, String) = match scp.captures(url) {
        Some(m) if !url.contains("://") => (m[1].to_string(), m[2].to_string()),
        _ => {
            let parsed = url::Url::parse(url).ok()?;
            (parsed.host_str().unwrap_or("").to_string(), parsed.path().to_string())
        }
    };
    let host = host.to_lowercase();
    let mut segments: Vec<String> = Vec::new();
    for s in path.split('/').filter(|s| !s.is_empty()) {
        segments.push(decode_component(s)?);
    }
    let ado = |owner: &str| ParsedRemote {
        host: ADO_HOST.to_string(),
        owner: owner.to_lowercase(),
        provider: AccountProvider::Ado,
    };
    if let Some(org) = host.strip_suffix(".visualstudio.com") {
        if !org.is_empty() && !org.contains('.') {
            return Some(ado(org));
        }
    }
    if host == "ssh.dev.azure.com" || host == "vs-ssh.visualstudio.com" {
        if segments.first().map(String::as_str) == Some("v3") {
            segments.remove(0);
        }
        return segments.first().map(|o| ado(o));
    }
    if host == ADO_HOST {
        return segments.first().map(|o| ado(o));
    }
    segments.first().map(|o| ParsedRemote {
        host,
        owner: o.to_lowercase(),
        provider: AccountProvider::Github,
    })
}

/// Normalize a user-typed rule pattern to `host` or `host/owner`. Accepts an
/// optional scheme, a trailing `/*` and `<org>.visualstudio.com`.
pub fn normalize_rule_pattern(pattern: &str) -> Option<String> {
    let mut p = pattern.trim().to_lowercase();
    for scheme in ["https://", "http://"] {
        if let Some(rest) = p.strip_prefix(scheme) {
            p = rest.to_string();
            break;
        }
    }
    if let Some(rest) = p.strip_suffix("/*") {
        p = rest.to_string();
    }
    let p = p.trim_end_matches('/');
    let re = Regex::new(r"^([a-z0-9][a-z0-9.-]*)(?:/([^/*\s]+))?$").ok()?;
    let m = re.captures(p)?;
    let host = &m[1];
    let owner = m.get(2).map(|o| o.as_str());
    if let Some(org) = host.strip_suffix(".visualstudio.com") {
        if !org.is_empty() && !org.contains('.') {
            return if owner.is_some() { None } else { Some(format!("{ADO_HOST}/{org}")) };
        }
    }
    Some(match owner {
        Some(o) => format!("{host}/{o}"),
        None => host.to_string(),
    })
}

/// A normalized rule pattern against a parsed remote.
pub fn rule_matches(pattern: &str, remote: &ParsedRemote) -> bool {
    let mut parts = pattern.split('/');
    let host = parts.next().unwrap_or("");
    let owner = parts.next();
    host == remote.host && owner.is_none_or(|o| o == remote.owner)
}

fn find<'a>(file: &'a AccountsFile, host: &str, login: &str) -> Option<&'a ConnectedAccount> {
    file.accounts.iter().find(|a| a.host == host && a.login.to_lowercase() == login.to_lowercase())
}

/// Pick the account for a remote: per-repo binding, then per-project binding,
/// then the most specific owner/org rule, then the host default.
pub fn resolve_account(file: &AccountsFile, context: &AccountContext) -> AccountResolution {
    let Some(remote) = parse_account_remote(&context.remote_url) else {
        return AccountResolution::None { host: None };
    };
    let pick = |login: &str, reason: AccountChoiceReason| match find(file, &remote.host, login) {
        Some(account) => AccountResolution::Account { account: account.clone(), reason },
        None => AccountResolution::Missing {
            host: remote.host.clone(),
            login: login.to_string(),
            reason,
        },
    };
    let binding = |scope: BindingScope, key: &Option<String>| {
        let key = key.as_deref().filter(|k| !k.is_empty())?;
        file.bindings.iter().find(|b| b.scope == scope && b.key == key && b.host == remote.host)
    };
    if let Some(b) = binding(BindingScope::Repo, &context.repo_id) {
        return pick(&b.login, AccountChoiceReason::Repo);
    }
    if let Some(b) = binding(BindingScope::Project, &context.project_id) {
        return pick(&b.login, AccountChoiceReason::Project);
    }
    let rules: Vec<_> = file.rules.iter().filter(|r| rule_matches(&r.pattern, &remote)).collect();
    // An owner rule beats a host-wide one.
    if let Some(rule) = rules.iter().find(|r| r.pattern.contains('/')).or(rules.first()) {
        return pick(&rule.login, AccountChoiceReason::Rule);
    }
    if let Some(login) = file.defaults.get(&remote.host).filter(|l| !l.is_empty()) {
        return pick(login, AccountChoiceReason::Default);
    }
    AccountResolution::None { host: Some(remote.host) }
}

pub fn empty_accounts_file() -> AccountsFile {
    AccountsFile {
        version: 1,
        accounts: Vec::new(),
        defaults: BTreeMap::new(),
        rules: Vec::new(),
        bindings: Vec::new(),
    }
}

/// Stable local id: `github:github.com:octocat`, `ado:<upn>:<tenant>`.
pub fn account_id(
    provider: AccountProvider,
    host: &str,
    login: &str,
    tenant: Option<&str>,
) -> String {
    let p = match provider {
        AccountProvider::Github => "github",
        AccountProvider::Ado => "ado",
    };
    let base = format!("{p}:{host}:{}", login.to_lowercase());
    match tenant.filter(|t| !t.is_empty()) {
        Some(t) => format!("{base}:{}", t.to_lowercase()),
        None => base,
    }
}

#[cfg(test)]
mod tests {
    use super::super::types::{AccountBinding, AccountRule, AccountSource};
    use super::*;

    fn account(provider: AccountProvider, host: &str, login: &str) -> ConnectedAccount {
        ConnectedAccount {
            id: account_id(provider, host, login, None),
            provider,
            host: host.into(),
            login: login.into(),
            display_name: None,
            avatar_url: None,
            source: if provider == AccountProvider::Ado {
                AccountSource::AzureCli
            } else {
                AccountSource::Oauth
            },
            tenant: None,
            subscription: None,
            scopes: None,
            needs_sign_in: None,
            added_at: "2026-12-12T00:00:00Z".into(),
        }
    }

    fn remote(host: &str, owner: &str, provider: AccountProvider) -> Option<ParsedRemote> {
        Some(ParsedRemote { host: host.into(), owner: owner.into(), provider })
    }

    #[test]
    fn parses_remotes() {
        use AccountProvider::{Ado, Github};
        let cases = [
            ("https://github.com/Octo/Repo.git", remote("github.com", "octo", Github)),
            ("git@github.com:octo/repo.git", remote("github.com", "octo", Github)),
            ("ssh://git@github.com/octo/repo", remote("github.com", "octo", Github)),
            ("https://ghe.corp.test/team/repo", remote("ghe.corp.test", "team", Github)),
            (
                "https://user@dev.azure.com/Contoso/Proj/_git/repo",
                remote("dev.azure.com", "contoso", Ado),
            ),
            (
                "https://contoso.visualstudio.com/Proj/_git/repo",
                remote("dev.azure.com", "contoso", Ado),
            ),
            ("git@ssh.dev.azure.com:v3/Contoso/Proj/repo", remote("dev.azure.com", "contoso", Ado)),
            ("not a url", None),
            ("https://github.com/", None),
        ];
        for (url, expected) in cases {
            assert_eq!(parse_account_remote(url), expected, "{url}");
        }
    }

    #[test]
    fn normalizes_rule_patterns() {
        let ok = [
            ("github.com/Microsoft", "github.com/microsoft"),
            ("https://github.com/microsoft/*", "github.com/microsoft"),
            ("github.com", "github.com"),
            ("github.com/*", "github.com"),
            ("contoso.visualstudio.com", "dev.azure.com/contoso"),
            ("dev.azure.com/contoso/", "dev.azure.com/contoso"),
        ];
        for (input, expected) in ok {
            assert_eq!(normalize_rule_pattern(input).as_deref(), Some(expected), "{input}");
        }
        for input in ["", "github.com/a/b", "has space", "*/x"] {
            assert_eq!(normalize_rule_pattern(input), None, "{input:?}");
        }
    }

    fn base() -> (AccountsFile, ConnectedAccount, ConnectedAccount) {
        let work = account(AccountProvider::Github, "github.com", "work-login");
        let personal = account(AccountProvider::Github, "github.com", "me");
        let ado = ConnectedAccount {
            tenant: Some("t".into()),
            ..account(AccountProvider::Ado, "dev.azure.com", "alice@contoso.test")
        };
        let mut file = empty_accounts_file();
        file.accounts = vec![work.clone(), personal.clone(), ado];
        file.defaults.insert("github.com".into(), "me".into());
        file.rules = vec![
            AccountRule { pattern: "github.com".into(), login: "me".into() },
            AccountRule { pattern: "github.com/microsoft".into(), login: "work-login".into() },
        ];
        file.bindings = vec![
            AccountBinding {
                scope: BindingScope::Project,
                key: "p1".into(),
                host: "github.com".into(),
                login: "Work-Login".into(),
            },
            AccountBinding {
                scope: BindingScope::Repo,
                key: "r1".into(),
                host: "github.com".into(),
                login: "me".into(),
            },
        ];
        (file, work, personal)
    }

    fn ctx(url: &str, repo: Option<&str>, project: Option<&str>) -> AccountContext {
        AccountContext {
            remote_url: url.into(),
            repo_id: repo.map(Into::into),
            project_id: project.map(Into::into),
        }
    }

    fn hit(account: &ConnectedAccount, reason: AccountChoiceReason) -> AccountResolution {
        AccountResolution::Account { account: account.clone(), reason }
    }

    #[test]
    fn resolution_order() {
        use AccountChoiceReason::*;
        let (file, work, personal) = base();
        assert_eq!(
            resolve_account(&file, &ctx("https://github.com/microsoft/x", Some("r1"), Some("p1"))),
            hit(&personal, Repo)
        );
        assert_eq!(
            resolve_account(&file, &ctx("https://github.com/someone/x", None, Some("p1"))),
            hit(&work, Project)
        );
        assert_eq!(
            resolve_account(&file, &ctx("git@github.com:Microsoft/x.git", None, None)),
            hit(&work, Rule)
        );
        assert_eq!(
            resolve_account(&file, &ctx("https://github.com/other/x", None, None)),
            hit(&personal, Rule)
        );
        let mut no_rules = file.clone();
        no_rules.rules.clear();
        assert_eq!(
            resolve_account(&no_rules, &ctx("https://github.com/other/x", None, None)),
            hit(&personal, Default)
        );
    }

    #[test]
    fn other_hosts_missing_and_none() {
        let (file, _, personal) = base();
        assert_eq!(
            resolve_account(
                &file,
                &ctx("https://dev.azure.com/contoso/p/_git/r", Some("r1"), None)
            ),
            AccountResolution::None { host: Some("dev.azure.com".into()) }
        );
        let mut only_personal = file.clone();
        only_personal.accounts = vec![personal];
        assert_eq!(
            resolve_account(&only_personal, &ctx("https://github.com/microsoft/x", None, None)),
            AccountResolution::Missing {
                host: "github.com".into(),
                login: "work-login".into(),
                reason: AccountChoiceReason::Rule
            }
        );
        assert_eq!(
            resolve_account(&empty_accounts_file(), &ctx("https://github.com/a/b", None, None)),
            AccountResolution::None { host: Some("github.com".into()) }
        );
        assert_eq!(
            resolve_account(&file, &ctx("", None, None)),
            AccountResolution::None { host: None }
        );
    }

    #[test]
    fn account_id_includes_lowercased_tenant() {
        assert_eq!(
            account_id(AccountProvider::Ado, "dev.azure.com", "A@x", Some("T")),
            "ado:dev.azure.com:a@x:t"
        );
    }
}
