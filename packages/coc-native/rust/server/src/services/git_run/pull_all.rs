//! `pull_all`: every repo of a project pulled as its timer would pull it
//! (coc's `server/workspaces/project-activity-ops.ts`).

use coc_api::v1::MemberPull;
use futures_util::{stream, StreamExt};

use super::*;
use crate::chat_messages::values::text as words;
use crate::services::project_service::items;
use crate::services::file_search::project_members;

/// Repos pulled at once.
const AT_ONCE: usize = 3;

/// `project`'s repos, each with how its pull went, in the project's order.
pub(super) async fn pull_all(
    node: &Upstream,
    jobs: Arc<GitOpsStore>,
    credentials: Credentials,
    data_dir: &str,
    project: &str,
) -> Result<RunResponse, Answer> {
    if js_trim(project).is_empty() {
        return Err(invalid("repo_id (the project id) is required"));
    }
    let members = project_members(node, data_dir, project).await?.ok_or_else(|| {
        ConnectError::new(Code::NotFound, format!("Project not found: {project}"))
    })?;
    let pulls = items(&members).iter().map(|member| {
        let given = |key| words(member, key).to_owned();
        let (id, root) = (given("workspaceId"), given("rootPath"));
        let pull = MemberPull { repo_id: id.clone(), name: given("name"), ..Default::default() };
        let stale = member.prop("stale").truthy() || root.is_empty();
        let reason = Some(given("staleReason")).filter(|reason| !reason.is_empty());
        let (jobs, credentials) = (Arc::clone(&jobs), credentials.clone());
        async move {
            if stale {
                let message = reason.unwrap_or_else(|| "workspace-removed".into());
                return MemberPull { outcome: "skipped-stale".into(), message, ..pull };
            }
            // An error is already logged.
            let pulled = pull_unattended(node, jobs, credentials, id, root).await;
            let failed = PullResult { outcome: "failed", message: None, updated: None };
            let done = pulled.unwrap_or(failed);
            let message = done.message.unwrap_or_default();
            MemberPull { outcome: done.outcome.into(), message, updated: done.updated, ..pull }
        }
    });
    let pulls: Vec<_> = pulls.collect();
    let member_pulls = stream::iter(pulls).buffered(AT_ONCE).collect().await;
    Ok(RunResponse { success: true, member_pulls, ..Default::default() })
}
