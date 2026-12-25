//! Process-tree cleanup for one provider CLI process.
//!
//! Stop must end everything a chat's CLI started (background shells, test
//! runners, dev servers and their children) and nothing else. The CLI's own
//! shutdown does not reliably do that: a backgrounded shell can outlive it,
//! get reparented to init, and keep running (and holding memory) for hours.
//!
//! [`capture`] snapshots the root and every descendant while the root is
//! still alive (once it exits, orphans can no longer be found by parent id).
//! [`terminate`] later signals that set plus anything that still descends from
//! it or shares a process group led by one of its members. It never signals
//! the calling process, its ancestors, or its process group, and it only
//! signals a PID whose command name still matches the snapshot, so a recycled
//! PID that now belongs to another program is left alone.
//!
//! The machine is reached through [`ProcessHost`]: [`SystemHost`] lists with
//! `ps` on POSIX and a Win32 snapshot on Windows, signals with `kill(2)` and
//! on Windows ends processes through their handles; tests use an in-memory
//! table.

use std::collections::{HashMap, HashSet};
use std::io;
use std::thread;
use std::time::Duration;

#[cfg(any(not(windows), test))]
use crate::child_process;

/// One process as listed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessRow {
    pub pid: u32,
    /// 0 when the process that started it has ended (Windows), unless a
    /// [`Held`] still keeps that one's PID.
    pub ppid: u32,
    /// Process group id (POSIX only).
    pub pgid: Option<u32>,
    /// Executable name, used to detect a recycled PID.
    pub name: String,
    /// When it started, in 100 ns steps since 1601 (Windows only, where a PID
    /// is soon given to the next program). `None` when that can't be read.
    pub started: Option<u64>,
}

/// A frozen set of processes that belonged to one root when captured.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub root_pid: u32,
    pub members: Vec<ProcessRow>,
}

/// What [`terminate`] did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TerminateResult {
    /// PIDs that were signalled.
    pub signalled: Vec<u32>,
    /// PIDs still alive after the forced kill.
    pub survivors: Vec<u32>,
}

/// The default wait between the polite and the forced kill.
pub const DEFAULT_GRACE: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signal {
    Term,
    Kill,
}

/// End `root` and what it started, and what those start meanwhile. A process
/// that ends frees its PID for the next one that starts, so each is held (its
/// PID stays its own) before it is trusted to be of the tree. The caller holds
/// `root`. `hold` also answers when the process started.
#[cfg(any(windows, test))]
fn end_tree<H>(
    root: (u32, H, u64),
    list: impl Fn() -> io::Result<Vec<ProcessRow>>,
    hold: impl Fn(u32) -> Option<(H, u64)>,
    end: impl Fn(u32, &H),
) {
    /// More looks than any tree needs; it could start processes for ever.
    const LOOKS: usize = 20;
    end(root.0, &root.1);
    let mut tree = HashMap::from([(root.0, (root.1, root.2))]);
    // Held after they were listed: another process may have the PID by then.
    let mut unsure: HashMap<u32, (u32, H, u64)> = HashMap::new();
    for _ in 0..LOOKS {
        let Ok(rows) = list() else { return };
        for row in &rows {
            let Some((parent, held, started)) = unsure.remove(&row.pid) else { continue };
            if parent == row.ppid {
                end(row.pid, &held);
                tree.insert(row.pid, (held, started));
            }
        }
        // One that is gone has ended, and what it had started has not.
        tree.extend(unsure.drain().map(|(pid, (_, held, started))| (pid, (held, started))));
        let mut found: Vec<u32> = tree.keys().copied().collect();
        while let Some(parent) = found.pop() {
            let since = tree.get(&parent).map(|(_, started)| *started);
            let since = since.or_else(|| unsure.get(&parent).map(|(.., started)| *started));
            for row in rows.iter().filter(|row| row.ppid == parent && row.pid != parent) {
                if tree.contains_key(&row.pid) || unsure.contains_key(&row.pid) {
                    continue;
                }
                // Else its parent is an earlier process with that PID.
                let child = hold(row.pid).filter(|(_, started)| Some(*started) >= since);
                if let Some((held, started)) = child {
                    unsure.insert(row.pid, (parent, held, started));
                    found.push(row.pid);
                }
            }
        }
        if unsure.is_empty() {
            return;
        }
    }
}

/// End the process and what it started, by the processes themselves and not by
/// their PIDs as `taskkill` does. False when it can't be opened, or is another
/// process by now than the one with its `known_start`.
#[cfg(windows)]
pub fn end_tree_of(root: u32, known_start: Option<u64>) -> bool {
    let access = windows::PROCESS_TERMINATE | windows::PROCESS_QUERY_LIMITED_INFORMATION;
    let hold = |pid| {
        let process = windows::open(pid, access).ok()?;
        let started = windows::started_at(&process)?;
        Some((process, started))
    };
    let Some((process, started)) = hold(root) else { return false };
    if known_start.is_some_and(|known| known != started) {
        return false;
    }
    end_tree((root, process, started), windows::list, hold, |_, process| windows::end(process));
    true
}

/// The machine's process table and signals; tests supply a fake.
pub trait ProcessHost {
    /// Whether processes are ended ([`Self::end`]) rather than signalled.
    fn windows(&self) -> bool;
    /// Every process on the machine.
    fn list(&self) -> io::Result<Vec<ProcessRow>>;
    /// Send `signal` to one PID.
    fn signal(&self, pid: u32, signal: Signal) -> io::Result<()>;
    /// Windows: end a listed process, or its whole `tree`. Best-effort.
    fn end(&self, process: &ProcessRow, tree: bool);
    fn self_pid(&self) -> u32;
    fn sleep(&self, duration: Duration);
}

/// Parse `ps -A -o pid=,ppid=,pgid=,stat=,comm=` output. Zombies (already
/// dead, waiting to be reaped) are dropped: they cannot be signalled further.
pub fn parse_ps_output(text: &str) -> Vec<ProcessRow> {
    text.lines()
        .filter_map(|line| {
            let mut rest = line.trim_start();
            let mut field = || {
                let end = rest.find(char::is_whitespace)?;
                let value = &rest[..end];
                rest = rest[end..].trim_start();
                Some(value)
            };
            let pid = field()?.parse().ok()?;
            let ppid = field()?.parse().ok()?;
            let pgid = field()?.parse().ok()?;
            let stat = field()?;
            let name = rest.trim();
            if stat.starts_with('Z') || name.is_empty() {
                return None;
            }
            Some(ProcessRow { pid, ppid, pgid: Some(pgid), name: name.to_owned(), started: None })
        })
        .collect()
}

/// Forget parents that are not the ones that started the process. Windows keeps
/// naming a parent that has ended, and gives its PID to the next program: that
/// one would seem to have started the process, or to be this server's ancestor.
/// `started_at`: when a process started, also one that ended while somebody has
/// it open; `None` when that can't be read.
#[cfg(any(windows, test))]
fn forget_ended_parents(rows: &mut [ProcessRow], started_at: impl Fn(u32) -> Option<u64>) {
    let pids: HashSet<u32> = rows.iter().map(|row| row.pid).collect();
    for row in rows.iter_mut().filter(|row| row.ppid != 0) {
        let started_it = match (started_at(row.ppid), started_at(row.pid)) {
            (Some(parent), Some(child)) => parent <= child,
            // Windows' own processes don't let themselves be read, but
            // what a program of this user started does.
            (_, None) => false,
            (None, Some(_)) => pids.contains(&row.ppid),
        };
        if !started_it {
            row.ppid = 0;
        }
    }
}

/// `roots` and their descendants in `rows`.
fn descendants(rows: &[ProcessRow], roots: impl IntoIterator<Item = u32>) -> HashSet<u32> {
    descendants_except(rows, roots, &HashSet::new())
}

/// [`descendants`] without those in `except`, and without theirs.
pub(crate) fn descendants_except(
    rows: &[ProcessRow],
    roots: impl IntoIterator<Item = u32>,
    except: &HashSet<u32>,
) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for row in rows.iter().filter(|row| row.pid != row.ppid) {
        children.entry(row.ppid).or_default().push(row.pid);
    }
    let mut seen = HashSet::new();
    let mut stack: Vec<u32> = roots.into_iter().collect();
    while let Some(pid) = stack.pop() {
        if !except.contains(&pid) && seen.insert(pid) {
            stack.extend(children.get(&pid).into_iter().flatten().copied());
        }
    }
    seen
}

/// PIDs that must never be signalled: this process and its ancestors.
fn protected_pids(rows: &[ProcessRow], self_pid: u32) -> HashSet<u32> {
    let by_pid: HashMap<u32, &ProcessRow> = rows.iter().map(|row| (row.pid, row)).collect();
    let mut out: HashSet<u32> = [self_pid, 0, 1].into();
    let mut current = by_pid.get(&self_pid);
    while let Some(row) = current {
        if !out.insert(row.ppid) {
            break;
        }
        current = by_pid.get(&row.ppid);
    }
    out
}

/// Snapshot `root_pid` and its descendants. Empty when the root is gone, is
/// this process or one of its ancestors, or the listing fails (nothing safe
/// to kill).
pub fn capture(root_pid: u32, host: &dyn ProcessHost) -> Snapshot {
    let empty = Snapshot { root_pid, members: Vec::new() };
    let Ok(rows) = host.list() else { return empty };
    if !rows.iter().any(|row| row.pid == root_pid) {
        return empty;
    }
    let guard = protected_pids(&rows, host.self_pid());
    if guard.contains(&root_pid) {
        return empty;
    }
    let tree = descendants(&rows, [root_pid]);
    let members = rows
        .into_iter()
        .filter(|row| tree.contains(&row.pid) && !guard.contains(&row.pid))
        .collect();
    Snapshot { root_pid, members }
}

fn count(line: &str) {
    use std::io::Write;
    let Some(file) = std::env::var_os("COC_COUNT_LOG") else { return };
    let file = std::fs::OpenOptions::new().create(true).append(true).open(file);
    let _ = file.map(|mut file| file.write_all(format!("{line}\n").as_bytes()));
}

/// Live processes that still belong to the snapshot: members whose name and
/// start still match, their current descendants, and members of process groups led by a
/// member (catches children already reparented away from the tree). Never those
/// in `keep`, nor what they started.
fn live_targets(
    snapshot: &Snapshot,
    keep: &HashSet<u32>,
    rows: &[ProcessRow],
    self_pid: u32,
) -> Vec<ProcessRow> {
    let guard = protected_pids(rows, self_pid);
    let self_group = rows.iter().find(|row| row.pid == self_pid).and_then(|row| row.pgid);
    let by_pid: HashMap<u32, &ProcessRow> = rows.iter().map(|row| (row.pid, row)).collect();
    let mut seeds: HashSet<u32> = snapshot
        .members
        .iter()
        .filter(|member| {
            by_pid
                .get(&member.pid)
                .is_some_and(|row| row.name == member.name && row.started == member.started)
        })
        .map(|member| member.pid)
        .collect();
    let groups: HashSet<u32> = snapshot
        .members
        .iter()
        .filter(|member| member.pgid == Some(member.pid) && member.pgid != self_group)
        .map(|member| member.pid)
        .collect();
    seeds.extend(
        rows.iter()
            .filter(|row| row.pgid.is_some_and(|pgid| groups.contains(&pgid)))
            .map(|row| row.pid),
    );
    for member in &snapshot.members {
        let other = |row: &&&ProcessRow| row.name == member.name && row.started != member.started;
        if let Some(row) = by_pid.get(&member.pid).filter(other) {
            count(&format!("REUSED {} by {self_pid}: {member:?} is now {row:?}", member.name));
        }
    }
    let tree = descendants_except(rows, seeds, keep);
    rows.iter()
        .filter(|row| tree.contains(&row.pid) && !guard.contains(&row.pid))
        .cloned()
        .collect()
}

/// SIGKILL passes before what is left counts as a survivor.
const KILL_ROUNDS: usize = 3;

/// Terminate what is left of a snapshot: SIGTERM, wait `grace`, then SIGKILL
/// whatever survived (Windows: the tree of each top-most remaining
/// member). Safe to call when the root has already exited.
pub fn terminate(snapshot: &Snapshot, grace: Duration, host: &dyn ProcessHost) -> TerminateResult {
    terminate_except(snapshot, &HashSet::new(), grace, host)
}

/// [`terminate`], but the processes in `keep` and what they started go on.
pub(crate) fn terminate_except(
    snapshot: &Snapshot,
    keep: &HashSet<u32>,
    grace: Duration,
    host: &dyn ProcessHost,
) -> TerminateResult {
    if snapshot.members.is_empty() {
        return TerminateResult::default();
    }
    count(&format!("ENDS {}", snapshot.members.len()));
    let self_pid = host.self_pid();
    let mut signalled: Vec<u32> = Vec::new();
    // Polite then forced: signals (an error means already gone or not ours),
    // or on Windows the tree of each top-most member.
    let end = |rows: &[ProcessRow], signal: Signal, signalled: &mut Vec<u32>| {
        let pids: HashSet<u32> = rows.iter().map(|row| row.pid).collect();
        for row in rows {
            let done = if host.windows() {
                let tree = keep.is_empty();
                let top = !tree || signal == Signal::Kill || !pids.contains(&row.ppid);
                if top {
                    host.end(row, tree);
                }
                top
            } else {
                host.signal(row.pid, signal).is_ok()
            };
            if done && !signalled.contains(&row.pid) {
                signalled.push(row.pid);
            }
        }
    };

    let Ok(first) = host.list() else { return TerminateResult::default() };
    let targets = live_targets(snapshot, keep, &first, self_pid);
    if targets.is_empty() {
        return TerminateResult::default();
    }
    end(&targets, Signal::Term, &mut signalled);
    // Track the targets as they look now too. A member that exec'd or setsid'd
    // after the capture (a `perl` that became `sh` and leads its own group)
    // no longer matches its captured name or group; once SIGTERM ends its
    // parent it is reparented away and would otherwise go unseen.
    let mut tracked = snapshot.clone();
    tracked.members.extend(targets.into_iter().filter(|target| !snapshot.members.contains(target)));
    let snapshot = &tracked;

    host.sleep(grace);
    let Ok(after) = host.list() else {
        return TerminateResult { signalled, survivors: Vec::new() };
    };
    // Includes anything spawned during the grace window. A member can fork
    // between a listing and its SIGKILL (a shell loop's next `sleep`), and the
    // orphan stays in the member's group, so kill again until a listing comes
    // back clean.
    let mut remaining = live_targets(snapshot, keep, &after, self_pid);
    for _ in 0..KILL_ROUNDS {
        if remaining.is_empty() {
            break;
        }
        end(&remaining, Signal::Kill, &mut signalled);
        host.sleep(grace.min(Duration::from_millis(500)));
        remaining = match host.list() {
            Ok(rows) => live_targets(snapshot, keep, &rows, self_pid),
            Err(_) => Vec::new(),
        };
    }
    let survivors = remaining.into_iter().map(|row| row.pid).collect();
    TerminateResult { signalled, survivors }
}

/// Whether a process has this PID, also one of another user.
#[cfg(unix)]
pub fn is_running(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only checks that the process exists.
    let sent = unsafe { libc::kill(pid, 0) } == 0;
    // Another user's process refuses the signal, but it is running.
    sent || io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

/// Whether a process has this PID, also one of another user.
#[cfg(windows)]
pub fn is_running(pid: u32) -> bool {
    const ERROR_ACCESS_DENIED: i32 = 5;
    match windows::open(pid, windows::SYNCHRONIZE) {
        Ok(process) => windows::runs(&process),
        Err(error) => error.raw_os_error() == Some(ERROR_ACCESS_DENIED),
    }
}

/// When a running process started, in 100 ns steps since 1601. `None` when it
/// has ended or does not let itself be read.
#[cfg(windows)]
pub fn started_at(pid: u32) -> Option<u64> {
    let held = Held::new(pid)?;
    // An ended process keeps its times for as long as someone has it open.
    windows::runs(&held.process).then_some(held.started)
}

/// A process whose PID no other gets, also once it has ended, so that what it
/// had started can still be told by its parent.
#[cfg(windows)]
pub struct Held {
    process: std::os::windows::io::OwnedHandle,
    /// As [`started_at`] tells it.
    pub started: u64,
}

#[cfg(windows)]
impl Held {
    pub fn new(pid: u32) -> Option<Self> {
        let access = windows::SYNCHRONIZE | windows::PROCESS_QUERY_LIMITED_INFORMATION;
        let process = windows::open(pid, access).ok()?;
        let started = windows::started_at(&process)?;
        Some(Self { process, started })
    }
}

#[cfg(windows)]
mod windows {
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};

    use super::ProcessRow;

    pub const SYNCHRONIZE: u32 = 0x0010_0000;
    pub const PROCESS_TERMINATE: u32 = 1;
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const WAIT_TIMEOUT: u32 = 258;
    const TH32CS_SNAPPROCESS: u32 = 2;
    const ERROR_NO_MORE_FILES: i32 = 18;

    /// Win32's `FILETIME`.
    #[repr(C)]
    #[derive(Default)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    /// Win32's `PROCESSENTRY32W`.
    #[repr(C)]
    struct Entry {
        size: u32,
        usage: u32,
        pid: u32,
        heap: usize,
        module: u32,
        threads: u32,
        ppid: u32,
        priority: i32,
        flags: u32,
        name: [u16; 260],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> RawHandle;
        fn Process32FirstW(snapshot: RawHandle, entry: *mut Entry) -> i32;
        fn Process32NextW(snapshot: RawHandle, entry: *mut Entry) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
        fn TerminateProcess(handle: RawHandle, code: u32) -> i32;
        fn WaitForSingleObject(handle: RawHandle, millis: u32) -> u32;
        fn GetProcessTimes(
            handle: RawHandle,
            created: *mut FileTime,
            exited: *mut FileTime,
            kernel: *mut FileTime,
            user: *mut FileTime,
        ) -> i32;
    }

    pub fn list() -> io::Result<Vec<ProcessRow>> {
        const INVALID_HANDLE_VALUE: isize = -1;
        // SAFETY: the handle is checked before `OwnedHandle` takes it over.
        let snapshot = unsafe {
            let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if handle as isize == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(handle)
        };
        // SAFETY: every field is a number, for which zero is valid.
        let mut entry: Entry = unsafe { std::mem::zeroed() };
        entry.size = std::mem::size_of::<Entry>() as u32;
        let mut rows = Vec::new();
        // SAFETY: the snapshot is open and `entry` says its own size.
        let mut found = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
        while found != 0 {
            let end = entry.name.iter().position(|unit| *unit == 0).unwrap_or(entry.name.len());
            let name = String::from_utf16_lossy(&entry.name[..end]);
            rows.push(ProcessRow {
                pid: entry.pid,
                ppid: entry.ppid,
                pgid: None,
                name,
                started: None,
            });
            // SAFETY: as above.
            found = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
        }
        // Part of a list would hide processes that still run.
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(ERROR_NO_MORE_FILES) => Ok(rows),
            _ => Err(error),
        }
    }

    pub fn open(pid: u32, access: u32) -> io::Result<OwnedHandle> {
        // SAFETY: the handle is checked before `OwnedHandle` takes it over.
        unsafe {
            let handle = OpenProcess(access, 0, pid);
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(OwnedHandle::from_raw_handle(handle))
        }
    }

    /// Needs `PROCESS_TERMINATE`. Does nothing to one that has ended.
    pub fn end(process: &OwnedHandle) {
        // SAFETY: the handle is open.
        unsafe { TerminateProcess(process.as_raw_handle(), 1) };
    }

    /// Needs `SYNCHRONIZE`. A process that has ended is signalled at once.
    pub fn runs(process: &OwnedHandle) -> bool {
        // SAFETY: the handle is open.
        unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT }
    }

    /// Needs `PROCESS_QUERY_LIMITED_INFORMATION`.
    pub fn started_at(process: &OwnedHandle) -> Option<u64> {
        let [mut created, mut exited, mut kernel, mut user] = <[FileTime; 4]>::default();
        let handle = process.as_raw_handle();
        // SAFETY: the handle is open and the four times outlive the call.
        let read =
            unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
        (read != 0).then(|| u64::from(created.high) << 32 | u64::from(created.low))
    }
}

/// This machine.
#[derive(Debug, Clone, Copy, Default)]
pub struct SystemHost;

#[cfg(not(windows))]
const PS_TIMEOUT: Duration = Duration::from_secs(10);

impl ProcessHost for SystemHost {
    fn windows(&self) -> bool {
        cfg!(windows)
    }

    #[cfg(windows)]
    fn list(&self) -> io::Result<Vec<ProcessRow>> {
        let mut rows = windows::list()?;
        rows.iter_mut().for_each(|row| row.started = Held::new(row.pid).map(|held| held.started));
        forget_ended_parents(&mut rows, |pid| Some(Held::new(pid)?.started));
        Ok(rows)
    }

    #[cfg(not(windows))]
    fn list(&self) -> io::Result<Vec<ProcessRow>> {
        let args = ["-A", "-o", "pid=,ppid=,pgid=,stat=,comm="].map(String::from);
        Ok(parse_ps_output(&child_process::output_text("ps", &args, PS_TIMEOUT)?))
    }

    #[cfg(unix)]
    fn signal(&self, pid: u32, signal: Signal) -> io::Result<()> {
        let pid = i32::try_from(pid).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let signal = match signal {
            Signal::Term => libc::SIGTERM,
            Signal::Kill => libc::SIGKILL,
        };
        // SAFETY: `kill(2)` has no memory effects; `pid` is positive (one
        // process, never a group or every process).
        if pid > 0 && unsafe { libc::kill(pid, signal) } == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    #[cfg(not(unix))]
    fn signal(&self, _pid: u32, _signal: Signal) -> io::Result<()> {
        Err(io::Error::from(io::ErrorKind::Unsupported))
    }

    #[cfg(windows)]
    fn end(&self, process: &ProcessRow, tree: bool) {
        if tree {
            end_tree_of(process.pid, process.started);
            return;
        }
        let access = windows::PROCESS_TERMINATE | windows::PROCESS_QUERY_LIMITED_INFORMATION;
        let Ok(held) = windows::open(process.pid, access) else { return };
        if windows::started_at(&held) == process.started {
            windows::end(&held);
        }
    }

    #[cfg(not(windows))]
    fn end(&self, _process: &ProcessRow, _tree: bool) {}

    fn self_pid(&self) -> u32 {
        std::process::id()
    }

    fn sleep(&self, duration: Duration) {
        thread::sleep(duration);
    }
}

#[cfg(test)]
mod tests;
