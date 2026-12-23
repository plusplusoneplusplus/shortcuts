//! The `projects` target of `EventService.Watch`: the project list, kept
//! current as a chat list is (`watch_chats.rs`). The Node implementation is
//! `watchProjects` in coc's `server/rpc/project-service.ts`.

use coc_api::v1::{watch_response::Event, Project, WatchProjectsRequest};

use super::project_service::list_projects;
use super::watch_chats::{Row, Sent, Stopped};
use crate::chat_database::ChatDatabase;
use crate::live::{ChangeFeed, WatchReads};

const TOPIC: &str = "projects";
const PROJECTS: Row<Project> =
    Row { id: |project| &project.id, listed: Event::Project, left: Event::RemovedProjectId };

pub struct WatchedProjects {
    chats: ChatDatabase,
    include_archived: bool,
    reads: WatchReads,
    sent: Sent<Project>,
}

impl WatchedProjects {
    /// Reads the list; the events are what to send for it.
    pub async fn open(
        chats: ChatDatabase,
        feed: &ChangeFeed,
        request: WatchProjectsRequest,
    ) -> Result<(Self, Vec<Event>), Stopped> {
        let reads = WatchReads::start(feed, TOPIC).await?;
        let include_archived = request.include_archived;
        let mut watched = Self { chats, include_archived, reads, sent: Sent::new(PROJECTS) };
        let mut events = watched.read().await?;
        events.push(Event::Synced(true));
        Ok((watched, events))
    }

    /// Waits for a change and reads again.
    pub async fn next(&mut self) -> Result<Vec<Event>, Stopped> {
        self.reads.due().await?;
        self.read().await
    }

    async fn read(&mut self) -> Result<Vec<Event>, Stopped> {
        // Before the read, so a change during it brings the next one.
        self.reads.read()?;
        Ok(self.sent.update(list_projects(&self.chats, self.include_archived).await?))
    }
}
