//! Which git processes a caller started still run, also after the caller
//! was killed.
//!
//! A git runs in a process group of its own ([`super::run_git`]), so when the
//! process that started it is killed, the git lives on and goes on writing
//! its repository. A caller that must not run beside such a git (the notes
//! sync's mirror) passes a [`RunningRecord`]: every git it starts gets an
//! entry in the record's folder while it runs, and the entry is removed once
//! that git has ended. An entry whose git is gone was left by a killed
//! caller. [`RunningRecord::still_running`] tells them apart.
//!
//! An entry is an empty file whose name holds everything:
//! `<pid>_<start>_<name>`. Creating a file is atomic, so an entry is never
//! half written. `<start>` tells a reused process id apart, the way
//! `process_tree` does: the process's start time (Linux: clock ticks since
//! boot from `/proc/<pid>/stat`; Windows: 100 ns steps since 1601), empty
//! where it can't be read (macOS), and then the program's name stands in.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// The folder of one caller's running gits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningRecord {
    dir: PathBuf,
}

/// One git that was still running when asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningGit {
    pub pid: u32,
    pub name: String,
}

impl RunningRecord {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        RunningRecord { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Enter a process just started from `program`; answers the entry, to
    /// remove once the process has ended.
    pub fn add(&self, pid: u32, program: &Path) -> io::Result<PathBuf> {
        fs::create_dir_all(&self.dir)?;
        let start = started(pid).map(|start| start.to_string()).unwrap_or_default();
        let entry = self.dir.join(format!("{pid}_{start}_{}", name_of(program)));
        fs::File::create(&entry)?;
        Ok(entry)
    }

    /// The entered gits that still run. Entries whose process has ended, or
    /// whose process id now belongs to another program, are removed. An
    /// error when that can't be told: the folder or an entry can't be read,
    /// or the processes can't be listed.
    pub fn still_running(&self) -> Result<Vec<RunningGit>, String> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(format!("cannot read {}: {error}", self.dir.display())),
        };
        let mut running = Vec::new();
        for entry in entries {
            let entry =
                entry.map_err(|error| format!("cannot read {}: {error}", self.dir.display()))?;
            let file_name = entry.file_name().to_string_lossy().into_owned();
            let Some((pid, start, name)) = parse_entry(&file_name) else {
                return Err(format!("cannot read the entry {file_name} in {}", self.dir.display()));
            };
            if runs(pid, start, &name)? {
                running.push(RunningGit { pid, name });
            } else {
                let _ = fs::remove_file(entry.path());
            }
        }
        running.sort_by_key(|git| git.pid);
        Ok(running)
    }
}

fn parse_entry(file_name: &str) -> Option<(u32, Option<u64>, String)> {
    let mut parts = file_name.splitn(3, '_');
    let pid = parts.next()?.parse().ok().filter(|pid| *pid > 0)?;
    let start = match parts.next()? {
        "" => None,
        start => Some(start.parse().ok()?),
    };
    let name = parts.next().filter(|name| !name.is_empty())?;
    Some((pid, start, name.to_owned()))
}

/// The program's name as process lists show it: the file name without
/// `.exe`, in lower case.
fn name_of(program: &Path) -> String {
    let stem = program.file_stem().unwrap_or(program.as_os_str()).to_string_lossy();
    let name: String = stem.chars().filter(|c| *c != '_').collect();
    if name.is_empty() {
        "program".to_owned()
    } else {
        name.to_lowercase()
    }
}

/// Whether the process `pid` is the one entered: started at `start`, or,
/// with no start, running `name`.
#[cfg(target_os = "linux")]
fn runs(pid: u32, start: Option<u64>, name: &str) -> Result<bool, String> {
    let Some((state, comm, now_start)) = linux_stat(pid)? else { return Ok(false) };
    // A zombie has ended; only its parent has not collected it yet.
    if state == 'Z' || state == 'X' {
        return Ok(false);
    }
    Ok(match start {
        Some(start) => start == now_start,
        None => name_of(Path::new(&comm)) == name,
    })
}

#[cfg(not(target_os = "linux"))]
fn runs(pid: u32, start: Option<u64>, name: &str) -> Result<bool, String> {
    use crate::process_tree::{ProcessHost, SystemHost};
    #[cfg(windows)]
    if let Some(start) = start {
        return Ok(crate::process_tree::started_at(pid) == Some(start));
    }
    #[cfg(not(windows))]
    let _ = start;
    if !crate::process_tree::is_running(pid) {
        return Ok(false);
    }
    let rows =
        SystemHost.list().map_err(|error| format!("cannot list the running processes: {error}"))?;
    Ok(rows.iter().any(|row| row.pid == pid && name_of(Path::new(&row.name)) == name))
}

/// When the process started, where that can be read.
#[cfg(target_os = "linux")]
fn started(pid: u32) -> Option<u64> {
    linux_stat(pid).ok().flatten().map(|(_, _, start)| start)
}

#[cfg(windows)]
fn started(pid: u32) -> Option<u64> {
    crate::process_tree::started_at(pid)
}

#[cfg(not(any(target_os = "linux", windows)))]
fn started(_pid: u32) -> Option<u64> {
    None
}

/// `/proc/<pid>/stat`: its state, its name and its start (field 22, clock
/// ticks since boot). `None` when there is no such process.
#[cfg(target_os = "linux")]
fn linux_stat(pid: u32) -> Result<Option<(char, String, u64)>, String> {
    let path = format!("/proc/{pid}/stat");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        // ESRCH: it ended while being read.
        Err(error)
            if error.kind() == io::ErrorKind::NotFound
                || error.raw_os_error() == Some(libc::ESRCH) =>
        {
            return Ok(None)
        }
        Err(error) => return Err(format!("cannot read {path}: {error}")),
    };
    let unreadable = || format!("cannot read {path}: {text:?}");
    // The name is in parentheses and may hold anything, spaces and `)` too.
    let (open, close) =
        (text.find('(').ok_or_else(unreadable)?, text.rfind(')').ok_or_else(unreadable)?);
    let comm = text.get(open + 1..close).ok_or_else(unreadable)?.to_owned();
    let mut fields = text[close + 1..].split_whitespace();
    let state = fields.next().and_then(|state| state.chars().next()).ok_or_else(unreadable)?;
    // Fields 4 to 21 come between the state (3) and the start (22).
    let start = fields.nth(18).and_then(|start| start.parse().ok()).ok_or_else(unreadable)?;
    Ok(Some((state, comm, start)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    fn sleeper() -> std::process::Child {
        let mut command = if cfg!(windows) {
            let mut command = Command::new("powershell");
            command.args(["-NoProfile", "-Command", "Start-Sleep -Seconds 30"]);
            command
        } else {
            let mut command = Command::new("sleep");
            command.arg("30");
            command
        };
        command.stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap()
    }

    fn program(child: &std::process::Child) -> &'static Path {
        let _ = child;
        Path::new(if cfg!(windows) { "powershell.exe" } else { "sleep" })
    }

    #[test]
    fn a_running_process_stays_and_an_ended_one_goes() {
        let dir = tempfile::tempdir().unwrap();
        let record = RunningRecord::new(dir.path().join("running"));
        assert_eq!(record.still_running(), Ok(Vec::new()));

        let mut living = sleeper();
        let entry = record.add(living.id(), program(&living)).unwrap();
        let running = record.still_running().unwrap();
        assert_eq!(running.iter().map(|git| git.pid).collect::<Vec<_>>(), [living.id()]);
        assert!(entry.exists());

        living.kill().unwrap();
        living.wait().unwrap();
        assert_eq!(record.still_running(), Ok(Vec::new()));
        assert!(!entry.exists(), "the ended process's entry is removed");
    }

    /// A process id that now belongs to another program: not the entered
    /// git, so it is not waited for.
    #[test]
    fn a_reused_process_id_is_not_the_entered_git() {
        let dir = tempfile::tempdir().unwrap();
        let record = RunningRecord::new(dir.path());
        let mut other = sleeper();
        // Another start time, and another name where no start can be read.
        fs::File::create(dir.path().join(format!("{}_1_git", other.id()))).unwrap();

        assert_eq!(record.still_running(), Ok(Vec::new()));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        other.kill().unwrap();
        other.wait().unwrap();
    }

    #[test]
    fn an_unreadable_entry_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        fs::File::create(dir.path().join("not an entry")).unwrap();
        let record = RunningRecord::new(dir.path());
        let error = record.still_running().unwrap_err();
        assert!(error.contains("cannot read the entry not an entry"), "{error}");
        assert!(dir.path().join("not an entry").exists());
    }

    #[test]
    fn entries_parse() {
        assert_eq!(parse_entry("12_345_git"), Some((12, Some(345), "git".into())));
        assert_eq!(parse_entry("12__git"), Some((12, None, "git".into())));
        for bad in ["", "12", "12_", "12__", "x_1_git", "0_1_git", "12_x_git"] {
            assert_eq!(parse_entry(bad), None, "{bad}");
        }
        assert_eq!(name_of(Path::new("C:/Program Files/Git/cmd/git.exe")), "git");
        assert_eq!(name_of(Path::new("/usr/bin/git")), "git");
    }
}
