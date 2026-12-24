//! Artifacts a person shared through their cloud storage.
//!
//! A share is a copy: it changes only when the person updates it. The list is
//! `<dataDir>/artifact-shares.json`, apart from the artifacts, so it doesn't
//! matter where a project keeps those. A damaged list is an error and is never
//! overwritten, since it may be the only trace of a file that others can open.
//!
//! One process writes the list, one operation at a time. An operation must run
//! to its end once it began: run it in a task of its own, not in a request that
//! ends when its caller leaves.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use super::{Audience, CloudStorage, Link, StorageError, Upload};
use crate::canvas::file::ArtifactFile;
use crate::canvas::{fsx, js};
use crate::transcripts::json::{field_str, Json};

pub const SHARES_FILE: &str = "artifact-shares.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Share {
    pub workspace_id: String,
    pub artifact_id: String,
    pub provider: String,
    pub account: String,
    pub file_id: String,
    /// The artifact's revision that the copy shows.
    pub revision: u64,
    /// `None` when sharing stopped halfway, and the copy could not be deleted
    /// either; [`Shares::stop`] deletes it.
    pub link: Option<Link>,
}

impl Share {
    fn is_of(&self, workspace_id: &str, artifact_id: &str) -> bool {
        self.workspace_id == workspace_id && self.artifact_id == artifact_id
    }

    /// Whether the artifact changed since.
    pub fn is_out_of_date(&self, record: &Json) -> bool {
        revision(record) != Some(self.revision)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShareError {
    Storage(StorageError),
    AlreadyShared,
    NotShared,
    /// Shared with another account or provider than the one at hand.
    OtherAccount,
    /// Its link doesn't end by itself.
    StaysValid,
    /// An artifact that can't be read.
    NotShareable,
    /// The list can't be read or written.
    List(String),
}

impl std::fmt::Display for ShareError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Storage(error) => error.fmt(f),
            Self::AlreadyShared => f.write_str("This artifact is already shared"),
            Self::NotShared => f.write_str("This artifact isn't shared"),
            Self::OtherAccount => f.write_str("This artifact was shared with another account"),
            Self::StaysValid => f.write_str("This link doesn't end, so it needs no new one"),
            Self::NotShareable => f.write_str("This can't be shared"),
            Self::List(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ShareError {}

impl From<StorageError> for ShareError {
    fn from(error: StorageError) -> Self {
        Self::Storage(error)
    }
}

#[derive(Default, Serialize, Deserialize)]
struct List {
    shares: Vec<Share>,
}

pub struct Shares {
    file: PathBuf,
    changing: Mutex<()>,
}

impl Shares {
    pub fn new(data_dir: &Path) -> Self {
        Self { file: data_dir.join(SHARES_FILE), changing: Mutex::new(()) }
    }

    /// Everything that is shared, oldest first.
    pub fn list(&self) -> Result<Vec<Share>, ShareError> {
        let failed = |why: String| ShareError::List(format!("Can't read {SHARES_FILE}: {why}"));
        match std::fs::read(&self.file) {
            Ok(text) => serde_json::from_slice::<List>(&text)
                .map(|list| list.shares)
                .map_err(|error| failed(error.to_string())),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(failed(error.to_string())),
        }
    }

    pub fn find(&self, workspace_id: &str, artifact_id: &str) -> Result<Option<Share>, ShareError> {
        Ok(self.list()?.into_iter().find(|share| share.is_of(workspace_id, artifact_id)))
    }

    /// Stores `file`, which shows `record`, and makes a link to it. When the link fails,
    /// the copy goes again.
    pub async fn share(
        &self,
        storage: &dyn CloudStorage,
        workspace_id: &str,
        record: &Json,
        file: ArtifactFile<'_>,
        audience: Audience,
    ) -> Result<Share, ShareError> {
        let _changing = self.changing.lock().await;
        let artifact_id = field_str(Some(record), "id").ok_or(ShareError::NotShareable)?;
        let revision = revision(record).ok_or(ShareError::NotShareable)?;
        if self.find(workspace_id, artifact_id)?.is_some() {
            return Err(ShareError::AlreadyShared);
        }
        let upload = Upload {
            title: field_str(Some(record), "title").unwrap_or_default().to_owned(),
            extension: file.extension.to_owned(),
            content_type: file.content_type.to_owned(),
            bytes: file.bytes,
        };
        let mut share = Share {
            workspace_id: workspace_id.to_owned(),
            artifact_id: artifact_id.to_owned(),
            provider: storage.provider().to_owned(),
            account: storage.account().to_owned(),
            file_id: storage.upload(&upload).await?,
            revision,
            link: None,
        };
        // Listed before anyone can open it.
        let made = match self.put(&share) {
            Ok(()) => storage.create_link(&share.file_id, audience).await.map_err(Into::into),
            Err(error) => Err(error),
        };
        let listed = made.and_then(|link| {
            share.link = Some(link);
            self.put(&share)
        });
        if let Err(error) = listed {
            // Deleting the copy ends its links too. If that fails, the copy
            // stays listed for `stop`.
            if storage.delete(&share.file_id).await.is_ok() {
                self.remove(&share)?;
            }
            return Err(error);
        }
        Ok(share)
    }

    /// Makes the shared copy show `record` as it is now, as `file`. The link stays.
    pub async fn update(
        &self,
        storage: &dyn CloudStorage,
        workspace_id: &str,
        record: &Json,
        file: ArtifactFile<'_>,
    ) -> Result<Share, ShareError> {
        let _changing = self.changing.lock().await;
        let artifact_id = field_str(Some(record), "id").ok_or(ShareError::NotShareable)?;
        let mut share = self.of_account(storage, workspace_id, artifact_id)?;
        if share.link.is_none() {
            return Err(ShareError::NotShared);
        }
        share.revision = revision(record).ok_or(ShareError::NotShareable)?;
        storage.replace(&share.file_id, file.content_type, &file.bytes).await?;
        self.put(&share)?;
        Ok(share)
    }

    /// Makes a new link in place of one that ends by itself, or that is from
    /// before the account's links did. An old one works until its end.
    pub async fn renew(
        &self,
        storage: &dyn CloudStorage,
        workspace_id: &str,
        artifact_id: &str,
    ) -> Result<Share, ShareError> {
        let _changing = self.changing.lock().await;
        let mut share = self.of_account(storage, workspace_id, artifact_id)?;
        let link = share.link.as_ref().ok_or(ShareError::NotShared)?;
        if link.expires_at.is_none() && !storage.links_expire() {
            return Err(ShareError::StaysValid);
        }
        share.link = Some(storage.create_link(&share.file_id, link.audience).await?);
        self.put(&share)?;
        Ok(share)
    }

    /// Removes the link, then the copy. After a failure it can be called again.
    pub async fn stop(
        &self,
        storage: &dyn CloudStorage,
        workspace_id: &str,
        artifact_id: &str,
    ) -> Result<(), ShareError> {
        let _changing = self.changing.lock().await;
        let share = self.of_account(storage, workspace_id, artifact_id)?;
        if let Some(link) = &share.link {
            storage.remove_link(&share.file_id, &link.id).await?;
        }
        storage.delete(&share.file_id).await?;
        self.remove(&share)
    }

    fn of_account(
        &self,
        storage: &dyn CloudStorage,
        workspace_id: &str,
        artifact_id: &str,
    ) -> Result<Share, ShareError> {
        let share = self.find(workspace_id, artifact_id)?.ok_or(ShareError::NotShared)?;
        if share.provider != storage.provider() || share.account != storage.account() {
            return Err(ShareError::OtherAccount);
        }
        Ok(share)
    }

    fn put(&self, share: &Share) -> Result<(), ShareError> {
        let mut shares = self.list()?;
        let known = shares.iter_mut().find(|s| s.is_of(&share.workspace_id, &share.artifact_id));
        match known {
            Some(known) => *known = share.clone(),
            None => shares.push(share.clone()),
        }
        self.write(shares)
    }

    fn remove(&self, share: &Share) -> Result<(), ShareError> {
        let mut shares = self.list()?;
        shares.retain(|known| !known.is_of(&share.workspace_id, &share.artifact_id));
        self.write(shares)
    }

    fn write(&self, shares: Vec<Share>) -> Result<(), ShareError> {
        let failed = |why: String| ShareError::List(format!("Can't write {SHARES_FILE}: {why}"));
        let text = serde_json::to_vec_pretty(&List { shares })
            .map_err(|error| failed(error.to_string()))?;
        fsx::write_file_atomic(&self.file.to_string_lossy(), &text)
            .map_err(|error| failed(error.message))
    }
}

fn revision(record: &Json) -> Option<u64> {
    let revision = js::to_number(record.get("revision"));
    (revision.fract() == 0.0 && revision >= 1.0).then_some(revision as u64)
}

#[cfg(test)]
mod tests {
    use mock_onedrive::{PERSONAL, WORK};

    use crate::canvas::file::artifact_file;

    use super::super::mocked::{drive_of, mock};
    use super::super::StorageErrorKind;
    use super::*;

    const WS: &str = "ws";

    fn artifact(revision: u64, content: &str) -> Json {
        let record = serde_json::json!({
            "id": "plan-1", "type": "markdown", "title": "Plan",
            "revision": revision, "content": content,
        });
        Json::parse(&record.to_string()).unwrap()
    }

    fn file(record: &Json) -> ArtifactFile<'_> {
        artifact_file(record).unwrap()
    }

    fn setup() -> (tempfile::TempDir, Shares) {
        let dir = tempfile::tempdir().unwrap();
        let shares = Shares::new(dir.path());
        (dir, shares)
    }

    #[tokio::test]
    async fn an_artifact_is_shared_updated_and_no_longer_shared() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        let (dir, shares) = setup();
        let first = artifact(1, "# One");
        let share = shares.share(&drive, WS, &first, file(&first), Audience::Anyone).await.unwrap();
        let url = share.link.clone().unwrap().url;
        assert_eq!(fake.state().opened(&url).unwrap(), b"# One");
        let again = shares.share(&drive, WS, &first, file(&first), Audience::Anyone).await;
        assert_eq!(again, Err(ShareError::AlreadyShared));

        // A change reaches the copy only when the person updates it.
        let second = artifact(2, "# Two");
        let known = Shares::new(dir.path()).find(WS, "plan-1").unwrap().unwrap();
        assert_eq!(known, share);
        assert!(!known.is_out_of_date(&first) && known.is_out_of_date(&second));
        assert_eq!(fake.state().opened(&url).unwrap(), b"# One");
        let updated = shares.update(&drive, WS, &second, file(&second)).await.unwrap();
        assert!(!updated.is_out_of_date(&second));
        assert_eq!(updated.link, share.link);
        assert_eq!(fake.state().opened(&url).unwrap(), b"# Two");

        shares.stop(&drive, WS, "plan-1").await.unwrap();
        assert_eq!(fake.state().opened(&url), None);
        assert!(fake.state().names().is_empty());
        assert_eq!(shares.list().unwrap(), []);
        assert_eq!(shares.stop(&drive, WS, "plan-1").await, Err(ShareError::NotShared));
    }

    #[tokio::test]
    async fn the_same_id_in_two_workspaces_is_two_shares() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        let (_dir, shares) = setup();
        let record = artifact(1, "# One");
        let (one, two) = tokio::join!(
            shares.share(&drive, "a", &record, file(&record), Audience::Anyone),
            shares.share(&drive, "b", &record, file(&record), Audience::Anyone),
        );
        assert_ne!(one.unwrap().file_id, two.unwrap().file_id);
        shares.stop(&drive, "a", "plan-1").await.unwrap();
        assert_eq!(shares.list().unwrap().len(), 1);
        assert!(shares.find("b", "plan-1").unwrap().is_some());
    }

    #[tokio::test]
    async fn a_link_that_fails_leaves_no_copy() {
        let fake = mock().await;
        let drive = drive_of(&fake, &WORK);
        let (_dir, shares) = setup();
        fake.state().trouble.fail_links = Some(403);
        let record = artifact(1, "x");
        let refused = shares.share(&drive, WS, &record, file(&record), Audience::Anyone).await;
        let Err(ShareError::Storage(error)) = refused else { panic!("{refused:?}") };
        assert_eq!(error.kind, StorageErrorKind::Forbidden);
        assert!(fake.state().names().is_empty());
        assert_eq!(shares.list().unwrap(), []);
    }

    #[tokio::test]
    async fn a_copy_that_could_not_be_deleted_stays_listed() {
        let fake = mock().await;
        let drive = drive_of(&fake, &PERSONAL);
        let (_dir, shares) = setup();
        let record = artifact(1, "x");
        fake.state().trouble.fail_links = Some(503);
        fake.state().trouble.fail = Some(("DELETE", 503));
        shares.share(&drive, WS, &record, file(&record), Audience::Anyone).await.unwrap_err();
        assert_eq!(shares.find(WS, "plan-1").unwrap().unwrap().link, None);
        assert_eq!(
            shares.update(&drive, WS, &record, file(&record)).await,
            Err(ShareError::NotShared)
        );
        shares.stop(&drive, WS, "plan-1").await.unwrap_err();

        fake.state().trouble.fail = None;
        shares.stop(&drive, WS, "plan-1").await.unwrap();
        assert!(fake.state().names().is_empty());
        assert_eq!(shares.list().unwrap(), []);
    }

    #[tokio::test]
    async fn only_the_account_that_shared_it_changes_a_share() {
        let fake = mock().await;
        let (_dir, shares) = setup();
        let record = artifact(1, "x");
        shares
            .share(&drive_of(&fake, &PERSONAL), WS, &record, file(&record), Audience::Anyone)
            .await
            .unwrap();
        let other = drive_of(&fake, &WORK);
        let update = shares.update(&other, WS, &record, file(&record)).await;
        assert_eq!(update, Err(ShareError::OtherAccount));
        assert_eq!(shares.stop(&other, WS, "plan-1").await, Err(ShareError::OtherAccount));
        assert_eq!(fake.state().link_count(), 1);
    }

    #[tokio::test]
    async fn a_damaged_list_is_an_error_and_stays_as_it_is() {
        let fake = mock().await;
        let (dir, shares) = setup();
        let (list, record) = (dir.path().join(SHARES_FILE), artifact(1, "x"));
        std::fs::write(&list, "{ \"shares\": [").unwrap();
        let refused = shares
            .share(&drive_of(&fake, &PERSONAL), WS, &record, file(&record), Audience::Anyone)
            .await;
        assert!(matches!(refused, Err(ShareError::List(_))), "{refused:?}");
        assert!(fake.state().names().is_empty());
        assert_eq!(std::fs::read_to_string(&list).unwrap(), "{ \"shares\": [");
    }
}
