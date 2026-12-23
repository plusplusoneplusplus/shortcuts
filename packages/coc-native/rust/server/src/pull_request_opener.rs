//! Opens the pull requests agents ask for (`create_pull_request`): signs in as
//! the account the repo's remote uses, then runs coc-native-core's
//! `server_git::open_pull_request`. Was coc's `create-pull-request-service.ts`.
//!
//! The account is found as [`crate::credentials`] says, and nothing else signs
//! in for it: a refused token is an error. An Azure DevOps remote without a
//! connected account uses the Azure CLI's active one, which only Node may do,
//! so [`Opener::create`] leaves that pull request to it before it changes
//! anything.

use std::future::Future;
use std::sync::Arc;

use coc_native_core::forge_git::safe_directory;
use coc_native_core::llm_tools::ToolError;
use coc_native_core::providers::accounts::AccountContext;
use coc_native_core::providers::dispatch::Service;
use coc_native_core::providers::factory::RemoteServices;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::open_pull_request::{
    open, publish, Checkout, Origin, Refused, Submission,
};
use tokio::task::spawn_blocking;

use crate::credentials::{
    account_scope, configured_ado_org, picked_account, read_accounts, with_no_other_sign_in,
    AccountScope, CredentialError, Credentials,
};
use crate::rpc::Upstream;

/// Why nothing was opened: a refusal the tool words, or a failure.
enum Stopped {
    Refused(Refused),
    Failed(ToolError),
}

impl From<Refused> for Stopped {
    fn from(refused: Refused) -> Self {
        Stopped::Refused(refused)
    }
}

impl From<ToolError> for Stopped {
    fn from(error: ToolError) -> Self {
        Stopped::Failed(error)
    }
}

impl From<CredentialError> for Stopped {
    fn from(error: CredentialError) -> Self {
        let message = error.to_string();
        match error {
            CredentialError::NotSignedIn { .. } => Refused::new("not-logged-in", message).into(),
            _ => ToolError::new(message).into(),
        }
    }
}

fn no_sign_in(why: impl std::fmt::Display) -> Stopped {
    let message = format!("Could not sign in to the pull request provider: {why}");
    Refused::new("not-logged-in", message).into()
}

#[derive(Clone, Default)]
pub struct Opener {
    credentials: Credentials,
    remotes: Arc<RemoteServices>,
}

impl Opener {
    /// Open what `input` (coc's `CreatePullRequestInput`) describes. Answers
    /// `CreatePullRequestResult` or `{ refused }`; `None` when Node has to.
    /// Once started it runs to its end, also when the agent hangs up.
    pub async fn create(&self, node: &Upstream, input: Js) -> Result<Option<Js>, ToolError> {
        let (this, node) = (self.clone(), node.clone());
        let run = tokio::spawn(async move { this.run(&node, input).await });
        match run.await.map_err(|error| ToolError::new(error.to_string()))? {
            Ok(answer) => Ok(answer),
            Err(Stopped::Refused(refused)) => Ok(Some(refused.to_js())),
            Err(Stopped::Failed(error)) => Err(error),
        }
    }

    async fn run(&self, node: &Upstream, input: Js) -> Result<Option<Js>, Stopped> {
        let submission = Submission::from_js(&input)?;
        let checkout = checkout(input.prop("repoRoot").js_string()).await;
        let scope = account_scope(node, &checkout.root).await.map_err(|error| {
            ToolError::new(format!("cannot tell which account this repo uses: {error}"))
        })?;
        let (checkout, origin) = blocking(move || {
            let origin = checkout.origin();
            (checkout, origin)
        })
        .await?;
        let origin = origin?;
        let Some(service) = self.service(&scope, &origin).await? else { return Ok(None) };
        let network_env = self.network_env(&scope).await?;
        let provider = origin.provider;
        let (submission, published) = blocking(move || {
            let published = publish(&checkout, &submission, provider, &network_env);
            (submission, published)
        })
        .await?;
        let published = published?;
        let opened = match &*service {
            Service::GitHub(service) => open(service, provider, &submission, &published).await,
            Service::Ado(service) => open(service, provider, &submission, &published).await,
        };
        Ok(Some(opened?))
    }

    /// The remote's provider, signed in; `None` when only Node may sign in.
    async fn service(
        &self,
        scope: &AccountScope,
        origin: &Origin,
    ) -> Result<Option<Arc<Service>>, Stopped> {
        let remote_url = &origin.remote_url;
        // The remote alone picks the account, as in Node.
        let context =
            AccountContext { remote_url: remote_url.clone(), ..AccountContext::default() };
        let service = if origin.provider == "ado" {
            let accounts = read_accounts(&scope.data_dir).await?;
            let Some(account) = picked_account(&accounts, &context)? else { return Ok(None) };
            let token = self.credentials.ado_token(&scope.data_dir, &account).await;
            let token = token.map_err(|error| match error {
                CredentialError::NotSignedIn { .. } => error.into(),
                error => no_sign_in(error),
            })?;
            let data_dir = scope.data_dir.clone();
            let org_url = blocking(move || configured_ado_org(&data_dir)).await?;
            self.remotes.ado(remote_url, org_url, token.expose().to_owned())
        } else {
            match self.credentials.github(scope, &context).await? {
                Some(found) => self.remotes.github(remote_url, found.token.expose().to_owned()),
                None => Ok(None),
            }
        };
        let service = service.map_err(no_sign_in)?.ok_or_else(|| {
            Refused::new(
                "not-logged-in",
                "No account is connected for this remote. Connect one in Settings > Accounts.",
            )
        })?;
        Ok(Some(service))
    }

    /// What signs Git in: the repo's account, and only that one.
    async fn network_env(&self, scope: &AccountScope) -> Result<Vec<(String, String)>, Stopped> {
        let Some(context) = &scope.context else { return Ok(Vec::new()) };
        let credential = self.credentials.find(scope, context).await?;
        let env = credential.map(|found| found.git_env(&context.remote_url));
        Ok(with_no_other_sign_in(env.unwrap_or_default()))
    }
}

async fn checkout(root: String) -> Checkout {
    let safe_directory = safe_directory::entry_for(&root).await;
    Checkout { root, safe_directory }
}

/// The URL of the `origin` remote of the repository at `root`.
pub async fn remote_url(root: String) -> Result<String, ToolError> {
    let checkout = checkout(root).await;
    let url = blocking(move || checkout.remote_url()).await?;
    url.map_err(|error| ToolError::new(error.to_string()))
}

fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> impl Future<Output = Result<T, ToolError>> {
    let work = spawn_blocking(work);
    async { work.await.map_err(|error| ToolError::new(error.to_string())) }
}
