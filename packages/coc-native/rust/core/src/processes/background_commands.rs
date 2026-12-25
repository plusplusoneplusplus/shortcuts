//! Ending a shell command that a chat's agent left running after its turn (was
//! part of coc's `server/streaming/background-tasks-registry.ts`).
//!
//! The provider names such a command by its PID alone. [`capture`] writes down
//! the command's process tree with each process's birth time while it is known
//! to be the command's; [`stop`] ends only processes that still have theirs, so
//! a PID that another program got meanwhile is left alone. Commands are never
//! looked up by their text.
//!
//! [`begin`] and [`since`] do the same for the agent of a reply that is cut off
//! (`agent_work`), whose earlier commands go on.

use std::collections::{HashMap, HashSet};
use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::process_tree::{self, ProcessHost, ProcessRow, Snapshot, SystemHost, DEFAULT_GRACE};

const UNKNOWN: &str = "This command cannot be stopped here: its process could not be identified.";
const STILL_RUNS: &str = "The background command is still running after Stop.";
/// The process list can drop a killed process before it has finished exiting
/// (Windows: the kill returns first), so it gets this many looks to go.
const EXIT_LOOKS: usize = 80;
const EXIT_LOOK: Duration = Duration::from_millis(25);
#[cfg(not(any(windows, target_os = "linux")))]
const BIRTHS_TIMEOUT: Duration = Duration::from_secs(5);

/// The machine, as far as commands need it; tests supply a fake.
pub trait CommandHost: ProcessHost {
    /// Whether a process has this PID, also one that may not be signalled.
    fn is_running(&self, pid: u32) -> bool;
    /// When each of these processes started, as text to compare. Those that
    /// are gone are left out; an error may only mean that all are.
    fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>>;
}

impl CommandHost for SystemHost {
    fn is_running(&self, pid: u32) -> bool {
        process_tree::is_running(pid)
    }

    #[cfg(windows)]
    fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>> {
        let birth = |pid: &u32| Some((*pid, process_tree::started_at(*pid)?.to_string()));
        Ok(pids.iter().filter_map(birth).collect())
    }

    /// In clock ticks since the boot: the times `ps` works out can differ by a
    /// second from one look to the next.
    #[cfg(target_os = "linux")]
    fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>> {
        let birth = |pid: &u32| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            // The program's name, in brackets, may hold anything.
            let (_, fields) = stat.rsplit_once(')')?;
            Some((*pid, fields.split_whitespace().nth(19)?.to_owned()))
        };
        Ok(pids.iter().filter_map(birth).collect())
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>> {
        let pids: Vec<_> = pids.iter().map(u32::to_string).collect();
        let args = ["-p", &pids.join(","), "-o", "pid=,lstart="].map(String::from);
        Ok(parse_births(&crate::child_process::output_text("ps", &args, BIRTHS_TIMEOUT)?))
    }
}

/// `<pid> <birth>` lines.
#[cfg(not(any(windows, target_os = "linux")))]
fn parse_births(text: &str) -> HashMap<u32, String> {
    let line = |line: &str| {
        let (pid, birth) = line.trim().split_once(char::is_whitespace)?;
        Some((pid.parse().ok()?, birth.trim().to_owned()))
    };
    text.lines().filter_map(line).filter(|(_, birth)| !birth.is_empty()).collect()
}

/// A command's processes as they were when it was reported.
#[derive(Clone, Debug)]
pub struct Tree {
    snapshot: Snapshot,
    births: HashMap<u32, String>,
    /// Go on, with what they started, when the rest is ended.
    keep: HashSet<u32>,
    /// False when it could not be told which processes are the command's.
    pub known: bool,
}

impl Tree {
    /// Its processes with their births.
    pub fn processes(&self) -> impl Iterator<Item = (&ProcessRow, &String)> {
        let births = |row: &ProcessRow| self.births.get(&row.pid);
        self.snapshot.members.iter().filter_map(move |row| Some((row, births(row)?)))
    }

    /// With the processes of an earlier look at the same agent.
    pub fn with(mut self, earlier: Tree) -> Self {
        for member in earlier.snapshot.members {
            if self.births.contains_key(&member.pid) {
                continue;
            }
            if let Some(birth) = earlier.births.get(&member.pid) {
                self.births.insert(member.pid, birth.clone());
                self.snapshot.members.push(member);
            }
        }
        self
    }
}

/// Write down the tree of the command `pid`.
pub fn capture(pid: u32, host: &dyn CommandHost) -> Tree {
    let snapshot = process_tree::capture(pid, host);
    let births = births(&snapshot.members, host);
    // A child that exited meanwhile has no birth time, and nothing left to stop.
    let unknown =
        |member: &ProcessRow| !births.contains_key(&member.pid) && host.is_running(member.pid);
    let known = !snapshot.members.is_empty() && !snapshot.members.iter().any(unknown);
    Tree { snapshot, births, keep: HashSet::new(), known }
}

/// An agent's processes when it began a reply, by PID with their births.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Began {
    pub pid: u32,
    births: HashMap<u32, String>,
}

/// Write down the agent `pid` as it begins a reply. Without `keeps_earlier`
/// the end of this reply ends what the agent had started before, too.
pub fn begin(pid: u32, keeps_earlier: bool, host: &dyn CommandHost) -> Began {
    let mut births = capture(pid, host).births;
    births.retain(|child, _| keeps_earlier || *child == pid);
    Began { pid, births }
}

impl Began {
    /// The agent itself is also what it ran when it began its `first` reply,
    /// such as the program that its launcher started: no reply had left it.
    pub fn without_parts(&mut self, first: &Began) {
        let agent = self.pid;
        self.births.retain(|pid, birth| *pid == agent || first.births.get(pid) != Some(birth));
    }

    /// When the agent itself started, as [`CommandHost::births`] tells it.
    pub fn birth(&self) -> Option<&String> {
        self.births.get(&self.pid)
    }

    /// Whether the agent still runs, and not another program with its PID.
    pub fn runs(&self, host: &dyn CommandHost) -> bool {
        let births = host.births(&[self.pid]).unwrap_or_default();
        births.contains_key(&self.pid) && births.get(&self.pid) == self.birth()
    }
}

/// The agent and what it started since it began the reply. Kept out: what it
/// had started before and moved out of its own process group, such as a server
/// that an earlier reply left running ([`Began::without_parts`] tells those
/// apart where there are no groups). `None` when the agent has ended.
pub fn since(began: &Began, host: &dyn CommandHost) -> Option<Tree> {
    let mut tree = capture(began.pid, host);
    let same = |pid: u32| {
        let birth = tree.births.get(&pid);
        birth.is_some() && birth == began.births.get(&pid)
    };
    if !same(began.pid) {
        return None;
    }
    let members = &mut tree.snapshot.members;
    let earlier =
        |row: &&ProcessRow| row.pid != began.pid && row.pgid != Some(began.pid) && same(row.pid);
    tree.keep = members.iter().filter(earlier).map(|row| row.pid).collect();
    let ends = process_tree::descendants_except(members, [began.pid], &tree.keep);
    members.retain(|row| ends.contains(&row.pid));
    Some(tree)
}

fn births(members: &[ProcessRow], host: &dyn CommandHost) -> HashMap<u32, String> {
    let pids: Vec<u32> = members.iter().map(|member| member.pid).collect();
    // One that runs without a birth time is unknown, whatever the reason.
    if pids.is_empty() {
        HashMap::new()
    } else {
        host.births(&pids).unwrap_or_default()
    }
}

/// End what is left of a command's tree. The error is for the user.
pub fn stop(tree: &Tree, host: &dyn CommandHost) -> Result<(), &'static str> {
    if tree.snapshot.members.is_empty() {
        return if host.is_running(tree.snapshot.root_pid) { Err(UNKNOWN) } else { Ok(()) };
    }
    let now = births(&tree.snapshot.members, host);
    let mut members = Vec::new();
    for member in &tree.snapshot.members {
        match (tree.births.get(&member.pid), now.get(&member.pid)) {
            (Some(then), Some(now)) if then == now => members.push(member.clone()),
            // Another program's by now.
            (Some(_), Some(_)) => {}
            _ if host.is_running(member.pid) => return Err(UNKNOWN),
            _ => {}
        }
    }
    let left = Snapshot { root_pid: tree.snapshot.root_pid, members };
    let ended = process_tree::terminate_except(&left, &tree.keep, DEFAULT_GRACE, host);
    if !ended.survivors.is_empty() {
        return Err(STILL_RUNS);
    }
    let mut left = left.members;
    for look in 0.. {
        left.retain(|member| host.is_running(member.pid));
        let now = births(&left, host);
        left.retain(|member| now.get(&member.pid) == tree.births.get(&member.pid));
        if left.is_empty() {
            break;
        }
        if look == EXIT_LOOKS {
            return Err(STILL_RUNS);
        }
        host.sleep(EXIT_LOOK);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;
    use crate::process_tree::Signal;

    /// Processes by PID with their birth times; a killed one stays for `lingers` looks.
    #[derive(Default)]
    struct Table {
        rows: RefCell<Vec<(ProcessRow, String)>>,
        exiting: RefCell<Vec<(u32, String)>>,
        lingers: Cell<usize>,
        unreadable: Cell<bool>,
        signalled: RefCell<Vec<u32>>,
    }

    impl Table {
        fn with(rows: &[(u32, u32, &str)]) -> Self {
            let table = Self::default();
            for (pid, ppid, birth) in rows {
                table.add(*pid, *ppid, birth);
            }
            table
        }

        fn add(&self, pid: u32, ppid: u32, birth: &str) {
            let row =
                ProcessRow { pid, ppid, pgid: Some(pid), name: "sleep".into(), started: None };
            self.rows.borrow_mut().push((row, birth.to_owned()));
        }

        fn remove(&self, pid: u32) {
            self.rows.borrow_mut().retain(|(row, _)| row.pid != pid);
        }
    }

    impl ProcessHost for Table {
        fn windows(&self) -> bool {
            false
        }

        fn list(&self) -> io::Result<Vec<ProcessRow>> {
            Ok(self.rows.borrow().iter().map(|(row, _)| row.clone()).collect())
        }

        fn signal(&self, pid: u32, _signal: Signal) -> io::Result<()> {
            self.signalled.borrow_mut().push(pid);
            let gone = self.rows.borrow().iter().find(|(row, _)| row.pid == pid).cloned();
            self.exiting.borrow_mut().extend(gone.map(|(row, birth)| (row.pid, birth)));
            self.remove(pid);
            Ok(())
        }

        fn end(&self, _process: &ProcessRow, _tree: bool) {}

        fn self_pid(&self) -> u32 {
            1000
        }

        fn sleep(&self, _duration: Duration) {
            match self.lingers.get() {
                0 | 1 => self.exiting.borrow_mut().clear(),
                looks => self.lingers.set(looks - 1),
            }
        }
    }

    impl CommandHost for Table {
        fn is_running(&self, pid: u32) -> bool {
            self.births_of(pid).is_some()
        }

        fn births(&self, pids: &[u32]) -> io::Result<HashMap<u32, String>> {
            if self.unreadable.get() {
                return Err(io::ErrorKind::TimedOut.into());
            }
            Ok(pids.iter().filter_map(|pid| Some((*pid, self.births_of(*pid)?))).collect())
        }
    }

    impl Table {
        fn births_of(&self, pid: u32) -> Option<String> {
            let rows = self.rows.borrow();
            let live = rows.iter().find(|(row, _)| row.pid == pid).map(|(_, birth)| birth.clone());
            let exiting = self.exiting.borrow();
            live.or_else(|| {
                exiting.iter().find(|(id, _)| *id == pid).map(|(_, birth)| birth.clone())
            })
        }
    }

    #[test]
    fn ends_the_commands_tree_and_nothing_else() {
        let table = Table::with(&[(10, 1, "a"), (11, 10, "b"), (20, 1, "a")]);
        let tree = capture(10, &table);
        assert!(tree.known);
        table.lingers.set(5);
        assert_eq!(stop(&tree, &table), Ok(()));
        let mut signalled = table.signalled.borrow().clone();
        signalled.sort_unstable();
        assert_eq!(signalled, [10, 11]);
    }

    #[test]
    fn leaves_a_pid_that_another_program_got_alone() {
        let table = Table::with(&[(10, 1, "a")]);
        let tree = capture(10, &table);
        table.remove(10);
        assert_eq!(stop(&tree, &table), Ok(()), "it ended by itself");
        table.add(10, 1, "later");
        assert_eq!(stop(&tree, &table), Ok(()));
        assert!(table.signalled.borrow().is_empty());
    }

    #[test]
    fn does_not_signal_what_it_cannot_tell_apart() {
        let table = Table::with(&[(10, 1, "a")]);
        table.unreadable.set(true);
        let tree = capture(10, &table);
        assert!(!tree.known);
        table.unreadable.set(false);
        assert_eq!(stop(&tree, &table), Err(UNKNOWN));
        let known = capture(10, &table);
        table.unreadable.set(true);
        assert_eq!(stop(&known, &table), Err(UNKNOWN), "nor when it cannot tell any more");
        assert!(table.signalled.borrow().is_empty());
    }

    #[test]
    fn a_cut_off_reply_ends_with_its_agent_and_earlier_commands_go_on() {
        // The agent, a server that an earlier reply left, and one that shares its group.
        let table = Table::with(&[(10, 1, "a"), (11, 10, "b"), (12, 10, "c")]);
        table.rows.borrow_mut()[2].0.pgid = Some(10);
        let began = begin(10, true, &table);
        let all = begin(10, false, &table);
        // This reply's, and one that the earlier server starts now.
        table.add(13, 10, "d");
        table.add(14, 11, "e");
        let ends = |began: &Began| {
            let members = since(began, &table).unwrap().snapshot.members;
            members.iter().map(|row| row.pid).collect::<Vec<_>>()
        };
        assert_eq!(ends(&began), [10, 12, 13]);
        assert_eq!(ends(&all), [10, 11, 12, 13, 14]);

        assert_eq!(stop(&since(&began, &table).unwrap(), &table), Ok(()));
        assert!(!began.runs(&table));
        assert_eq!(
            table.rows.borrow().iter().map(|(row, _)| row.pid).collect::<Vec<_>>(),
            [11, 14]
        );
        // Another program with the agent's number.
        table.add(10, 1, "later");
        assert!(!began.runs(&table) && since(&began, &table).is_none());
    }

    #[test]
    fn what_a_launched_agent_starts_ends_with_a_later_reply_too() {
        // A launcher and the agent, in groups of their own as if there were none.
        let table = Table::with(&[(10, 1, "a"), (11, 10, "b")]);
        let first = begin(10, true, &table);
        // Left by the first reply; then the second begins and starts one.
        table.add(12, 11, "c");
        let mut second = begin(10, true, &table);
        second.without_parts(&first);
        table.add(13, 11, "d");
        let tree = since(&second, &table).unwrap();
        assert_eq!(tree.processes().map(|(row, _)| row.pid).collect::<Vec<_>>(), [10, 11, 13]);
        assert_eq!(stop(&tree, &table), Ok(()));
        assert_eq!(table.rows.borrow().iter().map(|(row, _)| row.pid).collect::<Vec<_>>(), [12]);
    }

    #[test]
    fn says_when_a_killed_process_does_not_exit() {
        let table = Table::with(&[(10, 1, "a")]);
        let tree = capture(10, &table);
        table.lingers.set(usize::MAX);
        assert_eq!(stop(&tree, &table), Err(STILL_RUNS));
    }

    #[test]
    fn tells_real_processes_apart_by_their_birth() {
        let me = std::process::id();
        let births = SystemHost.births(&[me]).unwrap();
        assert!(SystemHost.is_running(me) && !births[&me].is_empty(), "{births:?}");
        assert!(!SystemHost.is_running(2_147_483_646));
    }

    #[test]
    fn a_real_process_keeps_its_birth_until_it_ends() {
        // Waits for its stdin, which stays open until `kill`.
        let program = if cfg!(windows) { "sort" } else { "cat" };
        let mut command = std::process::Command::new(program);
        command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null());
        let mut child = command.spawn().unwrap();
        let pid = child.id();
        let birth = SystemHost.births(&[pid]).unwrap().remove(&pid);
        assert!(birth.is_some());
        #[cfg(windows)]
        assert!(process_tree::started_at(std::process::id()) < process_tree::started_at(pid));
        assert_eq!(SystemHost.births(&[pid]).unwrap().remove(&pid), birth);
        child.kill().unwrap();
        child.wait().unwrap();
        // `child` still holds the ended process open on Windows.
        assert_eq!(SystemHost.births(&[pid]).unwrap_or_default().remove(&pid), None);
        assert!(!SystemHost.is_running(pid));
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    #[test]
    fn reads_the_lines_of_ps() {
        let births = parse_births("  12 Thu Dec 24 10:00:00 2026\r\n7 later\nx y\n9 \n");
        assert_eq!(births.len(), 2);
        assert_eq!(births[&12], "Thu Dec 24 10:00:00 2026");
        assert_eq!(births[&7], "later");
    }
}
