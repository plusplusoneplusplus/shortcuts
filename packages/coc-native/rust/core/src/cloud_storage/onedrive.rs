//! OneDrive, through Microsoft Graph. Files go to CoC's app folder
//! (`special/approot`), which Graph makes on first use.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use reqwest::{header, Method, RequestBuilder, StatusCode};
use serde_json::{json, Value};

use super::StorageErrorKind as Kind;
use super::{Audience, CloudStorage, Link, StorageError, Stored, TokenSource, Upload};

pub const PROVIDER: &str = "onedrive";
const GRAPH: &str = "https://graph.microsoft.com/v1.0";
/// Enough for the largest artifact on a slow connection.
const TIMEOUT: Duration = Duration::from_secs(180);
/// UTF-16 units; OneDrive takes 400 for a whole path.
const MAX_TITLE: usize = 120;
/// File names Windows keeps for devices, which OneDrive refuses.
const DEVICES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Owner {
    /// Their sign-in name, such as an e-mail address.
    pub login: String,
    pub name: String,
}

pub struct OneDrive {
    account: String,
    tokens: Arc<dyn TokenSource>,
    base: String,
    http: reqwest::Client,
}

impl OneDrive {
    pub fn new(account: impl Into<String>, tokens: Arc<dyn TokenSource>) -> Stored<Self> {
        Self::at(GRAPH, account, tokens)
    }

    /// Graph at another address, such as a mock's.
    pub fn at(
        base: &str,
        account: impl Into<String>,
        tokens: Arc<dyn TokenSource>,
    ) -> Stored<Self> {
        // No redirect, so a token never goes to another host.
        let http = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| StorageError::new(Kind::Unavailable, "HTTP client unavailable"))?;
        Ok(Self { account: account.into(), tokens, base: base.to_owned(), http })
    }

    /// Whose account it is.
    pub async fn owner(&self) -> Stored<Owner> {
        let path = "/me?$select=displayName,userPrincipalName";
        let me = self.call(Method::GET, path, |request| request).await?;
        let login = me["userPrincipalName"].as_str().ok_or_else(unexpected)?;
        let name = me["displayName"].as_str().unwrap_or_default();
        Ok(Owner { login: login.to_owned(), name: name.to_owned() })
    }

    /// Graph's answer, `Null` when it has none. A refused token is renewed
    /// once.
    async fn call(
        &self,
        method: Method,
        path: &str,
        body: impl Fn(RequestBuilder) -> RequestBuilder,
    ) -> Stored<Value> {
        let mut renew = false;
        loop {
            let token = self.tokens.token(renew).await?;
            let request = self.http.request(method.clone(), format!("{}{path}", self.base));
            let answer = body(request.bearer_auth(token)).send().await.map_err(unreachable)?;
            let status = answer.status();
            if status == StatusCode::UNAUTHORIZED && !renew {
                renew = true;
                continue;
            }
            let text = answer.text().await.map_err(unreachable)?;
            let value = serde_json::from_str(&text).unwrap_or(Value::Null);
            return if status.is_success() { Ok(value) } else { Err(refused(status, &value)) };
        }
    }

    async fn remove(&self, path: &str) -> Stored<()> {
        match self.call(Method::DELETE, path, |request| request).await {
            Err(error) if error.kind != Kind::NotFound => Err(error),
            _ => Ok(()),
        }
    }
}

#[async_trait]
impl CloudStorage for OneDrive {
    fn provider(&self) -> &'static str {
        PROVIDER
    }

    fn account(&self) -> &str {
        &self.account
    }

    /// Only a work or school account has an organization.
    async fn audiences(&self) -> Stored<Vec<Audience>> {
        let drive =
            self.call(Method::GET, "/me/drive?$select=driveType", |request| request).await?;
        match drive["driveType"].as_str() {
            Some("personal") => Ok(vec![Audience::Anyone]),
            Some("business") => Ok(vec![Audience::Organization, Audience::Anyone]),
            _ => Err(unexpected()),
        }
    }

    async fn upload(&self, file: &Upload) -> Stored<String> {
        let name = encode(&file_name(&file.title, &file.extension));
        let path = format!(
            "/me/drive/special/approot:/{name}:/content?@microsoft.graph.conflictBehavior=rename"
        );
        let item = self
            .call(Method::PUT, &path, |request| {
                request
                    .header(header::CONTENT_TYPE, file.content_type.as_str())
                    .body(file.bytes.clone())
            })
            .await?;
        item["id"].as_str().map(str::to_owned).ok_or_else(unexpected)
    }

    async fn replace(&self, file_id: &str, content_type: &str, bytes: &[u8]) -> Stored<()> {
        let path = format!("/me/drive/items/{}/content", encode(file_id));
        self.call(Method::PUT, &path, |request| {
            request.header(header::CONTENT_TYPE, content_type).body(bytes.to_vec())
        })
        .await?;
        Ok(())
    }

    async fn create_link(&self, file_id: &str, audience: Audience) -> Stored<Link> {
        let scope = match audience {
            Audience::Anyone => "anonymous",
            Audience::Organization => "organization",
        };
        let path = format!("/me/drive/items/{}/createLink", encode(file_id));
        let body = json!({ "type": "view", "scope": scope }).to_string();
        let made = self
            .call(Method::POST, &path, |request| {
                request.header(header::CONTENT_TYPE, "application/json").body(body.clone())
            })
            .await?;
        let id = made["id"].as_str().ok_or_else(unexpected)?;
        let link = &made["link"];
        // A mock on this computer has plain HTTP links.
        let is_mock = !self.base.starts_with("https://");
        let url = link["webUrl"].as_str().filter(|url| is_mock || url.starts_with("https://"));
        // A link for others than the person chose must not stay.
        let (Some(url), true) = (url, link["scope"] == scope && link["type"] == "view") else {
            self.remove_link(file_id, id).await?;
            return Err(StorageError::new(
                Kind::Forbidden,
                "OneDrive made another kind of link than the one asked for, so it was removed",
            ));
        };
        Ok(Link { id: id.to_owned(), url: url.to_owned(), audience })
    }

    async fn remove_link(&self, file_id: &str, link_id: &str) -> Stored<()> {
        let (file, link) = (encode(file_id), encode(link_id));
        self.remove(&format!("/me/drive/items/{file}/permissions/{link}")).await
    }

    async fn delete(&self, file_id: &str) -> Stored<()> {
        self.remove(&format!("/me/drive/items/{}", encode(file_id))).await
    }
}

/// The transport's error would name the address, which may hold an id.
fn unreachable(error: reqwest::Error) -> StorageError {
    let what = if error.is_timeout() { "took too long to answer" } else { "can't be reached" };
    StorageError::new(Kind::Unavailable, format!("OneDrive {what}"))
}

fn unexpected() -> StorageError {
    StorageError::new(Kind::Unavailable, "OneDrive gave an answer CoC doesn't understand")
}

/// Graph's `{ error: { code } }`. Its message may name files, so only the code
/// is told.
fn refused(status: StatusCode, body: &Value) -> StorageError {
    let code = body["error"]["code"].as_str().unwrap_or_default();
    let (kind, what) = match status.as_u16() {
        401 => (Kind::SignIn, "needs you to sign in again"),
        403 => (Kind::Forbidden, "doesn't allow this; an organization can turn such links off"),
        404 => (Kind::NotFound, "no longer has the file"),
        429 => (Kind::Busy, "is busy; try again in a few minutes"),
        507 => (Kind::Full, "is full"),
        400..=499 => (Kind::Invalid, "refused the request"),
        _ => (Kind::Unavailable, "failed; try again later"),
    };
    let is_code = !code.is_empty() && code.chars().all(|c| c.is_ascii_alphanumeric());
    let code = if is_code { format!(" ({code})") } else { String::new() };
    StorageError::new(kind, format!("OneDrive {what}{code}"))
}

/// One path segment.
fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                char::from(byte).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

/// A name OneDrive accepts.
fn file_name(title: &str, extension: &str) -> String {
    let clean: String = title
        .chars()
        .map(|c| if c.is_control() || "\"*:<>?/\\|#%~".contains(c) { ' ' } else { c })
        .collect();
    let mut stem = String::new();
    let mut units = 0;
    for c in clean.split_whitespace().collect::<Vec<_>>().join(" ").chars() {
        units += c.len_utf16();
        if units > MAX_TITLE {
            break;
        }
        stem.push(c);
    }
    let stem = stem.trim_matches(|c: char| c == ' ' || c == '.');
    // `CON.tar.md` is a device's name too.
    let first = stem.split('.').next().unwrap_or_default().trim_end().to_uppercase();
    let numbered = first.strip_prefix("COM").or_else(|| first.strip_prefix("LPT"));
    let is_device = DEVICES.contains(&first.as_str())
        || numbered.is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit());
    if stem.is_empty() || is_device || stem.to_lowercase().contains("_vti_") {
        return format!("Artifact.{extension}");
    }
    format!("{stem}.{extension}")
}

#[cfg(test)]
mod tests {
    use mock_onedrive::{PERSONAL, WORK};

    use super::super::mocked::{drive_of, mock};
    use super::*;

    fn file(title: &str) -> Upload {
        Upload {
            title: title.into(),
            extension: "md".into(),
            content_type: "text/markdown".into(),
            bytes: b"# One".to_vec(),
        }
    }

    #[test]
    fn names_are_ones_onedrive_accepts() {
        for (title, name) in [
            ("Q3 plan", "Q3 plan.md"),
            ("a/b: \"c\"? 50%#", "a b c 50.md"),
            (" ..notes.. ", "notes.md"),
            ("季度计划", "季度计划.md"),
            ("con", "Artifact.md"),
            ("LPT1.old", "Artifact.md"),
            ("Contents", "Contents.md"),
            ("", "Artifact.md"),
            ("../..", "Artifact.md"),
        ] {
            assert_eq!(file_name(title, "md"), name, "{title}");
        }
        assert_eq!(file_name(&"😀".repeat(200), "md"), format!("{}.md", "😀".repeat(60)));
    }

    #[tokio::test]
    async fn a_file_is_stored_linked_changed_and_deleted() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        assert_eq!(drive.audiences().await.unwrap(), [Audience::Anyone]);
        let owner = drive.owner().await.unwrap();
        assert_eq!((owner.login.as_str(), owner.name.as_str()), (PERSONAL.login, PERSONAL.name));

        let first = drive.upload(&file("Plan #1")).await.unwrap();
        let second = drive.upload(&file("Plan #1")).await.unwrap();
        assert_ne!(first, second);
        assert_eq!(fake.state().names(), ["Plan 1.md", "Plan 1 1.md"]);

        let link = drive.create_link(&first, Audience::Anyone).await.unwrap();
        assert_eq!(fake.state().opened(&link.url).unwrap(), b"# One");
        drive.replace(&first, "text/markdown", b"# Two").await.unwrap();
        assert_eq!(fake.state().opened(&link.url).unwrap(), b"# Two");

        for _ in 0..2 {
            drive.remove_link(&first, &link.id).await.unwrap();
        }
        assert_eq!(fake.state().opened(&link.url), None);
        for _ in 0..2 {
            drive.delete(&first).await.unwrap();
        }
        assert_eq!(fake.state().names(), ["Plan 1 1.md"]);
        let gone = drive.replace(&first, "text/markdown", b"").await.unwrap_err();
        assert_eq!(gone.kind, Kind::NotFound);
    }

    #[tokio::test]
    async fn a_work_account_shares_with_its_organization_first() {
        let fake = mock().await;
        let audiences = drive_of(&fake, &WORK).audiences().await.unwrap();
        assert_eq!(audiences, [Audience::Organization, Audience::Anyone]);
    }

    #[tokio::test]
    async fn a_link_for_others_than_asked_is_removed() {
        let fake = mock().await;
        let drive = drive_of(&fake, &WORK);
        let id = drive.upload(&file("Plan")).await.unwrap();
        fake.state().trouble.widen_links = true;
        let refused = drive.create_link(&id, Audience::Organization).await.unwrap_err();
        assert_eq!(refused.kind, Kind::Forbidden);
        assert_eq!(fake.state().link_count(), 0);
    }

    #[tokio::test]
    async fn a_refused_token_is_renewed_once() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        drive.audiences().await.unwrap();
        fake.state().expire_tokens();
        drive.audiences().await.unwrap();

        fake.state().trouble.fail = Some(("GET", 401));
        let refused = drive.audiences().await.unwrap_err();
        assert_eq!(refused.kind, Kind::SignIn);
    }

    #[tokio::test]
    async fn failures_say_what_happened_and_nothing_private() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        for (status, kind) in [
            (403, Kind::Forbidden),
            (429, Kind::Busy),
            (507, Kind::Full),
            (400, Kind::Invalid),
            (503, Kind::Unavailable),
            (302, Kind::Unavailable),
        ] {
            fake.state().trouble.fail = Some(("PUT", status));
            let error = drive.upload(&file("Secret plan")).await.unwrap_err();
            assert_eq!(error.kind, kind, "{status}");
            assert!(error.message.ends_with("(someCode)"), "{error}");
            assert!(!error.message.contains("Secret"), "{error}");
        }
        let nowhere = OneDrive { base: "http://127.0.0.1:1".into(), ..drive };
        let error = nowhere.delete("secret-id").await.unwrap_err();
        assert_eq!((error.kind, error.message.as_str()), {
            (Kind::Unavailable, "OneDrive can't be reached")
        });
    }
}
