//! Connected hosting accounts: the account model, remote parsing and account
//! resolution, GitHub token checks, and the Azure CLI account list.
//!
//! Records hold metadata only. GitHub tokens live in auth-sdk's token
//! store and Azure DevOps tokens are never stored by CoC.

pub mod azure_cli;
pub mod github_auth;
pub mod resolver;
pub mod types;

pub use azure_cli::{
    list_azure_cli_accounts, parse_az_account_list, parse_az_device_code_message, AzDeviceCode,
    AzRunner, AzureCliAccount,
};
pub use github_auth::{
    direct_fetch, fetch_github_user, github_api_base, reqwest_fetch, untimed_fetch, AccountsFetch,
    FetchRequest, FetchResponse, FetchUserOptions, GitHubAccountUser, GitHubAuthError,
};
pub use resolver::{
    account_id, empty_accounts_file, normalize_rule_pattern, parse_account_remote, resolve_account,
    rule_matches, ParsedRemote, ADO_HOST,
};
pub use types::*;
