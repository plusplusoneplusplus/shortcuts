//! `coc.v1.ShareService`: artifacts shared through a person's cloud storage.
//! The accounts are [`StorageAccounts`], and what is shared is
//! `coc_native_core::cloud_storage::shares`. Only answered here; Node has no
//! such service.

use std::path::PathBuf;
use std::sync::Arc;

use coc_api::v1::{
    AnswerStorageSignInRequest, AnswerStorageSignInResponse, CreateShareRequest,
    CreateShareResponse, CreateStorageAccountRequest, CreateStorageAccountResponse,
    CreateStorageSignInRequest,
    CreateStorageSignInResponse, DeleteShareRequest, DeleteShareResponse,
    DeleteStorageAccountRequest, DeleteStorageAccountResponse, DeleteStorageSignInRequest,
    DeleteStorageSignInResponse, GetStorageSignInRequest, GetStorageSignInResponse,
    ListSharesRequest, ListSharesResponse, ListStorageAccountsRequest,
    ListStorageAccountsResponse, RenewShareRequest, RenewShareResponse, Share, ShareAudience,
    StorageAccount, StorageField, StorageLinks, StorageProvider, StorageSignIn,
    StorageSignInState, UpdateShareRequest, UpdateShareResponse,
};
use coc_native_core::canvas::file::{artifact_file, ArtifactFile};
use coc_native_core::canvas::ids::is_valid_canvas_id;
use coc_native_core::canvas::CanvasStore;
use coc_native_core::cloud_storage::shares::{self, ShareError, Shares};
use coc_native_core::cloud_storage::{
    Audience, CloudStorage, Storage, StorageError, StorageErrorKind,
};
use coc_native_core::transcripts::json::Json;
use tokio::sync::OnceCell;

use super::file_artifacts::{document, document_id, unusable};
use super::file_roots::Roots;
use super::file_service::{blocking, required};
use super::{Answer, Code, ConnectError, Registry, ServiceContext};
use crate::markdown_page;
use crate::server_browser::pdf;
use crate::storage_accounts::provider::{Connects, Field, Provider, StorageApp};
use crate::storage_accounts::{self as accounts, SignInState, StorageAccounts};

/// Registers nothing on a server where no storage can be connected; Node then
/// answers that it has no such method.
pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let apps = context.stores.storage_apps.clone();
    if apps.is_empty() {
        return;
    }
    let sharing = Sharing { roots: Roots::new(context.node.clone()), apps, opened: Arc::default() };
    macro_rules! serve {
        ($($method:literal => $handler:ident),* $(,)?) => {$(
            let of = sharing.clone();
            registry.register_unary(concat!("coc.v1.ShareService/", $method), move |request| {
                let of = of.clone();
                // A task of its own: a caller that goes away must not leave a
                // copy that nobody knows of.
                async move { finished(tokio::spawn(of.$handler(request)).await) }
            });
        )*};
    }
    serve! {
        "ListStorageAccounts" => list_accounts,
        "CreateStorageSignIn" => create_sign_in,
        "GetStorageSignIn" => get_sign_in,
        "AnswerStorageSignIn" => answer_sign_in,
        "DeleteStorageSignIn" => delete_sign_in,
        "CreateStorageAccount" => create_account,
        "DeleteStorageAccount" => delete_account,
        "ListShares" => list_shares,
        "CreateShare" => create_share,
        "UpdateShare" => update_share,
        "RenewShare" => renew_share,
        "DeleteShare" => delete_share,
    }
}

fn finished<T>(done: Result<Result<T, Answer>, tokio::task::JoinError>) -> Result<T, Answer> {
    done.unwrap_or_else(|_| Err(ConnectError::new(Code::Internal, "internal error").into()))
}

#[derive(Clone)]
struct Sharing {
    roots: Roots,
    apps: Vec<Arc<dyn StorageApp>>,
    opened: Arc<OnceCell<Opened>>,
}

struct Opened {
    data_dir: PathBuf,
    accounts: Arc<StorageAccounts>,
    shares: Shares,
}

fn refuse(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

/// The text says what failed and never holds a secret.
fn failed(message: String) -> Answer {
    refuse(Code::Internal, message)
}

fn storage_refused(error: StorageError) -> Answer {
    let code = match error.kind {
        // Not `Unauthenticated`, which is about CoC's own sign-in.
        StorageErrorKind::SignIn => Code::FailedPrecondition,
        StorageErrorKind::Forbidden => Code::PermissionDenied,
        StorageErrorKind::NotFound => Code::NotFound,
        StorageErrorKind::Full => Code::ResourceExhausted,
        StorageErrorKind::Busy | StorageErrorKind::Unavailable => Code::Unavailable,
        StorageErrorKind::Invalid => Code::InvalidArgument,
    };
    refuse(code, error.message)
}

fn refused(error: ShareError) -> Answer {
    let code = match error {
        ShareError::Storage(error) => return storage_refused(error),
        ShareError::AlreadyShared => Code::AlreadyExists,
        ShareError::NotShared => Code::NotFound,
        ShareError::OtherAccount | ShareError::StaysValid => Code::FailedPrecondition,
        ShareError::NotShareable => Code::InvalidArgument,
        ShareError::List(_) => Code::Internal,
    };
    refuse(code, error.to_string())
}

fn audience_of(audience: Audience) -> ShareAudience {
    match audience {
        Audience::Anyone => ShareAudience::Anyone,
        Audience::Organization => ShareAudience::Organization,
    }
}

fn account_of(account: accounts::StorageAccount) -> StorageAccount {
    let links =
        if account.links_expire { StorageLinks::Expiring } else { StorageLinks::Permanent };
    StorageAccount {
        id: account.id,
        provider_id: account.provider,
        login: account.login,
        display_name: account.name,
        audiences: account.audiences.into_iter().map(|who| audience_of(who).into()).collect(),
        links: links.into(),
    }
}

fn field_of(field: &Field) -> StorageField {
    StorageField {
        id: field.id.to_owned(),
        name: field.name.to_owned(),
        is_secret: field.is_secret,
        is_optional: field.is_optional,
        is_long: field.is_long,
    }
}

fn provider<'a>(
    accounts: &'a StorageAccounts,
    id: &str,
) -> Result<&'a Arc<dyn Provider>, Answer> {
    let found = accounts.providers().iter().find(|provider| provider.id() == id);
    found.ok_or_else(|| refuse(Code::InvalidArgument, "Unknown storage provider"))
}

fn sign_in_of(id: String, provider: &str, state: SignInState) -> StorageSignIn {
    let sign_in = StorageSignIn { id, provider_id: provider.to_owned(), ..Default::default() };
    match state {
        SignInState::Waiting { user_code, page, expires_at } => StorageSignIn {
            state: StorageSignInState::Waiting.into(),
            user_code: user_code.unwrap_or_default(),
            verification_uri: page,
            expires_at: i64::try_from(expires_at).unwrap_or(i64::MAX),
            ..sign_in
        },
        SignInState::Done(account) => StorageSignIn {
            state: StorageSignInState::Done.into(),
            account: Some(account_of(account)),
            ..sign_in
        },
        SignInState::Failed(error) => {
            StorageSignIn { state: StorageSignInState::Failed.into(), error, ..sign_in }
        }
    }
}

/// `record` is the artifact as it is now, if it is still there.
fn share_of(share: shares::Share, record: Option<&Json>) -> Share {
    let audience = share.link.as_ref().map(|link| audience_of(link.audience));
    let end = share.link.as_ref().and_then(|link| link.expires_at);
    Share {
        document_id: document_id(&share.workspace_id, &share.artifact_id),
        is_out_of_date: record.is_none_or(|record| share.is_out_of_date(record)),
        account_id: share.account,
        url: share.link.map(|link| link.url).unwrap_or_default(),
        audience: audience.unwrap_or_default().into(),
        expires_at: end.map_or(0, |end| i64::try_from(end).unwrap_or(i64::MAX)),
    }
}

/// The repo and the record of a document id.
fn artifact(id: &str) -> Result<(String, String), Answer> {
    required(id, "document_id")?;
    document(id)
        .filter(|(_, artifact)| is_valid_canvas_id(artifact))
        .ok_or_else(|| gone(id))
}

fn gone(id: &str) -> Answer {
    refuse(Code::NotFound, format!("document {id} not found"))
}

/// The file that people get to see. Storage providers show the source of a web
/// page instead of the page, and many that of Markdown, so those are shared as a
/// PDF.
async fn shown<'a>(
    record: &'a Json,
    storage: &dyn CloudStorage,
) -> Result<ArtifactFile<'a>, Answer> {
    let file = artifact_file(record).ok_or_else(|| refused(ShareError::NotShareable))?;
    let content = String::from_utf8_lossy(&file.bytes);
    let page = match file.kind {
        "html" => content.into_owned(),
        "markdown" if !storage.shows_markdown() => markdown_page::page(&content),
        _ => return Ok(file),
    };
    let bytes = pdf::print(&page).await.map_err(|error| {
        let message = format!("The artifact can't be turned into a PDF to share: {error}");
        refuse(Code::FailedPrecondition, message)
    })?;
    Ok(ArtifactFile { content_type: "application/pdf", extension: "pdf", bytes, ..file })
}

impl Sharing {
    async fn open(&self) -> Result<&Opened, Answer> {
        let open = || async {
            let data_dir = PathBuf::from(self.roots.data_dir().await?);
            let folder = accounts::folder(&self.apps, &data_dir);
            let shares = Shares::new(&folder);
            let accounts = StorageAccounts::open(&self.apps, &folder).await.map_err(failed)?;
            Ok(Opened { data_dir, accounts: Arc::new(accounts), shares })
        };
        self.opened.get_or_try_init(open).await
    }

    async fn list_accounts(
        self,
        _: ListStorageAccountsRequest,
    ) -> Result<ListStorageAccountsResponse, Answer> {
        let known = &self.open().await?.accounts;
        let provider_of = |provider: &Arc<dyn Provider>| StorageProvider {
            id: provider.id().to_owned(),
            name: provider.name().to_owned(),
            fields: match provider.connects() {
                Connects::Form(form) => form.fields().iter().map(field_of).collect(),
                Connects::SignIn(_) => Vec::new(),
            },
        };
        Ok(ListStorageAccountsResponse {
            accounts: known.list().map_err(failed)?.into_iter().map(account_of).collect(),
            providers: known.providers().iter().map(provider_of).collect(),
        })
    }

    async fn create_sign_in(
        self,
        request: CreateStorageSignInRequest,
    ) -> Result<CreateStorageSignInResponse, Answer> {
        let accounts = &self.open().await?.accounts;
        let provider = provider(accounts, &request.provider_id)?;
        let Connects::SignIn(page) = provider.connects() else {
            let message = format!("{} is connected with a key", provider.name());
            return Err(refuse(Code::InvalidArgument, message));
        };
        let id = accounts.start_sign_in(provider, page).await;
        let id = id.map_err(|error| refuse(Code::Unavailable, error))?;
        Ok(CreateStorageSignInResponse { sign_in: Some(self.sign_in(id).await?) })
    }

    async fn create_account(
        self,
        request: CreateStorageAccountRequest,
    ) -> Result<CreateStorageAccountResponse, Answer> {
        let accounts = &self.open().await?.accounts;
        let provider = provider(accounts, &request.provider_id)?;
        let Connects::Form(form) = provider.connects() else {
            let message = format!("{} is connected by signing in", provider.name());
            return Err(refuse(Code::InvalidArgument, message));
        };
        let links_expire = match request.links() {
            StorageLinks::Expiring => true,
            StorageLinks::Permanent => false,
            StorageLinks::Unspecified => {
                return Err(refuse(Code::InvalidArgument, "links is required"));
            }
        };
        let account = accounts.create(provider.as_ref(), form, &request.fields, links_expire);
        let account = account.await.map_err(storage_refused)?;
        Ok(CreateStorageAccountResponse { account: Some(account_of(account)) })
    }

    async fn sign_in(&self, id: String) -> Result<StorageSignIn, Answer> {
        let found = self.open().await?.accounts.sign_in(&id);
        let (provider, state) =
            found.ok_or_else(|| refuse(Code::NotFound, "Unknown sign-in"))?;
        Ok(sign_in_of(id, provider, state))
    }

    async fn get_sign_in(
        self,
        request: GetStorageSignInRequest,
    ) -> Result<GetStorageSignInResponse, Answer> {
        Ok(GetStorageSignInResponse { sign_in: Some(self.sign_in(request.id).await?) })
    }

    async fn answer_sign_in(
        self,
        request: AnswerStorageSignInRequest,
    ) -> Result<AnswerStorageSignInResponse, Answer> {
        required(&request.code, "code")?;
        self.sign_in(request.id.clone()).await?;
        if !self.open().await?.accounts.answer_sign_in(&request.id, request.code) {
            let message = "This sign-in doesn't wait for a code. Start again.";
            return Err(refuse(Code::FailedPrecondition, message));
        }
        Ok(AnswerStorageSignInResponse {})
    }

    async fn delete_sign_in(
        self,
        request: DeleteStorageSignInRequest,
    ) -> Result<DeleteStorageSignInResponse, Answer> {
        if !self.open().await?.accounts.cancel_sign_in(&request.id) {
            return Err(refuse(Code::NotFound, "Unknown sign-in"));
        }
        Ok(DeleteStorageSignInResponse {})
    }

    async fn delete_account(
        self,
        request: DeleteStorageAccountRequest,
    ) -> Result<DeleteStorageAccountResponse, Answer> {
        let opened = self.open().await?;
        let account = opened.accounts.find(&request.id).map_err(failed)?;
        let account = account.ok_or_else(|| refuse(Code::NotFound, "Unknown account"))?;
        let shared = opened.shares.list().map_err(refused)?;
        match shared.iter().filter(|share| share.account == account.id).count() {
            0 => {}
            1 => {
                let message = "1 artifact is shared with this account. Stop sharing it first.";
                return Err(refuse(Code::FailedPrecondition, message));
            }
            count => {
                let message =
                    format!("{count} artifacts are shared with this account. Stop sharing them first.");
                return Err(refuse(Code::FailedPrecondition, message));
            }
        }
        opened.accounts.disconnect(&account).await.map_err(failed)?;
        Ok(DeleteStorageAccountResponse {})
    }

    async fn list_shares(self, request: ListSharesRequest) -> Result<ListSharesResponse, Answer> {
        let wanted = match request.document_id.as_str() {
            "" => None,
            id => Some(artifact(id)?),
        };
        let opened = self.open().await?;
        let mut shares = opened.shares.list().map_err(refused)?;
        if let Some((workspace, id)) = &wanted {
            shares.retain(|share| &share.workspace_id == workspace && &share.artifact_id == id);
        }
        let data_dir = opened.data_dir.to_string_lossy().into_owned();
        blocking(move || {
            let store = CanvasStore::new(&data_dir);
            let shares = shares.into_iter().map(|share| {
                // A project's missing artifacts folder doesn't hide what is
                // shared, since the person may want to stop that.
                let record = store.get_canvas(&share.workspace_id, &share.artifact_id);
                share_of(share, record.ok().flatten().as_ref())
            });
            Ok(ListSharesResponse { shares: shares.collect() })
        })
        .await
    }

    /// The artifact as it is now.
    async fn record(&self, workspace: &str, id: &str) -> Result<Json, Answer> {
        let data_dir = self.open().await?.data_dir.to_string_lossy().into_owned();
        let (workspace, id) = (workspace.to_owned(), id.to_owned());
        blocking(move || {
            let record = CanvasStore::new(&data_dir).get_canvas(&workspace, &id);
            record.map_err(unusable)?.ok_or_else(|| gone(&document_id(&workspace, &id)))
        })
        .await
    }

    async fn storage(&self, account: &str) -> Result<(accounts::StorageAccount, Storage), Answer> {
        let accounts = &self.open().await?.accounts;
        let account = accounts.find(account).map_err(failed)?.ok_or_else(|| {
            refuse(Code::FailedPrecondition, "The storage account isn't connected. Connect it again.")
        })?;
        let storage = accounts.storage(&account).await.map_err(storage_refused)?;
        Ok((account, storage))
    }

    /// The storage that an artifact is shared with.
    async fn shared_with(&self, workspace: &str, id: &str) -> Result<Storage, Answer> {
        let share = self.open().await?.shares.find(workspace, id).map_err(refused)?;
        let share = share.ok_or_else(|| refused(ShareError::NotShared))?;
        Ok(self.storage(&share.account).await?.1)
    }

    async fn create_share(
        self,
        request: CreateShareRequest,
    ) -> Result<CreateShareResponse, Answer> {
        let (workspace, id) = artifact(&request.document_id)?;
        let (account, storage) = self.storage(&request.account_id).await?;
        let audience = match request.audience() {
            ShareAudience::Unspecified => account.audiences.first().copied(),
            asked => account.audiences.iter().copied().find(|who| audience_of(*who) == asked),
        };
        let audience = audience.ok_or_else(|| {
            refuse(Code::InvalidArgument, "This account can't share with the people you chose")
        })?;
        let record = self.record(&workspace, &id).await?;
        let file = shown(&record, storage.as_ref()).await?;
        let shares = &self.open().await?.shares;
        let share = shares.share(storage.as_ref(), &workspace, &record, file, audience).await;
        let share = share_of(share.map_err(refused)?, Some(&record));
        Ok(CreateShareResponse { share: Some(share) })
    }

    async fn update_share(
        self,
        request: UpdateShareRequest,
    ) -> Result<UpdateShareResponse, Answer> {
        let (workspace, id) = artifact(&request.document_id)?;
        let storage = self.shared_with(&workspace, &id).await?;
        let record = self.record(&workspace, &id).await?;
        let file = shown(&record, storage.as_ref()).await?;
        let shares = &self.open().await?.shares;
        let share = shares.update(storage.as_ref(), &workspace, &record, file).await;
        let share = share_of(share.map_err(refused)?, Some(&record));
        Ok(UpdateShareResponse { share: Some(share) })
    }

    async fn renew_share(self, request: RenewShareRequest) -> Result<RenewShareResponse, Answer> {
        let (workspace, id) = artifact(&request.document_id)?;
        let storage = self.shared_with(&workspace, &id).await?;
        let opened = self.open().await?;
        let share = opened.shares.renew(storage.as_ref(), &workspace, &id).await;
        let share = share.map_err(refused)?;
        let data_dir = opened.data_dir.to_string_lossy().into_owned();
        let share = blocking(move || {
            let record = CanvasStore::new(&data_dir).get_canvas(&workspace, &id);
            Ok(share_of(share, record.ok().flatten().as_ref()))
        });
        Ok(RenewShareResponse { share: Some(share.await?) })
    }

    async fn delete_share(
        self,
        request: DeleteShareRequest,
    ) -> Result<DeleteShareResponse, Answer> {
        let (workspace, id) = artifact(&request.document_id)?;
        let storage = self.shared_with(&workspace, &id).await?;
        let shares = &self.open().await?.shares;
        shares.stop(storage.as_ref(), &workspace, &id).await.map_err(refused)?;
        Ok(DeleteShareResponse {})
    }
}
