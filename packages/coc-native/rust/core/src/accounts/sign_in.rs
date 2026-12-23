//! Which ways to connect a GitHub account this server can offer.

use std::path::Path;

use super::{items, old_github_token};
use crate::ralph::json::Js;
use crate::voice::js::trim;

/// Client id of CoC's GitHub OAuth App (device flow enabled). Not a secret.
const COC_GITHUB_CLIENT_ID: &str = "";
/// Overrides it, e.g. for a GitHub Enterprise app.
pub const GITHUB_CLIENT_ID_ENV: &str = "COC_GITHUB_CLIENT_ID";

/// The OAuth App to sign in with; `configured` is [`GITHUB_CLIENT_ID_ENV`]'s value.
pub fn github_client_id(configured: Option<&str>) -> Option<String> {
    [trim(configured.unwrap_or_default()), COC_GITHUB_CLIENT_ID]
        .into_iter()
        .find(|id| !id.is_empty())
        .map(str::to_owned)
}

/// Whether the single GitHub token older versions kept in `providers.json` can
/// be offered for import: it is there, and `file` has no GitHub account.
pub fn legacy_github_token_offered(data_dir: &Path, file: &Js) -> bool {
    let github = Js::str("github");
    !items(&file.prop("accounts")).iter().any(|a| a.prop("provider").strict_eq(&github))
        && old_github_token(data_dir).is_some()
}
