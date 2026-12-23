//! Looks up pull requests for agents (`query_pull_request`): finds the account
//! for the repository the model names, then runs coc-native-core's
//! `server_git::query_pull_requests`.
//!
//! A failure answers `{ success: false, code, error }`, as the tool words it.
//! As in [`crate::pull_request_opener`], only the picked account signs in, and
//! an Azure DevOps repository without a connected account is left to Node.

use coc_native_core::llm_tools::ToolError;
use coc_native_core::preferences::Val;
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::factory::{test_api, TEST_GITHUB_API};
use coc_native_core::providers::github::GitHubConfig;
use coc_native_core::providers::identity::AdoIdentityResolver;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::out::Out;
use coc_native_core::server_git::pr_query::{parse_pr_query_request, PrQueryError};
use coc_native_core::server_git::query_pull_requests::{
    run, AdoRepo, AdoSource, Failure, GitHubSource,
};
use serde::Deserialize;
use serde_json::json;

use crate::credentials::{picked_account, read_accounts, AccountScope, Credentials};
use crate::rpc::{self, Upstream};

#[derive(Clone, Default)]
pub struct Lookup {
    credentials: Credentials,
    identity: AdoIdentityResolver,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DataDir {
    data_dir: std::path::PathBuf,
}

fn not_signed_in(message: impl Into<String>) -> PrQueryError {
    PrQueryError { code: "credentials-missing", message: message.into() }
}

fn unusable(_: impl Sized) -> PrQueryError {
    let message = "The pull request request failed unexpectedly.".to_owned();
    PrQueryError { code: "provider-unavailable", message }
}

impl Lookup {
    /// The tool's answer to `args` as JSON text; `None` when Node has to look.
    /// Dropping the future ends the lookup.
    pub async fn query(&self, node: &Upstream, args: &Js) -> Result<Option<String>, ToolError> {
        let args = args.stringify().and_then(|text| Val::parse(&text)).unwrap_or(Val::Undef);
        let answer = match parse_pr_query_request(&args) {
            Ok(request) => {
                let request = Val::parse(&request.stringify()).unwrap_or(Val::Undef);
                self.answer(&request, &scope(node).await?).await
            }
            Err(error) => Err(error),
        };
        let answer = match answer {
            Ok(None) => return Ok(None),
            Ok(Some(answer)) => answer,
            Err(error) => Out::obj(vec![
                ("success", Out::Bool(false)),
                ("code", Out::str(error.code)),
                ("error", Out::str(&error.message)),
            ]),
        };
        Ok(Some(answer.stringify()))
    }

    async fn answer(
        &self,
        request: &Val,
        scope: &AccountScope,
    ) -> Result<Option<Out>, PrQueryError> {
        let named = |key: &str| {
            let identity = request.get("identity");
            identity.and_then(|of| of.get(key)).and_then(Val::as_str).unwrap_or_default().to_owned()
        };
        let context = |remote_url| AccountContext { remote_url, ..AccountContext::default() };
        if named("provider") == "github" {
            let (owner, repo) = (named("owner"), named("repo"));
            let context = context(format!("https://github.com/{owner}/{repo}"));
            let found = self.credentials.github(scope, &context).await;
            let found =
                found.map_err(|error| not_signed_in(error.to_string()))?.ok_or_else(|| {
                    not_signed_in(
                        "GitHub is not signed in on this server (no token in providers.json).",
                    )
                })?;
            let config = GitHubConfig {
                token: found.token.expose().to_owned(),
                owner,
                repo,
                base_url: test_api(std::env::var(TEST_GITHUB_API).ok()),
            };
            return run(request, &GitHubSource::new(config).map_err(unusable)?).await.map(Some);
        }
        let (organization, project, repo) =
            (named("organization"), named("project"), named("repo"));
        let context =
            context(format!("https://dev.azure.com/{organization}/{project}/_git/{repo}"));
        let accounts = read_accounts(&scope.data_dir).await;
        let account = accounts.and_then(|accounts| picked_account(&accounts, &context));
        let account = account.map_err(|error| not_signed_in(error.to_string()))?;
        let Some(account) = account else { return Ok(None) };
        let token = self.credentials.ado_token(&scope.data_dir, &account).await;
        let token = token.map_err(|_| {
            not_signed_in("Azure DevOps is not signed in on this server (no Azure CLI account).")
        })?;
        let at = AdoRepo::new(&organization, &project, &repo);
        let source = AdoSource::new(at, token.expose().to_owned(), self.identity.clone());
        run(request, &source.map_err(|_: Failure| unusable(()))?).await.map(Some)
    }
}

/// The accounts of this server: no repository of the user is named.
async fn scope(node: &Upstream) -> Result<AccountScope, ToolError> {
    let failed = |error| ToolError::new(format!("cannot read the connected accounts: {error}"));
    let nothing = json!({});
    let (data, token_store) = tokio::join!(
        rpc::query_as::<DataDir>(node, "data-dir", &nothing),
        rpc::query_as(node, "github-token-store", &nothing),
    );
    let (data, token_store) = (data.map_err(failed)?, token_store.map_err(failed)?);
    Ok(AccountScope { data_dir: data.data_dir, token_store, context: None })
}
