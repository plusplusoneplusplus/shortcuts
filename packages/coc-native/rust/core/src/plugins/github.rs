//! Reads GitHub repos for plugins and marketplaces over REST (no gh, no git,
//! no SSH), each with the token its caller picks for that repo.

use std::time::Duration;

use super::{js_string, truthy, Json, PluginError, PluginErrorKind};
use crate::github::request::encode_uri_component;
use crate::providers::github::github_api_base;

const TIMEOUT: Duration = Duration::from_secs(60);
/// GitHub caps tarballs well above this; plugins are small.
pub const MAX_BYTES: usize = 256 * 1024 * 1024;

/// The account to read a repo with; no token means anonymous access.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RepoToken {
    pub token: Option<String>,
    pub login: Option<String>,
}

/// `body` is `None` when it is larger than [`MAX_BYTES`].
pub struct HttpAnswer {
    pub status: u16,
    pub body: Option<Vec<u8>>,
}

/// What a store call needs from outside. Calls block; a preview reads several
/// files at once from its own threads.
pub trait PluginHost: Sync {
    /// The token for `https://<host>/<owner>/<repo>`. An account that was
    /// chosen but is not signed in is an error, never another account.
    fn token(&self, remote_url: &str) -> Result<RepoToken, PluginError>;
    /// GET, redirects followed.
    fn get(&self, url: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Repo {
    pub host: String,
    pub owner: String,
    pub repo: String,
}

impl Repo {
    /// From `{ host, owner, repo }`.
    pub fn from_json(value: &Json) -> Self {
        Self {
            host: js_string(value.get("host")),
            owner: js_string(value.get("owner")),
            repo: js_string(value.get("repo")),
        }
    }

    pub fn name(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }

    fn get(
        &self,
        host: &dyn PluginHost,
        api_path: &str,
        accept: &str,
    ) -> Result<(Vec<u8>, Option<String>), PluginError> {
        let name = self.name();
        let RepoToken { token, login } = host.token(&format!("https://{}/{name}", self.host))?;
        let mut headers = vec![
            ("Accept", accept.to_owned()),
            ("X-GitHub-Api-Version", "2022-11-28".to_owned()),
            ("User-Agent", "coc-plugins".to_owned()),
        ];
        if let Some(token) = token.filter(|t| !t.is_empty()) {
            headers.push(("Authorization", format!("Bearer {token}")));
        }
        let url = format!(
            "{}/repos/{}/{}{api_path}",
            github_api_base(&self.host),
            encode_uri_component(&self.owner),
            encode_uri_component(&self.repo)
        );
        let answer = host.get(&url, &headers)?;
        let login = login.filter(|l| !l.is_empty());
        if !(200..300).contains(&answer.status) {
            return Err(access_error(name, answer.status, login.as_deref()));
        }
        let body = answer.body.ok_or_else(|| {
            PluginError::other(format!("{name} is larger than {} MB", MAX_BYTES / 1024 / 1024))
        })?;
        Ok((body, login))
    }

    fn get_json(
        &self,
        host: &dyn PluginHost,
        api_path: &str,
    ) -> Result<(Option<Json>, Option<String>), PluginError> {
        let (body, login) = self.get(host, api_path, "application/vnd.github+json")?;
        Ok((Json::parse(&String::from_utf8_lossy(&body)), login))
    }

    /// Commit sha for `reference` (branch, tag or sha), or for the default
    /// branch, and the login that read it.
    pub fn resolve_sha(
        &self,
        host: &dyn PluginHost,
        reference: Option<&str>,
    ) -> Result<(String, Option<String>), PluginError> {
        let target = reference.unwrap_or("HEAD");
        let (body, login) =
            self.get_json(host, &format!("/commits/{}", encode_uri_component(target)))?;
        let sha = body.as_ref().and_then(|b| b.get("sha")).and_then(Json::as_str);
        match sha.filter(|s| s.len() == 40 && s.bytes().all(|b| b"0123456789abcdef".contains(&b))) {
            Some(sha) => Ok((sha.to_owned(), login)),
            None => Err(PluginError::other(format!(
                "GitHub returned no commit for {}@{target}",
                self.name()
            ))),
        }
    }

    /// Every path in the repo at `sha`, or `None` when GitHub cut the list short.
    pub fn tree(&self, host: &dyn PluginHost, sha: &str) -> Result<Option<Vec<Json>>, PluginError> {
        let (body, _) = self.get_json(host, &format!("/git/trees/{sha}?recursive=1"))?;
        Ok(body
            .filter(|b| !truthy(b.get("truncated")))
            .and_then(|b| b.get("tree").and_then(Json::as_array).map(<[Json]>::to_vec)))
    }

    /// One file's content at `sha`.
    pub fn file(
        &self,
        host: &dyn PluginHost,
        sha: &str,
        path: &str,
    ) -> Result<Vec<u8>, PluginError> {
        let encoded = path.split('/').map(encode_uri_component).collect::<Vec<_>>().join("/");
        let api_path = format!("/contents/{encoded}?ref={sha}");
        Ok(self.get(host, &api_path, "application/vnd.github.raw+json")?.0)
    }

    /// Gzipped tarball of the repo at `sha`.
    pub fn tarball(&self, host: &dyn PluginHost, sha: &str) -> Result<Vec<u8>, PluginError> {
        Ok(self.get(host, &format!("/tarball/{sha}"), "application/vnd.github+json")?.0)
    }
}

fn access_error(repo: String, status: u16, login: Option<&str>) -> PluginError {
    let message = if matches!(status, 401 | 403 | 404) {
        let tried = login.map(|l| format!(" (tried {l})")).unwrap_or_default();
        format!("No connected account can read {repo}{tried}. Connect an account that has access in Settings > Accounts.")
    } else {
        format!("GitHub returned HTTP {status} for {repo}")
    };
    PluginError { kind: PluginErrorKind::Access { repo, status }, message }
}

/// [`PluginHost::get`] over the network (rustls). The token is dropped when
/// GitHub redirects to another host.
pub async fn http_get(url: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError> {
    let fail = |error: reqwest::Error| {
        let mut cause: &dyn std::error::Error = &error;
        while let Some(source) = cause.source() {
            cause = source;
        }
        PluginError::other(format!("Could not download from GitHub: {cause}"))
    };
    let client = reqwest::Client::builder().timeout(TIMEOUT).build().map_err(fail)?;
    let mut request = client.get(url);
    for (name, value) in headers {
        request = request.header(*name, value);
    }
    let mut response = request.send().await.map_err(fail)?;
    let status = response.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(fail)? {
        if body.len() + chunk.len() > MAX_BYTES {
            return Ok(HttpAnswer { status, body: None });
        }
        body.extend_from_slice(&chunk);
    }
    Ok(HttpAnswer { status, body: Some(body) })
}
