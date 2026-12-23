//! Rules of the accounts connected to this server: what a change does to the
//! account list, which repository and host a credential is for, what a GitHub
//! token can do, and which clusters may receive an Azure token.
//!
//! No token ever crosses into this module. coc keeps the token store, the
//! provider calls and the sign-in flows; `providers::accounts` picks the
//! account for a remote.

mod file;
mod gh_cli;
mod git;
mod kusto;
mod old_token;
mod registry;
mod sign_in;
mod token_access;

use crate::ralph::json::Js;

pub use file::{change, load, read, ACCOUNTS_FILE};
pub use gh_cli::{config_dir as gh_config_dir, signed_in as gh_accounts, GhAccount};
pub use git::{credential_remote, credential_request, header_key};
pub use old_token::old_github_token;
pub use sign_in::{github_client_id, legacy_github_token, GITHUB_CLIENT_ID_ENV};

/// Runs one operation; `op` names it. An error is the message to throw.
pub fn run(op: &Js) -> Result<Js, String> {
    Ok(match text(&op.prop("op")) {
        "parse" => file::parse(text(&op.prop("text")))?,
        "unreadable" => return Err(file::unreadable(text(&op.prop("reason")))),
        "list" => registry::list(&op.prop("file"))?,
        "save" => registry::save(op)?,
        "remove" => registry::remove(op)?,
        "setDefault" => registry::set_default(op),
        "setRules" => registry::set_rules(op),
        "setBinding" => registry::set_binding(op),
        "setNeedsSignIn" => registry::set_needs_sign_in(op),
        "githubClientId" => {
            Js::opt_str(github_client_id(Some(text(&op.prop("configured")))).as_deref())
        }
        "ghAccounts" => gh_cli::accounts(text(&op.prop("text"))),
        "githubAccount" => registry::github_account(op)?,
        "azureAccount" => registry::azure_account(op)?,
        "newAzureAccount" => registry::new_azure_account(op)?,
        "githubRepo" => {
            let (remote, host) = (op.prop("remoteUrl"), op.prop("host"));
            Js::opt_str(git::github_repo(text(&remote), text(&host)).as_deref())
        }
        "headerKey" => Js::opt_str(git::header_key(text(&op.prop("remoteUrl"))).as_deref()),
        "credentialRequest" => git::credential_request(text(&op.prop("text"))),
        "credentialRemote" => Js::opt_str(git::credential_remote(&op.prop("request")).as_deref()),
        "helperEnv" => git::helper_env(op),
        "tokenAccess" => token_access::describe(op),
        "kustoIdentity" => kusto::identity(&op.prop("azureCli")),
        "kustoCluster" => kusto::cluster(text(&op.prop("clusterUrl"))),
        "kustoResource" => kusto::resource(&op.prop("scopes")),
        other => return Err(format!("unknown accounts operation {other}")),
    })
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}
