//! What changed, for the live pages, when no Node server runs
//! (`without_node`): the stream that [`ChangeFeed`](crate::live::ChangeFeed)
//! follows. Coc's `rpc/change-feed.ts` says which lists each change moves, and
//! its `infrastructure/watcher-infrastructure.ts` watches the folders.
//!
//! The signals come from the notices this process sends Node ([`signals`]) and
//! from watching the notes and the tasks of every repo, which agents and
//! editors change as files.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::watch::{WatchBatch, WatchFilter, WatchService, WatchSubscription};
use serde_json::Value;
use tokio::sync::broadcast;

use crate::live::Signal;

const DEBOUNCE_MS: u32 = 300;
/// Signals a follower may fall behind before its stream ends.
const WAITING: usize = 1024;

/// Signals that belong together.
pub type Signals = Arc<Vec<Signal>>;

pub struct OwnChanges {
    sent: broadcast::Sender<Signals>,
    data_dir: String,
    watcher: Arc<WatchService>,
    /// Whose folder each watch is, and the topic it signals.
    watches: Watches,
    /// The repos watched, with their watches.
    repos: tokio::sync::Mutex<HashMap<String, Vec<u32>>>,
}

type Watches = Arc<Mutex<HashMap<u32, (&'static str, String)>>>;

impl OwnChanges {
    pub fn new(data_dir: String) -> Self {
        let sent = broadcast::Sender::new(WAITING);
        let watches = Watches::default();
        let (to, of) = (sent.clone(), watches.clone());
        let watcher = WatchService::new(move |batch: WatchBatch| {
            let Some((topic, repo)) = locked(&of).get(&batch.subscription_id).cloned() else {
                return;
            };
            if !batch.rescan && batch.paths.is_empty() {
                return;
            }
            // Pages open a note by its path; the tasks are one tree.
            let ids = (topic == "notes" && !batch.rescan).then_some(batch.paths);
            // An error means that nobody follows now.
            let _ = to.send(Arc::new(vec![signal(topic, Some(repo), ids)]));
        });
        Self { sent, data_dir, watcher: Arc::new(watcher), watches, repos: Default::default() }
    }

    /// Every signal from now on.
    pub fn follow(&self) -> broadcast::Receiver<Signals> {
        self.sent.subscribe()
    }

    /// Signal what the notice `name` says; false when it moves no list.
    pub fn tell(&self, name: &str, body: &Value) -> bool {
        let signals = signals(name, body);
        let moves = !signals.is_empty();
        if moves {
            let _ = self.sent.send(Arc::new(signals));
        }
        moves
    }

    /// Watch the repos that `list` answers, and no others. One that can't be
    /// watched is tried again the next time.
    pub async fn watch<E: std::fmt::Display>(
        &self,
        list: impl Future<Output = Result<Vec<String>, E>>,
    ) {
        // Over the read too: an older list must not follow a newer one.
        let mut watched = self.repos.lock().await;
        let repos = match list.await {
            Ok(repos) => repos,
            Err(error) => {
                eprintln!("[coc-server] cannot list the repos to watch: {error}");
                return;
            }
        };
        let gone = watched.extract_if(|id, _| !repos.contains(id));
        let gone: Vec<u32> = gone.flat_map(|(_, watches)| watches).collect();
        let new: Vec<String> = repos.into_iter().filter(|id| !watched.contains_key(id)).collect();
        if gone.is_empty() && new.is_empty() {
            return;
        }
        let (watcher, watches) = (self.watcher.clone(), self.watches.clone());
        let data_dir = self.data_dir.clone();
        // It walks the folders, so not on a thread that serves requests.
        let changed = tokio::task::spawn_blocking(move || {
            for id in gone {
                locked(&watches).remove(&id);
                if let Err(error) = watcher.unsubscribe(id) {
                    eprintln!("[coc-server] cannot stop watching a folder: {error}");
                }
            }
            let mut added = HashMap::new();
            for repo in new {
                match watch_repo(&watcher, &watches, &data_dir, &repo) {
                    Ok(ids) => _ = added.insert(repo, ids),
                    Err(error) => {
                        eprintln!(
                            "[coc-server] cannot watch the notes and tasks of {repo}: {error}"
                        );
                    }
                }
            }
            added
        });
        watched.extend(changed.await.unwrap_or_default());
    }
}

fn watch_repo(
    watcher: &WatchService,
    watches: &Watches,
    data_dir: &str,
    repo: &str,
) -> Result<Vec<u32>, String> {
    let mut ids = Vec::new();
    for (topic, extensions) in [("notes", vec!["md".to_owned()]), ("tasks", vec![])] {
        let subscription = WatchSubscription {
            workspace_id: repo.to_owned(),
            root: repo_data_path(data_dir, repo, topic).into(),
            recursive: true,
            filter: WatchFilter { ignore_dirs: vec![], extensions, respect_gitignore: false },
            debounce_ms: DEBOUNCE_MS,
        };
        match watcher.subscribe(subscription) {
            Ok(id) => {
                locked(watches).insert(id, (topic, repo.to_owned()));
                ids.push(id);
            }
            Err(error) => {
                for id in ids {
                    locked(watches).remove(&id);
                    let _ = watcher.unsubscribe(id);
                }
                return Err(error.to_string());
            }
        }
    }
    Ok(ids)
}

/// The lists that the notice `name` moves (coc's `signalsOfServerMessage`).
fn signals(name: &str, body: &Value) -> Vec<Signal> {
    let text = |key: &str| body[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned);
    let workspace = || text("workspaceId").or_else(|| text("repoId")).or_else(|| text("projectId"));
    // Of the lists `topics`, the first one names its items.
    let of = |topics: &[&str], ids: Option<Vec<String>>| -> Vec<Signal> {
        let named = |n: usize| ids.clone().filter(|_| n == 0);
        let signals = topics.iter().enumerate();
        signals.map(|(n, topic)| signal(topic, workspace(), named(n))).collect()
    };
    let one = |key: &str| text(key).map(|id| vec![id]);
    match name {
        "repo-changed" | "project-changed" => {
            of(&["repos", "projects", "chats", "sandboxes"], None)
        }
        // The lists of another server are shown among this one's.
        "remote-servers-changed" => {
            of(&["chats", "projects", "repos", "sandboxes", "servers"], None)
        }
        "project-order-changed" => of(&["projects", "repos"], None),
        "project-pins-changed" | "sandbox-saved" | "sandbox-thread-changed" => {
            of(&["sandboxes"], None)
        }
        "chat-list-changed" | "chats-cleared" => of(&["chats", "projects"], None),
        "chat-changed" => of(&["chats", "projects"], one("chatId")),
        "message-marked" => of(&["chats"], one("chatId")),
        "chat-deleted" => {
            let chat: Value =
                serde_json::from_str(body["chat"].as_str().unwrap_or_default()).unwrap_or_default();
            of(&["chats", "projects"], chat["id"].as_str().map(|id| vec![id.to_owned()]))
        }
        "chats-deleted" => {
            let ids = serde_json::from_str(body["ids"].as_str().unwrap_or_default()).ok();
            of(&["chats", "projects"], ids)
        }
        "git-changed" | "git-info-refreshed" => of(&["git"], None),
        "tasks-changed" | "task-settings-saved" => of(&["tasks"], None),
        "schedule-changed" | "repo-event-status" => of(&["schedules"], None),
        "schedule-run" => {
            let run: Value =
                serde_json::from_str(body["run"].as_str().unwrap_or_default()).unwrap_or_default();
            vec![signal("schedules", run["repoId"].as_str().map(str::to_owned), None)]
        }
        "file-comment-resolved" => of(&["comments"], one("filePath")),
        "diff-comment-changed" => of(&["comments"], None),
        "page-comments-changed" => of(&["comments"], one("processId")),
        "artifact-saved" | "canvas-extension-saved" => of(&["canvases"], one("artifactId")),
        // Of a chat it doesn't name.
        "chat-timer-changed" | "pr-watch-changed" => of(&["crons"], None),
        "config-saved" => of(&["config"], None),
        "queue-changed" => of(&["queue"], None),
        "ralph-session-changed" => of(&["ralph"], one("sessionId")),
        // Everything but the repos' Git, the sandboxes, servers and settings.
        "import-wiped" => of(&["chats", "projects"], None),
        "wipe-end" if body["wiped"] != true => vec![],
        "import-end" | "wipe-end" => of(
            &[
                "chats",
                "projects",
                "repos",
                "queue",
                "tasks",
                "notes",
                "schedules",
                "work_items",
                "ralph",
                "crons",
                "comments",
                "canvases",
            ],
            None,
        ),
        _ => vec![],
    }
}

fn signal(topic: &str, workspace_id: Option<String>, ids: Option<Vec<String>>) -> Signal {
    Signal { topic: topic.to_owned(), workspace_id, ids }
}

fn locked<T>(shared: &Mutex<T>) -> MutexGuard<'_, T> {
    shared.lock().unwrap_or_else(PoisonError::into_inner)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::convert::Infallible;
    use std::path::Path;
    use std::time::Duration;

    fn write(dir: &Path, repo: &str, file: &str) {
        let file = Path::new(&repo_data_path(dir.to_str().unwrap(), repo, "")).join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "text").unwrap();
    }

    async fn next(heard: &mut broadcast::Receiver<Signals>) -> Vec<Signal> {
        let next = tokio::time::timeout(Duration::from_secs(20), heard.recv());
        next.await.expect("a signal").unwrap().to_vec()
    }

    #[tokio::test]
    async fn the_notes_and_tasks_of_the_repos_there_are_now_are_watched() {
        let dir = tempfile::tempdir().unwrap();
        for file in ["notes/old.md", "tasks/old.md"] {
            write(dir.path(), "a", file);
            write(dir.path(), "b", file);
        }
        let changes = OwnChanges::new(dir.path().to_str().unwrap().to_owned());
        let watch = async |repos: &[&str]| {
            let repos = repos.iter().map(|id| (*id).to_owned()).collect();
            changes.watch(async { Ok::<_, Infallible>(repos) }).await;
        };
        let mut heard = changes.follow();
        // Waits for a change of `file`, named or as "read all"; answers whose changes came.
        let mut hears = async |topic: &str, repo: &str, file: Option<&str>| {
            let mut repos = vec![];
            loop {
                let [one] = &next(&mut heard).await[..] else { panic!("one signal a watch") };
                let named = one
                    .ids
                    .as_ref()
                    .is_none_or(|ids| file.is_some_and(|file| ids.iter().any(|id| id == file)));
                repos.extend(one.workspace_id.clone());
                if one.topic == topic && one.workspace_id.as_deref() == Some(repo) && named {
                    return repos;
                }
            }
        };
        watch(&["a"]).await;
        write(dir.path(), "a", "notes/new.md");
        hears("notes", "a", Some("new.md")).await;
        write(dir.path(), "a", "tasks/new.txt");
        hears("tasks", "a", None).await;

        // Only the repos of the last list.
        watch(&["b"]).await;
        write(dir.path(), "a", "notes/unseen.md");
        write(dir.path(), "b", "notes/seen.md");
        let repos = hears("notes", "b", Some("seen.md")).await;
        assert!(!repos.contains(&"a".to_owned()), "{repos:?}");
        assert_eq!(locked(&changes.watches).len(), 2);
    }

    #[tokio::test]
    async fn a_notice_moves_the_lists_node_moves() {
        let changes = OwnChanges::new(String::new());
        let mut heard = changes.follow();
        let mut told = async |name: &str, body: Value| {
            assert!(changes.tell(name, &body), "{name}");
            let signals = next(&mut heard).await;
            signals.into_iter().map(|s| (s.topic, s.workspace_id, s.ids)).collect::<Vec<_>>()
        };
        let row = |topic: &str, workspace: Option<&str>, ids: Option<&[&str]>| {
            let ids = ids.map(|ids| ids.iter().map(|id| (*id).to_owned()).collect());
            (topic.to_owned(), workspace.map(str::to_owned), ids)
        };
        assert_eq!(
            told("git-changed", json!({ "repoId": "r", "trigger": "pull" })).await,
            [row("git", Some("r"), None)]
        );
        assert_eq!(
            told("chat-changed", json!({ "chatId": "c", "change": "updated" })).await,
            [row("chats", None, Some(&["c"])), row("projects", None, None)]
        );
        assert_eq!(
            told("chats-deleted", json!({ "ids": "[\"c\",\"d\"]" })).await,
            [row("chats", None, Some(&["c", "d"])), row("projects", None, None)]
        );
        assert_eq!(
            told("chat-deleted", json!({ "chat": "{\"id\":\"c\"}" })).await[0],
            row("chats", None, Some(&["c"]))
        );
        assert_eq!(
            told("chat-timer-changed", json!({ "type": "cron-created", "id": "t" })).await,
            [row("crons", None, None)]
        );
        assert_eq!(
            told("file-comment-resolved", json!({ "filePath": "a.md", "commentId": "c" })).await,
            [row("comments", None, Some(&["a.md"]))]
        );
        assert_eq!(
            told("repo-changed", json!({ "repoId": "r", "action": "added" })).await.len(),
            4
        );
        assert_eq!(
            told("remote-servers-changed", json!({ "serverId": "s", "action": "added" })).await,
            ["chats", "projects", "repos", "sandboxes", "servers"]
                .map(|topic| row(topic, None, None))
        );
        assert!(!changes.tell("remote-servers-listed", &json!({ "servers": "[]" })));
        assert!(!changes.tell("peer-given-up", &json!({})));
    }
}
