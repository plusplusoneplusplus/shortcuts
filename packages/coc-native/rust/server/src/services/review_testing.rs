//! `coc.v1.ReviewTestingService`: past bugs of a repo, to test AI reviewers on.
//! The rules are `coc_native_core::review_testing`. Only answered here; Node
//! has no such service.

use std::sync::Arc;

use coc_api::v1::{
    GetReviewTestCasesRequest, GetReviewTestCasesResponse, ListPastBugsRequest,
    ListPastBugsResponse, MergedPullRequest, PastBug, ReviewTestCases, SetReviewTestCasesRequest,
    SetReviewTestCasesResponse,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::review_testing::cases::{self, Cases};
use coc_native_core::review_testing::history::{Bug, History, Merged};
use coc_native_core::sqlite::Database;

use super::git_service::time;
use super::project_service::{text, with_database, Known};
use super::pull_request_service::{invalid, required};
use super::pull_request_state::{origin_id, Remotes};
use super::{failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::live_config::LiveConfig;

const SWITCH: &str = "reviewTesting";
const PAGE_SIZE: usize = 20;
/// Also how many bugs can be picked: each is traced again when it is.
const MAX_PAGE_SIZE: usize = 50;

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let (Some(chats), Some(settings)) = (&context.stores.chats, &context.stores.settings) else {
        return;
    };
    let testing =
        Testing { chats: chats.clone(), settings: settings.clone(), remotes: Arc::default() };
    let of = testing.clone();
    registry.register_unary("coc.v1.ReviewTestingService/ListPastBugs", move |req| {
        of.clone().past_bugs(req)
    });
    let of = testing.clone();
    registry.register_unary("coc.v1.ReviewTestingService/GetReviewTestCases", move |req| {
        of.clone().cases(req)
    });
    registry.register_unary("coc.v1.ReviewTestingService/SetReviewTestCases", move |req| {
        testing.clone().set_cases(req)
    });
}

#[derive(Clone)]
struct Testing {
    chats: ChatDatabase,
    settings: LiveConfig,
    remotes: Arc<Remotes>,
}

struct Repo<'a> {
    database: &'a Database,
    origin: String,
    root: String,
}

fn refused(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::FailedPrecondition, message).into()
}

impl Testing {
    /// Runs `work` for a registered repo, on a blocking thread.
    async fn run<T: Send + 'static>(
        self,
        repo_id: String,
        work: impl FnOnce(&Repo) -> Read<T> + Send + 'static,
    ) -> Read<T> {
        required(&repo_id, "repo_id")?;
        if !self.settings.feature(SWITCH) {
            return Err(refused("AI review is off. Turn it on in Admin > AI."));
        }
        with_database(&self.chats, move |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            let repo = known.get(&repo_id).ok_or_else(|| {
                ConnectError::new(Code::NotFound, format!("Repo {repo_id} not found"))
            })?;
            let origin = origin_id(database, &self.remotes, repo)?;
            work(&Repo { database, origin, root: text(repo, "rootPath") })
        })
        .await
    }

    async fn past_bugs(self, req: ListPastBugsRequest) -> Read<ListPastBugsResponse> {
        let size = match usize::try_from(req.page_size) {
            Ok(0) => PAGE_SIZE,
            Ok(size) => size.min(MAX_PAGE_SIZE),
            Err(_) => return Err(invalid("page_size must not be negative")),
        };
        self.run(req.repo_id, move |repo| {
            repo.with_history(|history| {
                let fixes = history.fixes();
                // The token is the last fix gone through: new ones come before it.
                let from = match req.page_token.as_str() {
                    "" => 0,
                    last => fixes
                        .iter()
                        .position(|fix| fix.commit == last)
                        .map(|at| at + 1)
                        .ok_or_else(|| invalid("page_token is not valid"))?,
                };
                let to = fixes.len().min(from + size);
                let mut bugs = Vec::new();
                for fix in &fixes[from..to] {
                    let bug = history.trace(fix).map_err(|error| failed("tracing a fix", error))?;
                    bugs.extend(bug.map(past_bug));
                }
                let next =
                    if to < fixes.len() { fixes[to - 1].commit.clone() } else { String::new() };
                Ok(ListPastBugsResponse {
                    bugs,
                    next_page_token: next,
                    checked_fixes: to as i32,
                    total_fixes: fixes.len() as i32,
                })
            })
        })
        .await
    }

    async fn cases(self, req: GetReviewTestCasesRequest) -> Read<GetReviewTestCasesResponse> {
        self.run(req.repo_id, |repo| {
            let cases = cases::get(repo.database, &repo.origin)
                .map_err(|error| failed("reading the test cases", error))?;
            Ok(GetReviewTestCasesResponse { cases: Some(message(cases)) })
        })
        .await
    }

    async fn set_cases(self, req: SetReviewTestCasesRequest) -> Read<SetReviewTestCasesResponse> {
        if req.fix_commit_shas.len() > MAX_PAGE_SIZE {
            return Err(invalid(format!("Pick at most {MAX_PAGE_SIZE} bugs")));
        }
        self.run(req.repo_id, move |repo| {
            let cases = match req.fix_commit_shas.is_empty() {
                true => Cases::default(),
                false => repo.with_history(|history| picked(history, &req.fix_commit_shas))?,
            };
            cases::put(repo.database, &repo.origin, &cases, now_millis())
                .map_err(|error| failed("saving the test cases", error))?;
            Ok(SetReviewTestCasesResponse { cases: Some(message(cases)) })
        })
        .await
    }
}

impl Repo<'_> {
    fn with_history<T>(&self, work: impl FnOnce(&History) -> Read<T>) -> Read<T> {
        let git = RepoGit::open(self.root.as_str(), None);
        work(&History::read(&git).map_err(refused)?)
    }
}

fn picked(history: &History, fixes: &[String]) -> Read<Cases> {
    let mut bugs: Vec<Bug> = Vec::new();
    for commit in fixes {
        let fix = history.by_commit(commit);
        let bug = match fix {
            Some(fix) => history.trace(fix).map_err(|error| failed("tracing a fix", error))?,
            None => None,
        };
        let bug = bug.ok_or_else(|| invalid(format!("{commit} fixes no known bug")))?;
        // Two fixes can point at one pull request; the same fix counts once.
        if !bugs.contains(&bug) {
            bugs.push(bug);
        }
    }
    let causes: Vec<Merged> = bugs.iter().map(|bug| bug.cause.clone()).collect();
    let clean = history
        .clean_ones(&causes)
        .map_err(|error| failed("looking for pull requests without a bug", error))?;
    Ok(Cases { bugs, clean })
}

fn message(cases: Cases) -> ReviewTestCases {
    ReviewTestCases {
        bugs: cases.bugs.into_iter().map(past_bug).collect(),
        clean: cases.clean.into_iter().map(pull_request).collect(),
    }
}

fn past_bug(bug: Bug) -> PastBug {
    PastBug {
        cause: Some(pull_request(bug.cause)),
        fix: Some(pull_request(bug.fix)),
        confidence: bug.share,
    }
}

fn pull_request(merged: Merged) -> MergedPullRequest {
    MergedPullRequest {
        number: merged.number as i32,
        title: merged.title,
        commit_sha: merged.commit,
        base_sha: merged.base,
        merged_at: time(&merged.merged_at),
    }
}
