//! `coc.v1.FileService` name search and whole listings of a repo, and search
//! over every member repo of a project, answered for `file_service`. Was the
//! index half of coc's `server/repos/tree-service.ts` and
//! `server/workspaces/project-search-ops.ts`. The index is
//! `coc_native_core::repo_files::indexes`, the ranking and sharing out of a
//! project's matches `coc_native_core::project_activity`.
//!
//! Each server keeps its own indexes. A write here has both walked again
//! before it answers. A change from outside (git, an editor, a write Node
//! answered) shows here, as it does in Node, in the first search after the
//! index is [`FRESH`] old and walked again.

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::{
    FileSearchResult, ProjectSearchFailure, ProjectSearchMember, ProjectSearchSummary, Repo,
    SearchFilesRequest, SearchFilesResponse, TextRange,
};
use coc_native_core::content_search::ContentSearchOptions;
use coc_native_core::project_activity;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::{search_content, RepoFilesError, RepoIndexes};
use coc_native_core::repo_groups::{file as group_file, ops};
use coc_native_core::repo_index::fuzzy::Hit;

use super::file_roots::Roots;
use super::file_service::{
    blocking, by_line, code_point_range, content_options, in_wsl, repo_error, required,
    CONTENT_SEARCH_MAX_RESULTS,
};
use super::sandbox_messages::{items, text};
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::rpc::{self, Upstream};

/// How old an index gets before a read has it walked again.
const FRESH: Duration = Duration::from_secs(10);
/// An index nothing read for this long is dropped: this process does not hear
/// when a repo goes away.
const IDLE: Duration = Duration::from_secs(30 * 60);
/// Most files of a whole repo's listing.
const MAX_FILES: usize = 50_000;
/// How many members of a project are searched at once.
const AT_ONCE: usize = 4;

struct Opened {
    root: String,
    used: Instant,
    indexes: Arc<RepoIndexes>,
}

/// The file indexes of the repos searched here, by repo id.
#[derive(Clone)]
pub struct RepoSearch {
    pub roots: Roots,
    opened: Arc<Mutex<HashMap<String, Opened>>>,
}

/// A match with what it ranks by among other repos' matches.
struct Match {
    path: String,
    hit: Hit,
}

/// One live member of a project.
struct Member {
    id: String,
    name: String,
    root: String,
}

impl RepoSearch {
    pub fn new(roots: Roots) -> Self {
        Self { roots, opened: Arc::default() }
    }

    fn indexes(&self, id: &str, root: &str) -> Arc<RepoIndexes> {
        let mut opened = self.opened.lock().unwrap_or_else(PoisonError::into_inner);
        opened.retain(|key, open| {
            let keep = open.used.elapsed() < IDLE && (key != id || open.root == root);
            if !keep {
                open.indexes.dispose();
            }
            keep
        });
        let open = opened.entry(id.to_owned()).or_insert_with(|| Opened {
            root: root.to_owned(),
            used: Instant::now(),
            indexes: RepoIndexes::new(root.into(), FRESH),
        });
        open.used = Instant::now();
        Arc::clone(&open.indexes)
    }

    /// Files of repo `id` changed here: returns once its index shows it. A
    /// walk that fails keeps the old index, and the next read walks again.
    pub async fn changed(&self, id: &str) {
        let indexes = {
            let opened = self.opened.lock().unwrap_or_else(PoisonError::into_inner);
            opened.get(id).map(|open| Arc::clone(&open.indexes))
        };
        if let Some(indexes) = indexes {
            let walked = tokio::task::spawn_blocking(move || indexes.invalidate()).await;
            if !matches!(walked, Ok(true)) {
                eprintln!("[coc-server] walking a repo's files again after a write failed");
            }
        }
    }

    /// Every file of the repo at `root`, and whether there are more.
    pub async fn files(
        &self,
        id: &str,
        root: &str,
        show_ignored: bool,
    ) -> Result<(Vec<String>, bool), Answer> {
        let indexes = self.indexes(id, root);
        blocking(move || {
            let snapshot = indexes.index(show_ignored).map_err(repo_error)?.snapshot();
            Ok((snapshot.files(0, MAX_FILES), snapshot.len() > MAX_FILES))
        })
        .await
    }

    /// Files of the repo at `root` by fuzzy name, the best first.
    pub async fn names(
        &self,
        root: String,
        id: &str,
        req: SearchFilesRequest,
    ) -> Result<SearchFilesResponse, Answer> {
        let indexes = self.indexes(id, &root);
        let limit = if req.limit > 0 { req.limit } else { 50 }.min(200) as usize;
        blocking(move || {
            let found = ranked(&indexes, &req.query, &req.path, limit, req.show_ignored);
            let results = found.map_err(repo_error)?.into_iter().map(name_row).collect();
            Ok(SearchFilesResponse { results, ..Default::default() })
        })
        .await
    }

    /// `SearchFiles` on a project root.
    pub async fn project(&self, req: SearchFilesRequest) -> Result<SearchFilesResponse, Answer> {
        let id = req.root.clone().unwrap_or_default().id;
        required(&id, "root.id")?;
        required(&req.query, "query")?;
        let data_dir = self.roots.data_dir().await?;
        let Some(members) = project_members(&self.roots.node, &data_dir, &id).await? else {
            let message = format!("Project not found: {id}");
            return Err(ConnectError::new(Code::NotFound, message).into());
        };
        let search = self.clone();
        blocking(move || {
            if req.content {
                project_text(&members, req)
            } else {
                search.project_names(&members, &req)
            }
        })
        .await
    }

    fn project_names(
        &self,
        members: &Js,
        req: &SearchFilesRequest,
    ) -> Result<SearchFilesResponse, Answer> {
        let limit = if req.limit == 0 { 50 } else { req.limit }.clamp(1, 200) as usize;
        let live = live(members);
        let found = at_once(&live, |member| {
            let indexes = self.indexes(&member.id, &member.root);
            // A repo that can't be searched is counted, not the project's failure.
            ranked(&indexes, &req.query, "", limit, req.show_ignored).ok()
        });
        let ranks = |matches: &Vec<Match>| {
            let rank = |found: &Match| {
                let hit = &found.hit;
                let by = [u32::from(hit.tier), hit.score, hit.target_len, hit.path_len, hit.index];
                Js::Arr(by.into_iter().map(|value| Js::Num(value.into())).collect())
            };
            Js::Arr(matches.iter().map(rank).collect())
        };
        let searches = found.iter().map(|matches| matches.as_ref().map_or(Js::Null, ranks));
        let plan = plan(vec![
            ("op", Js::str("rankNames")),
            ("memberCount", Js::Num(items(members).len() as f64)),
            ("limit", Js::Num(limit as f64)),
            ("searches", Js::Arr(searches.collect())),
        ])?;
        let mut found: Vec<Vec<Option<Match>>> = found
            .into_iter()
            .map(|matches| matches.unwrap_or_default().into_iter().map(Some).collect())
            .collect();
        let mut results = Vec::new();
        for pick in items(&plan.prop("picks")) {
            let [member, at] = items(pick) else { continue };
            let (member, at) = (member.to_number() as usize, at.to_number() as usize);
            let Some(picked) = found[member][at].take() else { continue };
            results.push(FileSearchResult {
                repo_id: live[member].id.clone(),
                repo_name: live[member].name.clone(),
                ..name_row(picked)
            });
        }
        Ok(SearchFilesResponse { results, project: Some(summary(&plan)), ..Default::default() })
    }
}

fn ranked(
    indexes: &Arc<RepoIndexes>,
    query: &str,
    under: &str,
    limit: usize,
    show_ignored: bool,
) -> Result<Vec<Match>, RepoFilesError> {
    let matcher = indexes.index(show_ignored)?.searcher();
    let snapshot = matcher.snapshot();
    let found = matcher.search_under(query, under, limit);
    let with_path = |hit: Hit| Match { path: snapshot.path_at(hit.index).to_owned(), hit };
    Ok(found.into_iter().map(with_path).collect())
}

fn name_row(found: Match) -> FileSearchResult {
    let name = found.path.rsplit('/').next().unwrap_or_default().to_owned();
    FileSearchResult {
        highlights: ranges_of(&found.path, &found.hit.indices),
        text: name,
        path: found.path,
        score: found.hit.score.into(),
        ..Default::default()
    }
}

/// coc-api's `codePointRangesOf`: ascending UTF-16 offsets of single matched
/// characters as code point ranges, neighbours joined.
fn ranges_of(text: &str, indices: &[u32]) -> Vec<TextRange> {
    let mut ranges: Vec<TextRange> = Vec::new();
    for &index in indices {
        let at = code_point_range(text, index, index).start;
        match ranges.last_mut() {
            Some(last) if last.start + last.length == at => last.length += 1,
            _ => ranges.push(TextRange { start: at, length: 1 }),
        }
    }
    ranges
}

/// Project `id`'s members as `resolveMembers` answers them; `None` without
/// such a project.
pub(super) async fn project_members(
    node: &Upstream,
    data_dir: &str,
    id: &str,
) -> Result<Option<Js>, Answer> {
    let Some(group) = group_file::read(data_dir, id, false) else { return Ok(None) };
    let ids: Vec<String> = items(&group.prop("members")).iter().map(Js::js_string).collect();
    let repos = if ids.is_empty() {
        Vec::new()
    } else {
        rpc::registered_repos(node.addr, ids, false)
            .await
            .map_err(|error| node_query_failed("asking Node for the project's repos", error))?
    };
    let (data_dir, id) = (data_dir.to_owned(), id.to_owned());
    blocking(move || resolve_members(&data_dir, &id, &repos).map(Some)).await
}

fn resolve_members(data_dir: &str, id: &str, repos: &[Repo]) -> Result<Js, Answer> {
    let workspace = |repo: &Repo| {
        Js::obj(vec![
            ("id", Js::str(&*repo.id)),
            ("name", Js::str(&*repo.name)),
            ("rootPath", Js::str(&*repo.root_path)),
        ])
    };
    let op = Js::obj(vec![
        ("op", Js::str("resolveMembers")),
        ("groupId", Js::str(id)),
        ("workspaces", Js::Arr(repos.iter().map(workspace).collect())),
    ]);
    ops::run(data_dir, &op, "")
        .map_err(|error| failed("reading the project", error.to_js().prop("message").js_string()))
}

fn live(members: &Js) -> Vec<Member> {
    let live = items(members)
        .iter()
        .filter(|member| !member.prop("stale").truthy() && member.prop("name") != Js::Undef);
    live.map(|member| Member {
        id: text(&member.prop("workspaceId")),
        name: text(&member.prop("name")),
        root: text(&member.prop("rootPath")),
    })
    .collect()
}

/// `work` on every item, at most [`AT_ONCE`] together; the results in order.
fn at_once<T: Sync, R: Send>(all: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let run = || {
        let mut done = Vec::new();
        loop {
            let at = next.fetch_add(1, Ordering::Relaxed);
            let Some(item) = all.get(at) else { return done };
            done.push((at, work(item)));
        }
    };
    let mut done: Vec<(usize, R)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..AT_ONCE.min(all.len())).map(|_| scope.spawn(run)).collect();
        workers
            .into_iter()
            .flat_map(|worker| {
                worker.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
            })
            .collect()
    });
    done.sort_by_key(|(at, _)| *at);
    done.into_iter().map(|(_, result)| result).collect()
}

fn plan(op: Vec<(&str, Js)>) -> Result<Js, Answer> {
    project_activity::run(&Js::obj(op)).map_err(|error| failed("ranking the matches", error))
}

fn number(value: &Js, key: &str) -> i32 {
    value.prop(key).to_number() as i32
}

/// The counters every project search answers.
fn summary(plan: &Js) -> ProjectSearchSummary {
    ProjectSearchSummary {
        status: text(&plan.prop("status")),
        member_count: number(plan, "memberCount"),
        searchable_member_count: number(plan, "searchableMemberCount"),
        searched_member_count: number(plan, "searchedMemberCount"),
        unavailable_member_count: number(plan, "unavailableMemberCount"),
        failed_member_count: number(plan, "failedMemberCount"),
        ..Default::default()
    }
}

/// Text search over a project: every member may offer up to the whole cap,
/// and the plan shares the cap out.
fn project_text(members: &Js, req: SearchFilesRequest) -> Result<SearchFilesResponse, Answer> {
    let live = live(members);
    // Node lists a WSL repo's tracked files through its WSL adapter.
    if req.tracked_only && live.iter().any(|member| in_wsl(&member.root)) {
        return Err(Answer::Decline);
    }
    let limit = if req.limit > 0 { req.limit } else { CONTENT_SEARCH_MAX_RESULTS };
    let limit = limit.min(CONTENT_SEARCH_MAX_RESULTS);
    let (query, tracked, untracked) = (req.query.clone(), req.tracked_only, req.include_untracked);
    let options: ContentSearchOptions = content_options(req, limit);
    let found = at_once(&live, |member| {
        let root = Path::new(&member.root);
        search_content(root, &query, options.clone(), tracked, untracked, None)
    });
    let mut searches = Vec::new();
    for search in &found {
        searches.push(match search {
            Ok(found) => Js::obj(vec![
                ("matches", Js::Num(found.matches.len() as f64)),
                ("truncated", Js::Bool(found.truncated)),
            ]),
            // A bad regex or glob is bad for every member.
            Err(RepoFilesError::InvalidArg(message)) => {
                return Err(ConnectError::new(Code::InvalidArgument, message.clone()).into())
            }
            Err(error) => Js::obj(vec![
                ("error", Js::Str(error.to_string())),
                ("unavailable", Js::Bool(matches!(error, RepoFilesError::TrackedUnavailable(_)))),
            ]),
        });
    }
    let plan = plan(vec![
        ("op", Js::str("contentSearch")),
        ("members", members.clone()),
        ("searches", Js::Arr(searches)),
        ("limit", Js::Num(limit.into())),
    ])?;
    let mut found: Vec<_> = found
        .into_iter()
        .map(|found| found.map(|found| found.matches).unwrap_or_default())
        .collect();
    let (mut results, mut with_matches) = (Vec::new(), Vec::new());
    for member in items(&plan.prop("members")) {
        let (repo_id, repo_name) =
            (text(&member.prop("workspaceId")), text(&member.prop("repoName")));
        let mut matches = std::mem::take(&mut found[member.prop("index").to_number() as usize]);
        matches.truncate(member.prop("keep").to_number() as usize);
        results.extend(by_line(matches).into_iter().map(|row| FileSearchResult {
            repo_id: repo_id.clone(),
            repo_name: repo_name.clone(),
            ..row
        }));
        with_matches.push(ProjectSearchMember {
            repo_id,
            repo_name,
            total_matches: number(member, "totalMatches"),
            truncated: member.prop("truncated").truthy(),
        });
    }
    let failures = plan.prop("failures");
    let failures = items(&failures).iter().map(|failure| ProjectSearchFailure {
        repo_id: text(&failure.prop("workspaceId")),
        repo_name: match failure.prop("repoName") {
            Js::Str(name) => Some(name),
            _ => None,
        },
        reason: text(&failure.prop("reason")),
        message: text(&failure.prop("message")),
    });
    Ok(SearchFilesResponse {
        results,
        truncated: plan.prop("truncated").truthy(),
        project: Some(ProjectSearchSummary {
            members: with_matches,
            failures: failures.collect(),
            total_matches: number(&plan, "totalMatches"),
            limit: number(&plan, "limit"),
            ..summary(&plan)
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neighbouring_matches_are_one_range() {
        let range = |start, length| TextRange { start, length };
        assert_eq!(ranges_of("a😀bcd", &[0, 3, 4]), [range(0, 1), range(2, 2)]);
        assert!(ranges_of("a", &[]).is_empty());
    }

    #[test]
    fn results_keep_the_order_of_the_items() {
        let all: Vec<usize> = (0..50).collect();
        assert_eq!(at_once(&all, |item| item * 2), (0..50).map(|i| i * 2).collect::<Vec<_>>());
        assert!(at_once(&[] as &[usize], |item| *item).is_empty());
    }
}
