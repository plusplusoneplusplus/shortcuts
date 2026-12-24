//! The git status a repo list shows, read once and kept
//! (`COC_STORE_OWNER_GIT_STATUS=server`); for `node` it is coc's
//! `server/git/git-info-cache.ts`.
//!
//! A list gets the status that is known at once. One that is over ten minutes
//! old, or older than a change of the repo, is read again behind it; when that
//! finds something else, the open pages are told (`git-info-refreshed`). Only
//! the first read of a repo and an asked-for refresh make a list wait. A read
//! that fails keeps the last status and is tried again later. Repos a page has
//! open are read every five minutes.
//!
//! Node says when a repo changed (`git_status/invalidate`), since it hears of
//! every change, and reads through `git_status/read` while it answers
//! `ListRepos` itself.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use coc_api::v1::RepoGit;
use coc_base::store_owner::StoreId;
use coc_native_core::forge_git::repo::RepoGit as Checkout;
use coc_native_core::forge_git::safe_directory;
use coc_native_core::workspaces::server_fs::has_git_directory;
use futures_util::future::{join_all, BoxFuture};
use serde_json::{json, Map, Value};
use tokio::sync::{oneshot, watch};
use tokio::time::Instant;

use super::git_run::branch_service;
use super::git_service::{count, flag, string};
use super::open_repos::OpenRepos;
use super::project_service::{text, with_database, Known};
use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::json;
use crate::rpc::{send_event, Upstream};

const REFRESH_EVERY: Duration = Duration::from_secs(5 * 60);
/// Longer than [`REFRESH_EVERY`], so a repo that is open is always read behind
/// its lists.
const FRESH_FOR: Duration = Duration::from_secs(10 * 60);
const FIRST_RETRY: Duration = Duration::from_secs(30);
const LAST_RETRY: Duration = Duration::from_secs(5 * 60);
/// Most reads at once, whoever asked.
const READS_AT_ONCE: usize = 4;

/// What a read found. A failed one has the last status, or an empty one.
#[derive(Clone, Debug, PartialEq)]
struct Status {
    git: RepoGit,
    failed: bool,
}

type Read = Box<dyn Fn(String) -> BoxFuture<'static, Status> + Send + Sync>;

#[derive(Clone)]
pub struct RepoStatus(Arc<Shared>);

struct Shared {
    read: Read,
    state: Mutex<State>,
    open: OpenRepos,
    /// Set once Node is healthy.
    node: OnceLock<Upstream>,
}

#[derive(Default)]
struct State {
    repos: HashMap<String, Entry>,
    reading: usize,
    waiting: VecDeque<Waiting>,
}

/// A read that waits for its turn. Those somebody waits for go first.
struct Waiting {
    id: String,
    awaited: bool,
    go: oneshot::Sender<()>,
}

struct Entry {
    /// `None` until the first read is done.
    last: Option<RepoGit>,
    /// When a list has it read again.
    due_at: Instant,
    failures: u32,
    running: Option<Running>,
}

struct Running {
    done: watch::Receiver<Option<Status>>,
    /// A person asked for it: it started after their click, or another's.
    manual: bool,
    /// Git is looking at the repo now, no longer waiting for its turn.
    looking: bool,
    /// The repo changed while git was looking.
    again: bool,
}

impl RepoStatus {
    pub fn new(chats: ChatDatabase) -> Self {
        Self::reading(Box::new(move |id| Box::pin(read(chats.clone(), id))))
    }

    fn reading(read: Read) -> Self {
        Self(Arc::new(Shared {
            read,
            state: Mutex::default(),
            open: OpenRepos::default(),
            node: OnceLock::new(),
        }))
    }

    /// Read what the open pages show again and again, and tell them of changes.
    pub fn connect(&self, node: &Upstream) {
        if self.0.node.set(node.clone()).is_err() {
            return;
        }
        let (status, node) = (self.clone(), node.clone());
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(REFRESH_EVERY).await;
                for id in status.0.open.ids() {
                    drop(status.start(&mut status.lock(), &id, false, false));
                }
                // Also when a page fell silent.
                status.0.open.tell(&node).await;
            }
        });
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let invalid = |message| ChannelError::new(ErrorCode::InvalidArgument, message);
        let status = self.clone();
        registry.register(StoreId::GitStatus.as_str(), "invalidate", move |body| {
            let repo = body["repoId"].as_str().ok_or_else(|| invalid("repoId is missing"));
            let done = repo.map(|id| status.invalidate(id));
            async move { done.map(|()| Value::Null) }
        });
        let status = self.clone();
        registry.register(StoreId::GitStatus.as_str(), "open", move |body| {
            let status = status.clone();
            async move {
                let page =
                    body["clientId"].as_str().ok_or_else(|| invalid("clientId is missing"))?;
                let repo = body["repoId"].as_str().ok_or_else(|| invalid("repoId is missing"))?;
                Ok(json!(status.open(page, repo).await))
            }
        });
        let status = self.clone();
        registry.register(StoreId::GitStatus.as_str(), "read", move |body| {
            let status = status.clone();
            async move {
                let ids = body["ids"].as_array().ok_or_else(|| invalid("ids is missing"))?;
                let ids: Vec<&str> = ids.iter().filter_map(Value::as_str).collect();
                let read = status.read_all(&ids, body["refresh"] == true).await;
                let read = ids.iter().zip(&read).map(|(id, git)| {
                    let git = serde_json::from_str(&json::encode(git));
                    git.map(|git| ((*id).to_owned(), git))
                });
                let read: Result<Map<_, _>, _> = read.collect();
                read.map(Value::Object)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error.to_string()))
            }
        });
    }

    /// `page` shows `repo` now, or none; answers what all pages show.
    pub async fn open(&self, page: &str, repo: &str) -> Vec<String> {
        self.0.open.report(page, repo);
        let ids = self.0.open.ids();
        if let Some(node) = self.0.node.get() {
            self.0.open.tell(node).await;
        }
        ids
    }

    /// The status of each repo of `ids`, in that order. `refresh` reads them
    /// now, and one that can't be read is then an `error`.
    pub async fn read_all(&self, ids: &[&str], refresh: bool) -> Vec<RepoGit> {
        join_all(ids.iter().map(|id| self.get(id, refresh))).await
    }

    async fn get(&self, id: &str, refresh: bool) -> RepoGit {
        if refresh {
            let status = self.refresh(id).await;
            return match status.failed {
                true => RepoGit { error: true, ..Default::default() },
                false => status.git,
            };
        }
        let first = {
            let mut state = self.lock();
            let entry = state.entry(id);
            let (last, due) = (entry.last.clone(), entry.due_at <= Instant::now());
            match last {
                Some(last) => {
                    if due {
                        self.start(&mut state, id, false, false);
                    }
                    return last;
                }
                None => self.start(&mut state, id, true, false),
            }
        };
        finished(first).await.git
    }

    /// A read that starts now: one that runs already may have looked before.
    async fn refresh(&self, id: &str) -> Status {
        let earlier = {
            let mut state = self.lock();
            let running = state.entry(id).running.as_ref().filter(|running| !running.manual);
            let earlier = running.map(|running| running.done.clone());
            if earlier.is_some() {
                state.promote(id);
            }
            earlier
        };
        if let Some(earlier) = earlier {
            finished(earlier).await;
        }
        let read = self.start(&mut self.lock(), id, true, true);
        finished(read).await
    }

    /// The repo changed: read it again. A list shows the last status until then.
    pub fn invalidate(&self, id: &str) {
        let mut state = self.lock();
        let entry = state.entry(id);
        entry.due_at = Instant::now();
        entry.failures = 0;
        if let Some(running) = entry.running.as_mut().filter(|running| running.looking) {
            running.again = true;
        }
        self.start(&mut state, id, false, false);
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Start a read, or join the one that runs.
    fn start(
        &self,
        state: &mut State,
        id: &str,
        awaited: bool,
        manual: bool,
    ) -> watch::Receiver<Option<Status>> {
        if let Some(running) = &state.entry(id).running {
            let done = running.done.clone();
            if awaited {
                state.promote(id);
            }
            return done;
        }
        let (tell, done) = watch::channel(None);
        state.entry(id).running =
            Some(Running { done: done.clone(), manual, looking: false, again: false });
        let (status, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move { status.run(id, awaited, tell).await });
        done
    }

    async fn run(self, id: String, mut awaited: bool, tell: watch::Sender<Option<Status>>) {
        let (found, changed) = loop {
            self.turn(&id, awaited).await;
            self.lock().looking(&id, true);
            // On its own task: a panic must not keep the turn.
            let found = tokio::spawn((self.0.read)(id.clone())).await;
            let mut state = self.lock();
            state.next_turn();
            if !state.looking(&id, false) {
                break state.store(&id, found.unwrap_or_else(|_| failed(RepoGit::default())));
            }
            // What was found may be from before the change.
            awaited = true;
        };
        let _ = tell.send(Some(found));
        if let Some(node) = self.0.node.get().filter(|_| changed) {
            send_event(node, "git-info-refreshed", &json!({ "repoId": id })).await;
        }
    }

    /// Wait until fewer than [`READS_AT_ONCE`] reads run, and count as one.
    async fn turn(&self, id: &str, awaited: bool) {
        let turn = {
            let mut state = self.lock();
            if state.reading < READS_AT_ONCE {
                state.reading += 1;
                return;
            }
            let (go, turn) = oneshot::channel();
            state.queue(Waiting { id: id.to_owned(), awaited, go });
            turn
        };
        let _ = turn.await;
    }
}

impl State {
    fn entry(&mut self, id: &str) -> &mut Entry {
        self.repos.entry(id.to_owned()).or_insert_with(|| Entry {
            last: None,
            due_at: Instant::now(),
            failures: 0,
            running: None,
        })
    }

    /// Notes whether git looks at the repo; answers whether it changed meanwhile.
    fn looking(&mut self, id: &str, looking: bool) -> bool {
        self.entry(id).running.as_mut().is_some_and(|running| {
            running.looking = looking;
            std::mem::take(&mut running.again)
        })
    }

    /// Keep what a read found; answers it, and whether it is news.
    fn store(&mut self, id: &str, mut found: Status) -> (Status, bool) {
        let entry = self.entry(id);
        entry.running = None;
        if found.failed {
            let wait = FIRST_RETRY * 2u32.pow(entry.failures.min(4));
            entry.failures += 1;
            entry.due_at = Instant::now() + wait.min(LAST_RETRY);
            found.git = entry.last.get_or_insert(found.git).clone();
            return (found, false);
        }
        entry.failures = 0;
        entry.due_at = Instant::now() + FRESH_FOR;
        let before = entry.last.replace(found.git.clone());
        let news = before.is_some_and(|before| before != found.git);
        (found, news)
    }

    fn queue(&mut self, waiting: Waiting) {
        let first = self.waiting.iter().position(|other| !other.awaited);
        let at = first.filter(|_| waiting.awaited).unwrap_or(self.waiting.len());
        self.waiting.insert(at, waiting);
    }

    /// Somebody waits for this repo now.
    fn promote(&mut self, id: &str) {
        let at = self.waiting.iter().position(|waiting| waiting.id == id && !waiting.awaited);
        if let Some(waiting) = at.and_then(|at| self.waiting.remove(at)) {
            self.queue(Waiting { awaited: true, ..waiting });
        }
    }

    /// Hand a finished read's turn on.
    fn next_turn(&mut self) {
        match self.waiting.pop_front() {
            Some(next) => drop(next.go.send(())),
            None => self.reading -= 1,
        }
    }
}

async fn finished(mut read: watch::Receiver<Option<Status>>) -> Status {
    let done = read.wait_for(Option::is_some).await;
    done.ok().and_then(|status| status.clone()).unwrap_or_else(|| failed(RepoGit::default()))
}

fn failed(git: RepoGit) -> Status {
    Status { git, failed: true }
}

/// What `git status` says of repo `id` now, or nothing when it can't be read.
pub async fn read_git(chats: ChatDatabase, id: String) -> Option<RepoGit> {
    let status = read(chats, id).await;
    (!status.failed).then_some(status.git)
}

/// What `git status` says of repo `id`; a plain folder has none.
async fn read(chats: ChatDatabase, id: String) -> Status {
    let repo = with_database(&chats, move |database, data_dir| {
        let known = Known::read(database, data_dir)?;
        Ok(known.get(&id).map(|repo| {
            let root = text(repo, "rootPath");
            let is_repo = has_git_directory(&root);
            (root, text(repo, "remoteUrl"), is_repo)
        }))
    });
    let Ok(Some((root, remote_url, is_repo))) = repo.await else {
        return failed(RepoGit::default());
    };
    let folder = RepoGit { remote_url, ..Default::default() };
    if !is_repo {
        return Status { git: folder, failed: false };
    }
    let safe_directory = safe_directory::entry_for(&root).await;
    let status = tokio::task::spawn_blocking(move || {
        let checkout = Checkout::open(root, safe_directory.clone());
        branch_service(&checkout, safe_directory, Vec::new()).get_repository_status()
    });
    match status.await {
        Ok(status) if status.get("branch").is_some() => Status {
            git: RepoGit {
                is_git_repo: true,
                branch: string(&status, "branch"),
                detached: flag(&status, "isDetached"),
                dirty: flag(&status, "dirty"),
                upstream: string(&status, "trackingBranch"),
                ahead: count(&status, "ahead"),
                behind: count(&status, "behind"),
                ..folder
            },
            failed: false,
        },
        _ => failed(folder),
    }
}

/// With reads the test finishes itself.
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;
    use tokio::task::{yield_now, JoinHandle};
    use tokio::time::advance;

    type Begun = (String, oneshot::Sender<Status>);

    struct Reads {
        status: RepoStatus,
        begun: mpsc::UnboundedReceiver<Begun>,
    }

    fn on(branch: &str) -> RepoGit {
        RepoGit { is_git_repo: true, branch: branch.into(), ..Default::default() }
    }

    fn found(branch: &str) -> Status {
        Status { git: on(branch), failed: false }
    }

    /// Lets every task run as far as it can.
    async fn settle() {
        for _ in 0..50 {
            yield_now().await;
        }
    }

    impl Reads {
        fn new() -> Self {
            let (begin, begun) = mpsc::unbounded_channel::<Begun>();
            let read: Read = Box::new(move |id| {
                let (finish, finished) = oneshot::channel();
                begin.send((id, finish)).unwrap();
                Box::pin(async { finished.await.unwrap() })
            });
            Self { status: RepoStatus::reading(read), begun }
        }

        /// The read that began, which must be the only one.
        async fn one(&mut self, id: &str) -> oneshot::Sender<Status> {
            settle().await;
            let (began, finish) = self.begun.try_recv().expect("a read began");
            assert_eq!(began, id);
            finish
        }

        async fn none(&mut self) {
            settle().await;
            assert!(self.begun.try_recv().is_err(), "no read began");
        }

        fn ask(&self, id: &'static str, refresh: bool) -> JoinHandle<RepoGit> {
            let status = self.status.clone();
            tokio::spawn(async move { status.get(id, refresh).await })
        }

        /// What a list gets without waiting.
        async fn shown(&self, id: &'static str) -> RepoGit {
            let asked = self.ask(id, false);
            settle().await;
            assert!(asked.is_finished(), "a list must not wait");
            asked.await.unwrap()
        }

        /// With `a` read once, on `main`.
        async fn known() -> Self {
            let mut reads = Self::new();
            let first = reads.ask("a", false);
            reads.one("a").await.send(found("main")).unwrap();
            assert_eq!(first.await.unwrap(), on("main"));
            reads
        }
    }

    #[tokio::test(start_paused = true)]
    async fn the_first_lists_share_one_read_and_later_ones_need_none() {
        let mut reads = Reads::new();
        let both = [reads.ask("a", false), reads.ask("a", false)];
        let finish = reads.one("a").await;
        reads.none().await;
        finish.send(found("main")).unwrap();
        for list in both {
            assert_eq!(list.await.unwrap(), on("main"));
        }
        advance(FRESH_FOR - Duration::from_secs(1)).await;
        assert_eq!(reads.shown("a").await, on("main"));
        reads.none().await;
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_status_is_shown_and_read_again_once() {
        let mut reads = Reads::known().await;
        advance(FRESH_FOR).await;
        for _ in 0..3 {
            assert_eq!(reads.shown("a").await, on("main"));
        }
        let finish = reads.one("a").await;
        reads.none().await;
        finish.send(found("topic")).unwrap();
        settle().await;
        assert_eq!(reads.shown("a").await, on("topic"));
        reads.none().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_change_while_git_looks_has_it_look_once_more() {
        let mut reads = Reads::known().await;
        reads.status.invalidate("a");
        let finish = reads.one("a").await;
        reads.status.invalidate("a");
        reads.status.invalidate("a");
        finish.send(found("before")).unwrap();
        let finish = reads.one("a").await;
        assert_eq!(reads.shown("a").await, on("main"), "not what may be from before the change");
        finish.send(found("after")).unwrap();
        settle().await;
        assert_eq!(reads.shown("a").await, on("after"));
        reads.none().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_refresh_reads_after_an_earlier_read_and_refreshes_share_one() {
        let mut reads = Reads::known().await;
        reads.status.invalidate("a");
        let earlier = reads.one("a").await;
        let both = [reads.ask("a", true), reads.ask("a", true)];
        reads.none().await;
        earlier.send(found("old")).unwrap();
        let finish = reads.one("a").await;
        let third = reads.ask("a", true);
        reads.none().await;
        finish.send(found("new")).unwrap();
        for refresh in both.into_iter().chain([third]) {
            assert_eq!(refresh.await.unwrap(), on("new"));
        }
        reads.none().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_read_keeps_the_last_status_and_waits_longer_each_time() {
        let mut reads = Reads::known().await;
        reads.status.invalidate("a");
        for wait in [30, 60, 120, 240, 300, 300] {
            reads.one("a").await.send(failed(RepoGit::default())).unwrap();
            settle().await;
            advance(Duration::from_secs(wait - 1)).await;
            assert_eq!(reads.shown("a").await, on("main"));
            reads.none().await;
            advance(Duration::from_secs(1)).await;
            assert_eq!(reads.shown("a").await, on("main"));
        }
        // A refresh does not wait for that, and says when it failed.
        reads.one("a").await.send(failed(RepoGit::default())).unwrap();
        settle().await;
        let refresh = reads.ask("a", true);
        reads.one("a").await.send(failed(RepoGit::default())).unwrap();
        assert_eq!(refresh.await.unwrap(), RepoGit { error: true, ..Default::default() });
        let refresh = reads.ask("a", true);
        reads.one("a").await.send(found("back")).unwrap();
        assert_eq!(refresh.await.unwrap(), on("back"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_first_read_shows_what_is_known_without_git() {
        let mut reads = Reads::new();
        let first = reads.ask("a", false);
        let folder =
            RepoGit { remote_url: "https://example.com/a.git".into(), ..Default::default() };
        reads.one("a").await.send(failed(folder.clone())).unwrap();
        assert_eq!(first.await.unwrap(), folder);
        assert_eq!(reads.shown("a").await, folder);
        reads.none().await;
    }

    #[tokio::test(start_paused = true)]
    async fn four_reads_run_at_once_and_awaited_ones_go_first() {
        let mut reads = Reads::known().await;
        let mut running = Vec::new();
        for id in ["1", "2", "3", "4"] {
            reads.status.invalidate(id);
            running.push(reads.one(id).await);
        }
        for id in ["low", "a", "last"] {
            reads.status.invalidate(id);
        }
        let first = reads.ask("first", false);
        reads.none().await;
        // Somebody waits for this one now.
        let refresh = reads.ask("a", true);
        settle().await;
        for id in ["first", "a", "low", "last"] {
            running.remove(0).send(found("x")).unwrap();
            let next = reads.one(id).await;
            reads.none().await;
            // The refresh reads once more after the read that was waiting.
            running.push(next);
        }
        running.into_iter().for_each(|finish| finish.send(found("y")).unwrap());
        assert_eq!(first.await.unwrap(), on("y"));
        reads.one("a").await.send(found("z")).unwrap();
        assert_eq!(refresh.await.unwrap(), on("z"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_that_panics_gives_its_turn_back() {
        let status = RepoStatus::reading(Box::new(|_| Box::pin(async { panic!("git") })));
        for id in ["1", "2", "3", "4", "5", "6"] {
            assert_eq!(status.get(id, true).await, RepoGit { error: true, ..Default::default() });
        }
    }
}
