//! The `codex app-server` processes of this process's own Codex turns, and
//! which one a chat's next turn can use again: Node's warm registry
//! (`runWithWarmClient`, `buildWarmFactory`) on the core's [`WarmScopes`].
//! A parked process lives `COC_WARM_CLIENT_TTL_MS` (default five minutes)
//! after its last turn, or without a limit when pinned (project
//! orchestrators, at most `COC_PINNED_WARM_MAX`). A turn that failed or was
//! stopped does not park its process. No session is cached: a parked process
//! only keeps its threads loaded.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::codex::client::{CodexClient, CLIENT_CLOSED};
use coc_native_core::codex::CodexAppServerSpawnOptions;
use coc_native_core::warm_scopes::{AcquirePath, ReleaseAction, StatusChange, WarmScopes};
use tokio::sync::OnceCell;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::warmth::Warmth;
use crate::wsl_agent::WslAgent;

/// Node's default idle lifetime of a warm client.
pub const DEFAULT_TTL_MS: f64 = 300_000.0;
/// Node's default number of pinned warm clients.
pub const DEFAULT_PINNED_MAX: f64 = 8.0;

/// A client, and what runs its process in WSL when that is not on this computer.
#[derive(Clone)]
struct Process {
    client: Arc<CodexClient>,
    wsl: Option<Arc<WslAgent>>,
}

/// A start of one warm key, shared by the turns that wait for it.
type Start = Arc<OnceCell<Result<Process, String>>>;

struct Warm {
    scopes: WarmScopes,
    /// By key, with the generation the start belongs to and the arguments of
    /// its process.
    starts: HashMap<String, (u64, Vec<String>, Start)>,
    /// Wakes for the next idle process.
    timer: Option<JoinHandle<()>>,
}

struct Inner {
    warm: Mutex<Warm>,
    began: Instant,
    warmth: Warmth,
}

/// The Codex processes of this process's turns.
#[derive(Clone)]
pub struct CodexClients(Arc<Inner>);

/// A client held for one turn; every one is [released](Self::release).
pub struct Lease {
    clients: CodexClients,
    /// The warm key; `None` for a process of this turn alone.
    key: Option<String>,
    process: Process,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Stop a client's process; dropping the last handle joins its thread.
async fn close(Process { client, wsl }: Process) {
    client.close();
    let _ = tokio::task::spawn_blocking(move || drop(client)).await;
    if let Some(wsl) = wsl {
        wsl.stop().await;
    }
}

/// A client whose process has started and answered `initialize`.
async fn connect(
    spawn: CodexAppServerSpawnOptions,
    wsl: Option<Arc<WslAgent>>,
) -> Result<Process, String> {
    let process = Process { client: Arc::new(CodexClient::new(false)), wsl };
    let started = process.client.connect(spawn).await.unwrap_or_else(|_| Err(CLIENT_CLOSED.into()));
    match started {
        Ok(()) => Ok(process),
        Err(reason) => {
            close(process).await;
            Err(reason)
        }
    }
}

impl CodexClients {
    pub fn new(ttl_ms: f64, max_pinned: f64, warmth: Warmth) -> Self {
        Self(Arc::new(Inner {
            warm: Mutex::new(Warm {
                scopes: WarmScopes::new(ttl_ms, max_pinned),
                starts: HashMap::new(),
                timer: None,
            }),
            began: Instant::now(),
            warmth,
        }))
    }

    /// Under the lock, so that changes are told in their order.
    fn tell(&self, changes: Vec<StatusChange>) {
        self.0.warmth.tell("codex", changes);
    }

    fn now(&self) -> f64 {
        self.0.began.elapsed().as_secs_f64() * 1000.0
    }

    /// A client for one turn: the parked one of `key` (a chat's id), a new
    /// one kept for it, or, without a key or with warming off, one of the
    /// turn alone whose process stops whenever no turn runs. A parked one that
    /// started with other arguments is replaced. `wsl` is what `spawn` runs in.
    pub async fn acquire(
        &self,
        key: Option<&str>,
        pin: bool,
        spawn: &CodexAppServerSpawnOptions,
        wsl: Option<Arc<WslAgent>>,
    ) -> Result<Lease, String> {
        let key = key.filter(|key| !key.is_empty());
        let Some(key) = key.filter(|_| lock(&self.0.warm).scopes.warming_enabled()) else {
            let process = Process { client: Arc::new(CodexClient::new(true)), wsl };
            return Ok(Lease { clients: self.clone(), key: None, process });
        };
        let other_args = lock(&self.0.warm)
            .starts
            .get(key)
            .is_some_and(|(_, args, _)| *args != spawn.prefix_args);
        if other_args {
            self.evict(key).await;
        }
        let (generation, path, start) = {
            let mut warm = lock(&self.0.warm);
            let (generation, path, changes) = warm.scopes.acquire(key, pin, self.now());
            self.tell(changes);
            let entry = warm.starts.entry(key.to_owned()).or_default();
            if entry.0 != generation {
                *entry = (generation, spawn.prefix_args.clone(), Start::default());
            }
            let start = Arc::clone(&entry.2);
            self.schedule(&mut warm);
            (generation, path, start)
        };
        let started = start.get_or_init(|| connect(spawn.clone(), wsl)).await.clone();
        let mut warm = lock(&self.0.warm);
        match started {
            Ok(process) => {
                if path == AcquirePath::Cold {
                    warm.scopes.cold_started(key, generation);
                }
                Ok(Lease { clients: self.clone(), key: Some(key.to_owned()), process })
            }
            Err(message) => {
                if path == AcquirePath::Cold {
                    self.tell(warm.scopes.cold_failed(key, generation));
                } else {
                    self.tell(warm.scopes.attach_failed(key, generation));
                }
                if !warm.scopes.has(key) {
                    warm.starts.remove(key);
                }
                Err(message)
            }
        }
    }

    /// Whether `key` has a process, parked or in a turn (tests).
    pub fn is_warm(&self, key: &str) -> bool {
        lock(&self.0.warm).scopes.is_warm(key)
    }

    /// Keys of chats with clients.
    pub fn warm_keys(&self) -> Vec<String> {
        lock(&self.0.warm).scopes.keys()
    }

    /// Stop a chat's parked process, if it has one.
    pub async fn evict(&self, key: &str) {
        let start = {
            let mut warm = lock(&self.0.warm);
            let (generation, changes) = warm.scopes.evict(key);
            self.tell(changes);
            let start = generation.and_then(|_| warm.starts.remove(key));
            self.schedule(&mut warm);
            start
        };
        let Some((_, _, start)) = start else { return };
        // One that still starts is stopped once it has.
        let started = start
            .get_or_init(|| async {
                Err("The chat's Codex process was stopped while it started".to_owned())
            })
            .await;
        if let Ok(process) = started {
            close(process.clone()).await;
        }
    }

    /// Stop every warm process. One in a turn ends that turn.
    pub async fn stop(&self) {
        let keys: Vec<String> = lock(&self.0.warm).starts.keys().cloned().collect();
        let mut stops = tokio::task::JoinSet::new();
        for key in keys {
            let clients = self.clone();
            stops.spawn(async move { clients.evict(&key).await });
        }
        stops.join_all().await;
    }

    /// Wake when the next parked process has been idle for long enough.
    fn schedule(&self, warm: &mut Warm) {
        if let Some(timer) = warm.timer.take() {
            timer.abort();
        }
        let Some(at) = warm.scopes.next_deadline() else { return };
        let clients = self.clone();
        warm.timer = Some(tokio::spawn(async move {
            let wait = Duration::from_secs_f64((at - clients.now()).max(0.0) / 1000.0);
            tokio::time::sleep(wait).await;
            let due = {
                let mut warm = lock(&clients.0.warm);
                // The deadline is this timer's own, whatever the clock's fractions say.
                let due = warm.scopes.take_due(clients.now().max(at));
                warm.timer = None;
                clients.schedule(&mut warm);
                due
            };
            for key in due {
                let clients = clients.clone();
                tokio::spawn(async move { clients.evict(&key).await });
            }
        }));
    }
}

impl Lease {
    /// The client, to run a turn on.
    pub fn client(&self) -> Arc<CodexClient> {
        Arc::clone(&self.process.client)
    }

    /// The turn is over. `keep` parks a warm process for the chat's next
    /// turn: say it only after a turn that ended well and was not stopped.
    pub async fn release(self, keep: bool) {
        let Some(key) = self.key else { return close(self.process).await };
        let action = {
            let mut warm = lock(&self.clients.0.warm);
            let (action, changes) = warm.scopes.release(&key, keep, self.clients.now());
            self.clients.tell(changes);
            self.clients.schedule(&mut warm);
            action
        };
        drop(self.process);
        if action == ReleaseAction::Evict {
            self.clients.evict(&key).await;
        }
    }
}
