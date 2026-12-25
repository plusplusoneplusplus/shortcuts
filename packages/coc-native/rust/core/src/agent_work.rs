//! The agents at work on a reply, which end with the server: an agent leads a
//! process group of its own, so nothing else would stop it, or a command it
//! runs, and the work could be done twice once the chat goes on.
//!
//! - A server that **stops** [`capture`]s them, stops its agents its own way,
//!   and then [`end`]s what is left.
//! - For a server that is **killed**, [`enable`] starts this program a second
//!   time as `agent-watch`. It hears on its stdin which agents are at work, and
//!   ends those once that closes, which happens however the server ends.
//!
//! Only the cut-off reply's work ends: idle agents exit by themselves when
//! their stdin closes, and what an earlier reply left running goes on
//! (`processes::background_commands`). Processes are told apart by PID and
//! birth. A process that leaves its agent's tree between two looks of the
//! watcher is not known here.
//!
//! Nothing happens unless [`enable`] was called, as coc-server does at its
//! start: Node, which has this code in its addon, ends its agents itself.

use std::cell::OnceCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsStr;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::child_process;
use crate::process_tree::{ProcessHost, ProcessRow, Signal, SystemHost};
use crate::processes::background_commands::{begin, since, stop, Began, CommandHost, Tree};

/// The first argument that makes coc-server the watcher.
pub const AGENT_WATCH: &str = "agent-watch";

/// How often the watcher looks at what the agents at work have started.
const LOOK: Duration = Duration::from_secs(2);

/// What the watcher hears: an agent began a reply, or without `began` ended it.
#[derive(Serialize, Deserialize)]
struct Line {
    id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    began: Option<Began>,
}

struct Agents {
    /// This program; `None` while nobody asked for this.
    program: Option<PathBuf>,
    watcher: Option<Child>,
    at_work: BTreeMap<u64, Began>,
    ids: u64,
}

static AGENTS: Mutex<Agents> =
    Mutex::new(Agents { program: None, watcher: None, at_work: BTreeMap::new(), ids: 0 });

fn agents() -> MutexGuard<'static, Agents> {
    AGENTS.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Agents {
    fn tell(&mut self, line: &Line) -> io::Result<()> {
        let stdin = self.watcher.as_mut().and_then(|watcher| watcher.stdin.as_mut());
        let stdin = stdin.ok_or(io::ErrorKind::BrokenPipe)?;
        stdin.write_all(format!("{}\n", serde_json::to_string(line)?).as_bytes())
    }

    /// Start a watcher that knows of all agents at work.
    fn watch(&mut self) -> io::Result<()> {
        let Some(program) = &self.program else { return Ok(()) };
        let mut command =
            child_process::command(program, &[AGENT_WATCH.to_owned()], Stdio::piped());
        let watcher = command.stdout(Stdio::null()).stderr(Stdio::null()).spawn()?;
        if let Some(mut ended) = self.watcher.replace(watcher) {
            let _ = ended.kill();
            let _ = ended.wait();
        }
        for (id, began) in self.at_work.clone() {
            self.tell(&Line { id, began: Some(began) })?;
        }
        Ok(())
    }
}

/// Look after the agents of this process from now on. `program` is coc-server.
pub fn enable(program: PathBuf) -> io::Result<()> {
    let mut agents = agents();
    agents.program = Some(program);
    agents.watch()
}

/// An agent at work, until this is dropped.
#[must_use]
pub struct AtWork(Option<u64>);

/// The agent `pid` is about to begin a reply. Call it before the agent hears of
/// that, off the async runtime: it reads the process list. `keeps_earlier` as in
/// [`background_commands::begin`](begin).
pub fn at_work(pid: u32, keeps_earlier: bool) -> AtWork {
    if agents().program.is_none() {
        return AtWork(None);
    }
    let began = begin(pid, keeps_earlier, &SystemHost);
    let mut agents = agents();
    agents.ids += 1;
    let id = agents.ids;
    agents.at_work.insert(id, began.clone());
    // One that somebody ended is replaced.
    if agents.tell(&Line { id, began: Some(began) }).is_err() {
        if let Err(error) = agents.watch() {
            eprintln!("[coc-server] running agents would outlive a killed server: {error}");
        }
    }
    AtWork(Some(id))
}

impl Drop for AtWork {
    fn drop(&mut self) {
        let Some(id) = self.0 else { return };
        let mut agents = agents();
        agents.at_work.remove(&id);
        // A watcher that is gone hears of the others with the next reply.
        let _ = agents.tell(&Line { id, began: None });
    }
}

/// The agents at work and what they started for their replies.
pub fn capture() -> Vec<Tree> {
    let at_work: Vec<Began> = agents().at_work.values().cloned().collect();
    let host = ListedOnce::default();
    at_work.iter().filter_map(|began| since(began, &host)).collect()
}

/// End what still runs of `trees`, all at the same time.
pub fn end(trees: &[Tree]) {
    thread::scope(|scope| {
        for tree in trees {
            scope.spawn(|| {
                if let Err(error) = stop(tree, &SystemHost) {
                    eprintln!("[coc-server] an agent was not ended with the server: {error}");
                }
            });
        }
    });
}

/// Whether this program was started as the watcher.
pub fn is_agent_watch(first: Option<&OsStr>) -> bool {
    first.is_some_and(|first| first == AGENT_WATCH)
}

/// The watcher: follow `input` to its end, then end the agents still at work.
///
/// Their stdin closes at the same moment. One that exits before it was looked
/// at leaves its children without a parent, so nobody could tell whose they
/// are: the agents are held meanwhile, and [looked at](LOOK) all the time. On
/// Windows, where they can't be held, their PIDs are, and children go on
/// naming those ([`Watched::held`]).
pub fn run_agent_watch(input: impl BufRead + Send + 'static) {
    let (lines, heard) = mpsc::channel();
    thread::spawn(move || {
        for line in input.lines().map_while(Result::ok) {
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    let mut at_work: BTreeMap<u64, Watched> = BTreeMap::new();
    let mut looked = Instant::now();
    loop {
        let line = if at_work.is_empty() {
            heard.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            heard.recv_timeout(LOOK.saturating_sub(looked.elapsed()))
        };
        match line.map(|line| serde_json::from_str(&line)) {
            Ok(Ok(Line { id, began: Some(began) })) => {
                drop(at_work.insert(id, Watched::new(began)))
            }
            Ok(Ok(Line { id, began: None })) => drop(at_work.remove(&id)),
            Ok(Err(_)) => {}
            Err(RecvTimeoutError::Timeout) => {
                look(&mut at_work);
                looked = Instant::now();
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    let mut held = Vec::new();
    for Watched { began, .. } in at_work.values() {
        if began.runs(&SystemHost) {
            signal_group(began.pid, Pause::Stop);
            held.push(began.pid);
        }
    }
    look(&mut at_work);
    held.into_iter().for_each(|pid| signal_group(pid, Pause::Continue));
    let trees: Vec<Tree> = at_work.into_values().filter_map(|agent| agent.seen).collect();
    end(&trees);
}

/// An agent as the watcher knows it.
struct Watched {
    began: Began,
    /// What it had started when it was last looked at.
    seen: Option<Tree>,
    /// Until the reply is over; not when another program has the PID.
    #[cfg(windows)]
    held: Option<crate::process_tree::Held>,
}

impl Watched {
    fn new(began: Began) -> Self {
        #[cfg(windows)]
        let held = crate::process_tree::Held::new(began.pid)
            .filter(|held| began.birth() == Some(&held.started.to_string()));
        Self {
            began,
            seen: None,
            #[cfg(windows)]
            held,
        }
    }

    /// The agent's birth while its PID can't be another program's.
    fn held(&self) -> Option<(u32, String)> {
        #[cfg(windows)]
        let held = self.held.is_some();
        #[cfg(not(windows))]
        let held = false;
        held.then(|| self.began.birth().map(|birth| (self.began.pid, birth.clone()))).flatten()
    }
}

/// Add what the agents have started by now to what was seen of them.
fn look(at_work: &mut BTreeMap<u64, Watched>) {
    let held = at_work.values().filter_map(Watched::held).collect();
    let host = ListedOnce { rows: OnceCell::new(), held };
    for Watched { began, seen, .. } in at_work.values_mut() {
        *seen = match (since(began, &host), seen.take()) {
            (Some(now), Some(earlier)) => Some(now.with(earlier)),
            (now, earlier) => now.or(earlier),
        };
    }
}

/// The machine, its processes listed at most once: on macOS and Linux that
/// starts `ps`.
#[derive(Default)]
struct ListedOnce {
    rows: OnceCell<Vec<ProcessRow>>,
    /// Agents with their births that are listed also once they have ended.
    held: HashMap<u32, String>,
}

impl ProcessHost for ListedOnce {
    fn windows(&self) -> bool {
        SystemHost.windows()
    }

    fn list(&self) -> io::Result<Vec<ProcessRow>> {
        if self.rows.get().is_none() {
            let mut rows = SystemHost.list()?;
            let listed: HashSet<u32> = rows.iter().map(|row| row.pid).collect();
            let ended = self.held.keys().filter(|pid| !listed.contains(pid));
            let name = String::from("an agent that has ended");
            rows.extend(ended.map(|&pid| ProcessRow {
                pid,
                ppid: 0,
                pgid: None,
                name: name.clone(),
            }));
            let _ = self.rows.set(rows);
        }
        Ok(self.rows.get().cloned().unwrap_or_default())
    }

    fn signal(&self, pid: u32, signal: Signal) -> io::Result<()> {
        SystemHost.signal(pid, signal)
    }

    fn taskkill(&self, pid: u32, tree: bool) {
        SystemHost.taskkill(pid, tree);
    }

    fn self_pid(&self) -> u32 {
        SystemHost.self_pid()
    }

    fn sleep(&self, duration: Duration) {
        SystemHost.sleep(duration);
    }
}

impl CommandHost for ListedOnce {
    fn is_running(&self, pid: u32) -> bool {
        SystemHost.is_running(pid)
    }

    fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>> {
        let mut births = SystemHost.births(pids)?;
        let held = pids.iter().filter_map(|pid| Some((*pid, self.held.get(pid)?.clone())));
        births.extend(held);
        Ok(births)
    }
}

#[derive(Clone, Copy)]
enum Pause {
    Stop,
    Continue,
}

/// Hold the process group that this agent leads, or let it go on.
#[cfg(unix)]
fn signal_group(pid: u32, pause: Pause) {
    let signal = match pause {
        Pause::Stop => libc::SIGSTOP,
        Pause::Continue => libc::SIGCONT,
    };
    if let Some(pid) = i32::try_from(pid).ok().filter(|pid| *pid > 1) {
        // SAFETY: `kill(2)` has no memory effects; the group is one agent's.
        unsafe { libc::kill(-pid, signal) };
    }
}

/// Windows remembers a process's parent after that has ended.
#[cfg(not(unix))]
fn signal_group(_pid: u32, _pause: Pause) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_that_has_ended_is_listed_while_its_pid_is_held() {
        const GONE: u32 = 2_147_483_646;
        let me = std::process::id();
        let held = HashMap::from([(GONE, "a".to_owned())]);
        let host = ListedOnce { rows: OnceCell::new(), held };
        let rows = host.list().unwrap();
        assert!(rows.iter().any(|row| row.pid == me));
        assert_eq!(rows.iter().filter(|row| row.pid == GONE).count(), 1);
        let births = host.births(&[me, GONE]).unwrap();
        assert_eq!((births.len(), &births[&GONE][..]), (2, "a"));
        assert!(!host.is_running(GONE));
        assert!(ListedOnce::default().list().unwrap().iter().all(|row| row.pid != GONE));
    }
}
