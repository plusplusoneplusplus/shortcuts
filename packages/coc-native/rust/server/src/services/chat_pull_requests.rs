//! The badges of the pull requests chats opened, for `Chat.pull_requests`:
//! coc's `server/rpc/chat-pull-requests.ts`, for a server without Node.
//!
//! Which chat opened what is in the chat database. The states come from GitHub
//! and Azure DevOps with this server's sign-ins. A read never waits for them:
//! it takes what is known and has what is old read again, so the next read
//! (the next look of an open page) sees it.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use coc_api::v1::{ChecksState, DiffStats, PullRequest, PullRequestState};
use coc_native_core::dreams::now_millis;
use coc_native_core::providers::ProviderError;
use coc_native_core::shared_git::pull_requests::{parse_url, PrIdentity};
use coc_native_core::shared_git::resolve_canonical_origin;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::triggers::pr_status::{
    pr_status_snapshot, repo_name, PrRawFields, PrReadResult,
};
use futures_util::StreamExt;
use regex::Regex;
use serde_json::{json, Value};

use super::opened_pull_requests::reason;
use super::project_service::{text, with_database, Known};
use super::pull_request_state::bare;
use super::failed;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::credentials::{AccountScope, Credentials, TokenStoreScope};
use crate::sandbox_pull_requests::service;

/// How often it is read again which chat opened what.
const BINDINGS_MS: i64 = 30_000;
/// How often an open pull request is read again.
const STATE_MS: i64 = 60_000;
/// Pull requests read at once.
const READS: usize = 6;
/// How long the first sums wait for the states.
const FIRST_WAIT: Duration = Duration::from_secs(5);

/// A pull request some chat opened.
struct Badge {
    identity: PrIdentity,
    shown: PullRequest,
    /// Epoch ms; `None` before the first read.
    read_at: Option<i64>,
}

impl Badge {
    /// Merged and closed ones are read once.
    fn due(&self, now: i64) -> bool {
        let settled = [PullRequestState::Merged, PullRequestState::Closed];
        !settled.contains(&self.shown.state())
            && self.read_at.is_none_or(|read| now - read >= STATE_MS)
    }
}

#[derive(Default)]
struct Badges {
    /// The addresses of what a chat (without `queue_`) opened, newest first.
    by_chat: HashMap<String, Vec<String>>,
    /// By address.
    known: HashMap<String, Badge>,
    bindings_read_at: Option<i64>,
}

#[derive(Clone)]
pub struct ChatPullRequests(Arc<Inner>);

struct Inner {
    chats: ChatDatabase,
    credentials: Credentials,
    badges: Mutex<Badges>,
    /// Held while the pull requests are read again.
    refreshing: Arc<tokio::sync::Mutex<()>>,
    /// The sums had their wait.
    waited: AtomicBool,
}

/// What a read of the provider says.
struct State {
    title: String,
    state: PullRequestState,
    checks: ChecksState,
    diff_stats: Option<DiffStats>,
}

/// Why a pull request keeps the state it had.
#[derive(Default)]
struct NotRead {
    /// When the provider takes calls again (epoch ms), after a rate limit.
    retry_at: Option<i64>,
}

impl ChatPullRequests {
    pub fn new(chats: ChatDatabase) -> Self {
        Self(Arc::new(Inner {
            chats,
            credentials: Credentials::default(),
            badges: Mutex::default(),
            refreshing: Arc::default(),
            waited: AtomicBool::new(false),
        }))
    }

    /// What is known now of what `chat` opened, newest first.
    pub fn of(&self, chat: &str) -> Vec<PullRequest> {
        let badges = self.0.badges();
        let urls = badges.by_chat.get(&bare(chat)).into_iter().flatten();
        urls.filter_map(|url| badges.known.get(url)).map(|badge| badge.shown.clone()).collect()
    }

    /// Have what is old read again, unless that goes on already.
    pub fn refresh(&self) {
        let Ok(held) = Arc::clone(&self.0.refreshing).try_lock_owned() else { return };
        let inner = Arc::clone(&self.0);
        tokio::spawn(async move {
            let _held = held;
            if let Err(error) = inner.read_again().await {
                eprintln!("[coc-server] reading the chats' pull requests failed: {error}");
            }
        });
    }

    /// As [`Self::refresh`]; the first time it waits a moment, so that the
    /// first sums have the states too.
    pub async fn refresh_for_sums(&self) {
        self.refresh();
        if !self.0.waited.swap(true, Ordering::AcqRel) {
            let _ = tokio::time::timeout(FIRST_WAIT, self.0.refreshing.lock()).await;
        }
    }
}

impl Inner {
    fn badges(&self) -> MutexGuard<'_, Badges> {
        self.badges.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn read_again(&self) -> Result<(), String> {
        let now = now_millis();
        let read_at = self.badges().bindings_read_at;
        if read_at.is_none_or(|read| now - read >= BINDINGS_MS) {
            self.badges().bindings_read_at = Some(now);
            let opened = with_database(&self.chats, opened).await.map_err(reason)?;
            self.badges().take(opened);
        }
        let due = self.badges().due(now_millis());
        if due.is_empty() {
            return Ok(());
        }
        let data_dir = self.chats.data_dir().ok_or("the chat database is not open")?;
        let token_store = TokenStoreScope::of(&data_dir)
            .map_err(|error| format!("cannot open where the GitHub tokens are: {error}"))?;
        let scope = &AccountScope { data_dir, token_store, context: None };
        let reads = due.into_iter().map(|(url, identity)| async move {
            let read = self.read(scope, &identity).await;
            self.badges().settle(&url, read);
        });
        futures_util::stream::iter(reads).buffer_unordered(READS).collect::<()>().await;
        Ok(())
    }

    async fn read(&self, scope: &AccountScope, pr: &PrIdentity) -> Result<State, NotRead> {
        // Not signed in, say: it is looked at again later.
        let service =
            service(&self.credentials, scope, pr).await.map_err(|_| NotRead::default())?;
        let number = pr.number as i64;
        let read = service.call("getPullRequest", &json!([pr.repo_path, number]), None).await;
        let read = read.map_err(|error| not_read(&error))?;
        let raw = |name: &str| read["raw"].get(name).cloned();
        let result = PrReadResult {
            status: read["status"].as_str().unwrap_or_default().to_owned(),
            title: read["title"].as_str().map(str::to_owned),
            raw: PrRawFields {
                additions: raw("additions"),
                deletions: raw("deletions"),
                changed_files: raw("changed_files"),
                ..PrRawFields::default()
            },
            merged_at_ms: None,
        };
        let snapshot = pr_status_snapshot(&pr.provider, &pr.url, &result);
        let state = match snapshot.status.as_str() {
            "open" => PullRequestState::Open,
            "draft" => PullRequestState::Draft,
            "merged" => PullRequestState::Merged,
            "closed" => PullRequestState::Closed,
            _ => PullRequestState::Unspecified,
        };
        let mut checks = ChecksState::Unspecified;
        if matches!(state, PullRequestState::Open | PullRequestState::Draft) {
            let asked = json!([repo_name(&pr.repo_path), number]);
            checks = match service.call("getChecks", &asked, None).await {
                Ok(found) => checks_state(&found),
                Err(error) if is_rate_limit(&error) => return Err(not_read(&error)),
                Err(_) => ChecksState::Unspecified,
            };
        }
        let count = |count: f64| count as i32;
        let diff_stats = snapshot.additions.zip(snapshot.deletions);
        let diff_stats = diff_stats.map(|(additions, deletions)| DiffStats {
            additions: count(additions),
            deletions: count(deletions),
            changed_files: snapshot.changed_files.map_or(0, count),
        });
        Ok(State { title: snapshot.title, state, checks, diff_stats })
    }
}

fn is_rate_limit(error: &ProviderError) -> bool {
    match error {
        ProviderError::RateLimited { .. } => true,
        ProviderError::Http { error_kind, .. } => error_kind == "rate-limited",
        _ => false,
    }
}

fn not_read(error: &ProviderError) -> NotRead {
    match error {
        ProviderError::RateLimited { retry_at, .. } => {
            NotRead { retry_at: retry_at.and_then(|at| i64::try_from(at).ok()) }
        }
        _ => NotRead::default(),
    }
}

/// One state for all checks: a failure wins, then anything that still runs.
fn checks_state(checks: &Value) -> ChecksState {
    let checks = checks.as_array().map(Vec::as_slice).unwrap_or_default();
    let any = |states: &[&str]| {
        checks.iter().any(|check| check["status"].as_str().is_some_and(|s| states.contains(&s)))
    };
    if any(&["failure", "cancelled"]) {
        ChecksState::Failing
    } else if any(&["pending", "running"]) {
        ChecksState::Pending
    } else if any(&["success"]) {
        ChecksState::Passing
    } else {
        ChecksState::Unspecified
    }
}

/// A pull request as the database names it.
struct Opened {
    /// Without `queue_`.
    chat: String,
    url: String,
    identity: PrIdentity,
    repo_id: String,
}

/// Every pull request a chat opened in a registered repo, newest first.
fn opened(database: &Database, data_dir: PathBuf) -> Read<Vec<Opened>> {
    let bindings = ChatBindings::new(database.clone(), BoundTo::PullRequest)
        .newest_first()
        .map_err(|error| failed("reading which chats opened pull requests", error))?;
    let known = Known::read(database, data_dir)?;
    // The first repo of an origin.
    let mut remotes: HashMap<String, (String, String)> = HashMap::new();
    for repo in known.all() {
        let (id, remote) = (text(repo, "id"), text(repo, "remoteUrl"));
        if remote.is_empty() {
            continue;
        }
        let origin = resolve_canonical_origin(Some(&remote), Some(&id))
            .map_err(|error| failed("finding a pull request's repo", error))?;
        remotes.entry(origin.origin_id).or_insert((remote, id));
    }
    let opened = |(origin, binding): (String, coc_native_core::store::chat_bindings::ChatBinding)| {
        let (remote, repo_id) = remotes.get(&origin)?;
        let url = address(remote, &binding.key)?;
        let identity = parse_url(&url)?;
        Some(Opened { chat: binding.task_id, url, identity, repo_id: repo_id.clone() })
    };
    Ok(bindings.into_iter().filter_map(opened).collect())
}

/// The page of pull request `number` of the repo at `remote`; `None` for a host
/// without them here.
fn address(remote: &str, number: &str) -> Option<String> {
    static GITHUB: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"github\.com[:/]([^/]+)/([^/]+)$").expect("a valid pattern"));
    static ADO: LazyLock<[Regex; 2]> = LazyLock::new(|| {
        [
            r"dev\.azure\.com/([^/]+)/([^/]+)/_git/([^/]+)$",
            r"ssh\.dev\.azure\.com:v3/([^/]+)/([^/]+)/([^/]+)$",
        ]
        .map(|pattern| Regex::new(pattern).expect("a valid pattern"))
    });
    static VISUAL_STUDIO: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^https://(?:[^@/]+@)?([^./]+)\.visualstudio\.com/(?:DefaultCollection/)?([^/]+)/_git/([^/]+)$")
            .expect("a valid pattern")
    });
    let remote = remote.trim();
    let remote = remote.strip_suffix(".git").unwrap_or(remote).trim_end_matches('/');
    if let Some(at) = GITHUB.captures(remote) {
        return Some(format!("https://github.com/{}/{}/pull/{number}", &at[1], &at[2]));
    }
    let (host, at) = match ADO.iter().find_map(|pattern| pattern.captures(remote)) {
        Some(at) => (format!("dev.azure.com/{}", &at[1]), at),
        None => {
            let at = VISUAL_STUDIO.captures(remote)?;
            (format!("{}.visualstudio.com", &at[1]), at)
        }
    };
    Some(format!("https://{host}/{}/_git/{}/pullrequest/{number}", &at[2], &at[3]))
}

impl Badges {
    fn take(&mut self, opened: Vec<Opened>) {
        self.by_chat.clear();
        for Opened { chat, url, identity, repo_id } in opened {
            self.known.entry(url.clone()).or_insert_with(|| Badge {
                shown: PullRequest {
                    number: identity.number as i32,
                    url: url.clone(),
                    repo: identity.repo_path.clone(),
                    repo_id,
                    ..Default::default()
                },
                identity,
                read_at: None,
            });
            let urls = self.by_chat.entry(chat).or_default();
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }

    /// Those to read again now, marked as read.
    fn due(&mut self, now: i64) -> Vec<(String, PrIdentity)> {
        let wanted: HashSet<&String> = self.by_chat.values().flatten().collect();
        let due = |(url, badge): (&String, &mut Badge)| {
            (wanted.contains(url) && badge.due(now)).then(|| {
                badge.read_at = Some(now);
                (url.clone(), badge.identity.clone())
            })
        };
        self.known.iter_mut().filter_map(due).collect()
    }

    fn settle(&mut self, url: &str, read: Result<State, NotRead>) {
        let Some(badge) = self.known.get_mut(url) else { return };
        match read {
            Ok(State { title, state, checks, diff_stats }) => {
                if !title.is_empty() {
                    badge.shown.title = title;
                }
                badge.shown.state = state as i32;
                badge.shown.checks = checks as i32;
                badge.shown.diff_stats = diff_stats.or(badge.shown.diff_stats);
            }
            Err(NotRead { retry_at }) => {
                badge.read_at = badge.read_at.max(retry_at.map(|at| at - STATE_MS));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_pages_of_the_hosts_that_have_pull_requests() {
        for (remote, page) in [
            ("git@github.com:acme/app.git", "https://github.com/acme/app/pull/7"),
            (" https://github.com/acme/app/ ", "https://github.com/acme/app/pull/7"),
            (
                "https://me@dev.azure.com/org/proj/_git/app",
                "https://dev.azure.com/org/proj/_git/app/pullrequest/7",
            ),
            (
                "git@ssh.dev.azure.com:v3/org/proj/app",
                "https://dev.azure.com/org/proj/_git/app/pullrequest/7",
            ),
            (
                "https://org.visualstudio.com/DefaultCollection/proj/_git/app",
                "https://org.visualstudio.com/proj/_git/app/pullrequest/7",
            ),
        ] {
            assert_eq!(address(remote, "7").as_deref(), Some(page), "{remote}");
        }
        assert_eq!(address("https://gitlab.com/acme/app", "7"), None);
    }

    #[test]
    fn a_failed_check_wins_over_one_that_runs() {
        let state = |statuses: &[&str]| {
            let checks: Vec<Value> = statuses.iter().map(|s| json!({ "status": s })).collect();
            checks_state(&json!(checks))
        };
        assert_eq!(state(&["success", "running", "cancelled"]), ChecksState::Failing);
        assert_eq!(state(&["success", "pending"]), ChecksState::Pending);
        assert_eq!(state(&["skipped", "success"]), ChecksState::Passing);
        assert_eq!(state(&["skipped"]), ChecksState::Unspecified);
    }

    #[test]
    fn a_pull_request_is_read_each_minute_until_it_is_settled() {
        let url = "https://github.com/acme/app/pull/7";
        let open = |title: &str, state| State {
            title: title.into(),
            state,
            checks: ChecksState::Unspecified,
            diff_stats: None,
        };
        let mut badges = Badges::default();
        let identity = parse_url(url).unwrap();
        badges.take(vec![Opened { chat: "c".into(), url: url.into(), identity, repo_id: "r".into() }]);
        assert_eq!(badges.due(1).len(), 1);
        badges.settle(url, Ok(open("T", PullRequestState::Open)));
        assert!(badges.due(STATE_MS).is_empty());
        assert_eq!(badges.due(STATE_MS + 1).len(), 1);
        // After a rate limit, only once calls are taken again.
        badges.settle(url, Err(NotRead { retry_at: Some(10 * STATE_MS) }));
        assert!(badges.due(10 * STATE_MS - 1).is_empty());
        assert_eq!(badges.known[url].shown.state(), PullRequestState::Open);
        assert_eq!(badges.due(10 * STATE_MS).len(), 1);
        badges.settle(url, Ok(open("", PullRequestState::Merged)));
        assert_eq!(badges.known[url].shown.title, "T");
        assert!(badges.due(100 * STATE_MS).is_empty());
    }
}
