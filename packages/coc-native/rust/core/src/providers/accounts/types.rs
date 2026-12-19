//! The connected-accounts model (`accounts/types.ts`), JSON-compatible.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountProvider {
    Github,
    Ado,
}

/// Where the credential comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AccountSource {
    /// CoC's own GitHub OAuth device-flow sign-in.
    Oauth,
    /// A personal access token pasted by the user.
    Pat,
    /// A token copied once from a GitHub CLI sign-in.
    GhCli,
    /// An Azure CLI account; tokens come from the CLI cache.
    AzureCli,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectedAccount {
    pub id: String,
    pub provider: AccountProvider,
    pub host: String,
    pub login: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub source: AccountSource,
    /// Azure DevOps: Entra tenant id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant: Option<String>,
    /// Azure DevOps: the Azure CLI subscription entry used to ask for tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_sign_in: Option<bool>,
    pub added_at: String,
}

/// Owner or organization rule: `pattern` is `<host>` or `<host>/<owner>`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AccountRule {
    pub pattern: String,
    pub login: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BindingScope {
    Repo,
    Project,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AccountBinding {
    pub scope: BindingScope,
    pub key: String,
    pub host: String,
    pub login: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AccountsFile {
    pub version: u32,
    pub accounts: Vec<ConnectedAccount>,
    /// host -> login of the default account for that host.
    pub defaults: BTreeMap<String, String>,
    pub rules: Vec<AccountRule>,
    pub bindings: Vec<AccountBinding>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountContext {
    pub remote_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountChoiceReason {
    Repo,
    Project,
    Rule,
    Default,
}

/// `missing`: a binding, rule or default names a login not signed in here.
/// `none`: nothing is configured for the host (`host` is null for an
/// unparseable remote).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AccountResolution {
    Account { account: ConnectedAccount, reason: AccountChoiceReason },
    Missing { host: String, login: String, reason: AccountChoiceReason },
    None { host: Option<String> },
}
