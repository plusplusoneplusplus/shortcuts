//! Which repos the open pages show (`ReportActiveRepo`), kept in memory next to
//! their git status (`COC_STORE_OWNER_GIT_STATUS=server`); for `node` it is
//! coc's `server/dashboard/active-workspace-tracker.ts`.
//!
//! A page says so again and again; one that has been silent for ten minutes is
//! gone. Node hears of each change (`open-repos-changed`), since it reads the
//! pull requests of these repos ahead, and hands on the reports it gets itself
//! (`git_status/open`).

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use coc_api::v1::{ReportActiveRepoRequest, ReportActiveRepoResponse};
use coc_native_core::repo_files::locale_compare;
use coc_native_core::schedules::js_trim;
use serde_json::json;
use tokio::time::Instant;

use super::project_changes::invalid;
use super::project_service::{with_database, Known};
use super::repo_changes::not_found;
use super::repo_status::RepoStatus;
use super::Registry;
use crate::chat_database::ChatDatabase;
use crate::rpc::{send_event, Upstream};

const GONE_AFTER: Duration = Duration::from_secs(10 * 60);

pub fn register(registry: &mut Registry, status: &RepoStatus, chats: &ChatDatabase) {
    let (status, chats) = (status.clone(), chats.clone());
    registry.register_unary(
        "coc.v1.ProjectService/ReportActiveRepo",
        move |request: ReportActiveRepoRequest| {
            let (status, chats) = (status.clone(), chats.clone());
            async move {
                let page = js_trim(&request.client_id);
                if page.is_empty() {
                    return Err(invalid("client_id is required"));
                }
                let repo = js_trim(&request.repo_id).to_owned();
                if !repo.is_empty() {
                    let id = repo.clone();
                    with_database(&chats, move |database, data_dir| {
                        let known = Known::read(database, data_dir)?;
                        known.get(&id).map(|_| ()).ok_or_else(|| not_found(&id))
                    })
                    .await?;
                }
                Ok(ReportActiveRepoResponse { active_repo_ids: status.open(page, &repo).await })
            }
        },
    );
}

#[derive(Default)]
pub struct OpenRepos {
    /// The repo each page shows, and when it last said so.
    pages: Mutex<HashMap<String, (String, Instant)>>,
    /// What Node knows. Held while it is told, so that it hears the changes in
    /// their order.
    told: tokio::sync::Mutex<Option<Vec<String>>>,
}

impl OpenRepos {
    /// `page` shows `repo` now; an empty one: no repo.
    pub fn report(&self, page: &str, repo: &str) {
        let mut pages = self.lock();
        match repo {
            "" => drop(pages.remove(page)),
            _ => drop(pages.insert(page.to_owned(), (repo.to_owned(), Instant::now()))),
        }
    }

    pub fn ids(&self) -> Vec<String> {
        let mut pages = self.lock();
        pages.retain(|_, (_, seen)| seen.elapsed() <= GONE_AFTER);
        let mut ids: Vec<String> = pages.values().map(|(repo, _)| repo.clone()).collect();
        ids.sort_by(|a, b| locale_compare(a, b).then_with(|| a.cmp(b)));
        ids.dedup();
        ids
    }

    /// Tell Node, unless it knows. What it did not take is sent again next time.
    pub async fn tell(&self, node: &Upstream) {
        let mut told = self.told.lock().await;
        let ids = self.ids();
        if told.as_ref() == Some(&ids) {
            return;
        }
        // An event's fields are strings.
        let body = json!({ "repoIds": json!(ids).to_string() });
        if send_event(node, "open-repos-changed", &body).await {
            *told = Some(ids);
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, (String, Instant)>> {
        self.pages.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::advance;

    #[tokio::test(start_paused = true)]
    async fn a_page_shows_one_repo_until_it_leaves_or_falls_silent() {
        let open = OpenRepos::default();
        open.report("a", "one");
        open.report("a", "two");
        open.report("b", "One");
        open.report("c", "two");
        assert_eq!(open.ids(), ["One", "two"]);
        open.report("c", "");
        open.report("unknown", "");
        assert_eq!(open.ids(), ["One", "two"]);
        advance(GONE_AFTER).await;
        open.report("b", "One");
        assert_eq!(open.ids(), ["One", "two"]);
        advance(Duration::from_secs(1)).await;
        assert_eq!(open.ids(), ["One"]);
    }
}
