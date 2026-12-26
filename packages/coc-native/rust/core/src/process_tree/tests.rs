use std::cell::RefCell;

use super::*;

fn row(pid: u32, ppid: u32, pgid: Option<u32>, name: &str) -> ProcessRow {
    ProcessRow { pid, ppid, pgid, name: name.to_owned(), started: None }
}

/// In-memory process table: signals remove rows unless a PID ignores SIGTERM.
struct Fake {
    windows: bool,
    rows: RefCell<Vec<ProcessRow>>,
    ignore_term: Vec<u32>,
    signals: RefCell<Vec<(u32, Signal)>>,
    ended: RefCell<Vec<u32>>,
    /// A row that appears when this PID is SIGKILLed: it forked just before.
    fork_on_kill: RefCell<Vec<(u32, ProcessRow)>>,
    /// What starts while the kill waits.
    start_in_sleep: RefCell<Vec<ProcessRow>>,
    /// When this PID dies, its children move to the given new parent.
    reparent_on_term: Vec<(u32, u32)>,
}

impl Fake {
    fn new(windows: bool, rows: Vec<ProcessRow>) -> Self {
        Self {
            windows,
            rows: RefCell::new(rows),
            ignore_term: Vec::new(),
            signals: RefCell::default(),
            ended: RefCell::default(),
            fork_on_kill: RefCell::default(),
            start_in_sleep: RefCell::default(),
            reparent_on_term: Vec::new(),
        }
    }

    fn set(&self, rows: Vec<ProcessRow>) {
        *self.rows.borrow_mut() = rows;
    }

    fn pids(&self) -> Vec<u32> {
        let mut pids: Vec<u32> = self.rows.borrow().iter().map(|row| row.pid).collect();
        pids.sort_unstable();
        pids
    }
}

impl ProcessHost for Fake {
    fn windows(&self) -> bool {
        self.windows
    }

    fn list(&self) -> io::Result<Vec<ProcessRow>> {
        Ok(self.rows.borrow().clone())
    }

    fn signal(&self, pid: u32, signal: Signal) -> io::Result<()> {
        let mut rows = self.rows.borrow_mut();
        if !rows.iter().any(|row| row.pid == pid) {
            return Err(io::Error::other("ESRCH"));
        }
        self.signals.borrow_mut().push((pid, signal));
        if signal == Signal::Term && self.ignore_term.contains(&pid) {
            return Ok(());
        }
        rows.retain(|row| row.pid != pid);
        if let Some(&(_, adopter)) = self.reparent_on_term.iter().find(|(dead, _)| *dead == pid) {
            for row in rows.iter_mut().filter(|row| row.ppid == pid) {
                row.ppid = adopter;
            }
        }
        if signal == Signal::Kill {
            let mut forks = self.fork_on_kill.borrow_mut();
            if let Some(at) = forks.iter().position(|(parent, _)| *parent == pid) {
                rows.push(forks.remove(at).1);
            }
        }
        Ok(())
    }

    fn end(&self, process: &ProcessRow, tree: bool) {
        let pid = process.pid;
        self.ended.borrow_mut().push(pid);
        let mut rows = self.rows.borrow_mut();
        let mut doomed: HashSet<u32> = [pid].into();
        while tree && !doomed.is_empty() {
            let before = doomed.len();
            for row in rows.iter() {
                if doomed.contains(&row.ppid) {
                    doomed.insert(row.pid);
                }
            }
            if doomed.len() == before {
                break;
            }
        }
        rows.retain(|row| !doomed.contains(&row.pid));
    }

    fn self_pid(&self) -> u32 {
        100
    }

    fn sleep(&self, _duration: Duration) {
        self.rows.borrow_mut().append(&mut self.start_in_sleep.borrow_mut());
    }
}

// 1 init; 50 the shell that started CoC (ancestor); 100 CoC (self, group 50);
// 200 the claude CLI (own group); 201 bash under it; 202 vitest under bash;
// 203 a setsid'd dev server under the CLI (own group);
// 300 another chat's claude and 301 its child (must survive).
fn table() -> Vec<ProcessRow> {
    vec![
        row(1, 0, Some(1), "init"),
        row(50, 1, Some(50), "bash"),
        row(100, 50, Some(50), "node"),
        row(200, 100, Some(200), "claude"),
        row(201, 200, Some(200), "bash"),
        row(202, 201, Some(200), "node"),
        row(203, 200, Some(203), "node"),
        row(300, 100, Some(300), "claude"),
        row(301, 300, Some(300), "node"),
    ]
}

fn windows_table() -> Vec<ProcessRow> {
    table().into_iter().map(|row| ProcessRow { pgid: None, ..row }).collect()
}

const OTHERS: [u32; 5] = [1, 50, 100, 300, 301];

#[test]
fn parses_ps_rows_with_spaces_in_the_name_and_drops_zombies() {
    let text = "  1     0     1 Ss   init\n 42    1   42 S+   Google Chrome Helper\n 43   42   42 Z+   node\nbad line\n";
    assert_eq!(
        parse_ps_output(text),
        vec![row(1, 0, Some(1), "init"), row(42, 1, Some(42), "Google Chrome Helper")]
    );
}

#[test]
fn lists_a_real_process_with_its_parent_and_name() {
    // Waits for its stdin, which stays open until `kill`.
    let program = if cfg!(windows) { "sort" } else { "cat" };
    let mut command = std::process::Command::new(program);
    command.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null());
    let mut child = command.spawn().unwrap();
    let find = |pid| SystemHost.list().unwrap().into_iter().find(|row| row.pid == pid);
    let found = find(child.id());
    child.kill().unwrap();
    child.wait().unwrap();
    let found = found.unwrap();
    assert_eq!(found.ppid, std::process::id());
    assert!(found.name.to_lowercase().contains(program), "{found:?}");
    // Windows may still list an ended process for a moment.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while find(child.id()).is_some() {
        assert!(std::time::Instant::now() < deadline, "still listed: {found:?}");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

#[test]
fn a_command_with_the_pid_of_an_ended_parent_is_told_apart_from_it() {
    let coc = std::process::id();
    let started = |pid: u32| match pid {
        // Not to be read.
        4 | 732 => None,
        // Ended, and nobody has it open.
        111 => None,
        720 => Some(90),
        740 => Some(91),
        pid if pid == coc => Some(20),
        _ => Some(10),
    };
    let mut rows = vec![
        row(4, 0, None, "System"),
        // Windows started these; 720 had ended before the command got its PID.
        row(732, 720, None, "csrss.exe"),
        row(856, 720, None, "wininit.exe"),
        row(900, 856, None, "services.exe"),
        row(coc, 900, None, "node.exe"),
        row(720, coc, None, "command.exe"),
        row(740, 720, None, "child.exe"),
        row(950, 4, None, "smss.exe"),
        row(960, 111, None, "explorer.exe"),
        // Its parent has ended too, but is held.
        row(970, 112, None, "shell.exe"),
    ];
    // As Windows lists them, the command is an ancestor of CoC and started Windows' processes.
    assert!(protected_pids(&rows, coc).contains(&720));
    assert!(descendants(&rows, [720]).contains(&856));

    forget_ended_parents(&mut rows, started);
    let parents: Vec<_> = rows.iter().map(|row| row.ppid).collect();
    assert_eq!(parents, [0, 0, 0, 856, 900, coc, 720, 4, 0, 112]);
    assert!(!protected_pids(&rows, coc).contains(&720));
    assert_eq!(descendants(&rows, [720]), HashSet::from([720, 740]));
}

#[test]
fn captures_only_the_cli_and_its_descendants() {
    let fake = Fake::new(false, table());
    let mut pids: Vec<u32> = capture(200, &fake).members.iter().map(|m| m.pid).collect();
    pids.sort_unstable();
    assert_eq!(pids, vec![200, 201, 202, 203]);
}

#[test]
fn a_missing_root_or_a_failed_listing_captures_nothing() {
    let fake = Fake::new(false, table());
    assert!(capture(999, &fake).members.is_empty());
    struct Broken;
    impl ProcessHost for Broken {
        fn windows(&self) -> bool {
            false
        }
        fn list(&self) -> io::Result<Vec<ProcessRow>> {
            Err(io::Error::other("ps failed"))
        }
        fn signal(&self, _: u32, _: Signal) -> io::Result<()> {
            panic!("must not signal")
        }
        fn end(&self, _: &ProcessRow, _: bool) {
            panic!("must not kill")
        }
        fn self_pid(&self) -> u32 {
            100
        }
        fn sleep(&self, _: Duration) {}
    }
    assert!(capture(200, &Broken).members.is_empty());
    let snapshot = capture(200, &fake);
    assert_eq!(terminate(&snapshot, DEFAULT_GRACE, &Broken), TerminateResult::default());
}

#[test]
fn ends_the_tree_and_leaves_other_chats_and_coc_alone() {
    let fake = Fake::new(false, table());
    let snapshot = capture(200, &fake);
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert!(result.survivors.is_empty());
    assert_eq!(fake.pids(), OTHERS);
    assert!(fake.signals.borrow().iter().all(|(_, signal)| *signal == Signal::Term));
}

#[test]
fn still_finds_children_reparented_to_init_after_the_cli_exited() {
    let fake = Fake::new(false, table());
    let snapshot = capture(200, &fake);
    // The CLI exits; bash and the dev server move to init, and the dev server
    // forked a worker into its group meanwhile.
    let mut next: Vec<ProcessRow> = table()
        .into_iter()
        .filter(|row| row.pid != 200)
        .map(|row| if row.ppid == 200 { ProcessRow { ppid: 1, ..row } } else { row })
        .collect();
    next.push(row(204, 1, Some(203), "node"));
    fake.set(next);
    terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert_eq!(fake.pids(), OTHERS);
}

#[test]
fn escalates_to_sigkill_for_processes_that_ignore_sigterm() {
    let mut fake = Fake::new(false, table());
    fake.ignore_term = vec![202];
    let snapshot = capture(200, &fake);
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert!(fake.signals.borrow().contains(&(202, Signal::Kill)));
    assert!(result.survivors.is_empty());
}

#[test]
fn does_not_signal_a_recycled_pid_that_now_runs_another_program() {
    let fake = Fake::new(false, table());
    let snapshot = capture(200, &fake);
    let mut next: Vec<ProcessRow> =
        table().into_iter().filter(|row| row.pid < 200 || row.pid >= 300).collect();
    next.push(row(202, 1, Some(202), "postgres"));
    fake.set(next);
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert!(result.signalled.is_empty());
    assert!(fake.pids().contains(&202));
}

#[test]
fn leaves_a_new_agent_alone_that_got_the_pid_of_an_ended_one() {
    let agent = |started| ProcessRow { started: Some(started), ..row(200, 100, None, "claude") };
    let others = || windows_table().into_iter().filter(|row| row.pid != 200);
    let fake = Fake::new(true, others().chain([agent(1)]).collect());
    let snapshot = capture(200, &fake);
    // While the kill waits for the rest of the tree to go.
    fake.start_in_sleep.replace(vec![agent(2)]);
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert_eq!((result.signalled, result.survivors), (vec![200], vec![]));
    assert_eq!(*fake.ended.borrow(), [200]);
    assert!(fake.rows.borrow().contains(&agent(2)));
    // And before it.
    assert_eq!(terminate(&snapshot, DEFAULT_GRACE, &fake), TerminateResult::default());
}

#[test]
fn still_ends_a_member_that_exec_d_and_detached_after_the_capture() {
    // Captured mid-exec: 203 was still `perl` in the CLI's group. By stop time
    // it is a setsid'd `node` that ignores SIGTERM, and it is reparented to
    // init once SIGTERM ends the CLI.
    let at_capture = table()
        .into_iter()
        .map(|r| if r.pid == 203 { row(203, 200, Some(200), "perl") } else { r })
        .collect();
    let mut fake = Fake::new(false, at_capture);
    fake.ignore_term = vec![203];
    let snapshot = capture(200, &fake);
    fake.set(table());
    fake.reparent_on_term = vec![(200, 1)];
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert!(fake.signals.borrow().contains(&(203, Signal::Kill)), "{result:?}");
    assert!(result.survivors.is_empty(), "{result:?}");
    assert_eq!(fake.pids(), OTHERS);
}

#[test]
fn never_signals_coc_its_ancestors_or_its_group() {
    // A CLI left in CoC's own group (not detached) must not take the group down.
    let rows = table()
        .into_iter()
        .map(|row| {
            if (200..300).contains(&row.pid) && row.pgid == Some(200) {
                ProcessRow { pgid: Some(50), ..row }
            } else {
                row
            }
        })
        .collect();
    let fake = Fake::new(false, rows);
    let snapshot = capture(200, &fake);
    terminate(&snapshot, DEFAULT_GRACE, &fake);
    let signalled: Vec<u32> = fake.signals.borrow().iter().map(|(pid, _)| *pid).collect();
    assert!(!signalled.contains(&100) && !signalled.contains(&50));
    for pid in OTHERS {
        assert!(fake.pids().contains(&pid), "{pid} must survive");
    }
}

#[test]
fn refuses_coc_itself_or_an_ancestor_as_the_root() {
    let fake = Fake::new(false, table());
    assert!(capture(100, &fake).members.is_empty());
    assert!(capture(50, &fake).members.is_empty());
}

#[test]
fn an_empty_snapshot_does_nothing() {
    let fake = Fake::new(false, table());
    let empty = Snapshot { root_pid: 200, members: Vec::new() };
    assert_eq!(terminate(&empty, DEFAULT_GRACE, &fake), TerminateResult::default());
    assert!(fake.signals.borrow().is_empty());
}

#[test]
fn windows_ends_once_from_the_top_of_the_remaining_tree() {
    let fake = Fake::new(true, windows_table());
    let snapshot = capture(200, &fake);
    let result = terminate(&snapshot, DEFAULT_GRACE, &fake);
    assert_eq!(*fake.ended.borrow(), vec![200]);
    assert!(fake.signals.borrow().is_empty());
    assert!(result.survivors.is_empty());
    assert_eq!(fake.pids(), OTHERS);
}

#[test]
fn what_is_kept_goes_on_with_what_it_started() {
    for (windows, mut rows) in [(false, table()), (true, windows_table())] {
        rows.push(row(204, 203, (!windows).then_some(203), "node"));
        let fake = Fake::new(windows, rows);
        let mut snapshot = capture(200, &fake);
        // As `since` in `background_commands` leaves them out.
        snapshot.members.retain(|row| row.pid < 203);
        let result = terminate_except(&snapshot, &HashSet::from([203]), DEFAULT_GRACE, &fake);
        assert!(result.survivors.is_empty());
        assert_eq!(fake.pids(), [&OTHERS[..3], &[203, 204], &OTHERS[3..]].concat());
    }
}

#[test]
fn windows_kills_each_orphaned_branch_when_the_cli_already_exited() {
    let fake = Fake::new(true, windows_table());
    let snapshot = capture(200, &fake);
    fake.set(windows_table().into_iter().filter(|row| row.pid != 200).collect());
    terminate(&snapshot, DEFAULT_GRACE, &fake);
    let mut killed = fake.ended.borrow().clone();
    killed.sort_unstable();
    assert_eq!(killed, vec![201, 203]);
    assert_eq!(fake.pids(), OTHERS);
}

#[test]
fn output_text_times_out_and_reports_failures() {
    let missing = child_process::output_text("coc-no-such-program", &[], Duration::from_secs(5));
    assert_eq!(missing.unwrap_err().kind(), io::ErrorKind::NotFound);
    #[cfg(unix)]
    {
        let sh = |script: &str| vec!["-c".to_owned(), script.to_owned()];
        assert_eq!(
            child_process::output_text("sh", &sh("echo hi"), Duration::from_secs(5)).unwrap(),
            "hi\n"
        );
        assert!(child_process::output_text("sh", &sh("exit 3"), Duration::from_secs(5)).is_err());
        let slow = child_process::output_text("sh", &sh("sleep 30"), Duration::from_millis(200));
        assert_eq!(slow.unwrap_err().kind(), io::ErrorKind::TimedOut);
    }
}

#[cfg(unix)]
mod real {
    use std::process::{Command, Stdio};

    use super::*;

    fn alive(pid: u32) -> bool {
        // A killed process nobody reaps (PID 1 in a bare container) stays a zombie: dead.
        let zombie = std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|stat| {
                stat.rsplit(')').next().is_some_and(|rest| rest.trim_start().starts_with('Z'))
            })
            .unwrap_or(false);
        // SAFETY: signal 0 only checks the process exists.
        !zombie && unsafe { libc::kill(pid as i32, 0) } == 0
    }

    #[test]
    fn ends_a_real_tree_with_a_detached_grandchild_and_keeps_a_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let pids = dir.path().join("pids");
        let ready = dir.path().join("ready");
        // root -> a shell child with a sleeper grandchild, plus a grandchild in
        // its own session that ignores SIGTERM, like a stubborn dev server (perl's
        // setsid: macOS has no setsid command). It touches `ready` once its trap
        // is set, so the capture sees it detached rather than mid-exec.
        let script = format!(
            "sh -c 'sleep 300 & wait' & a=$!; perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh -c 'trap \"\" TERM; : > \"$0\"; while :; do sleep 1; done' {} & b=$!; echo \"$a $b\" > {}; wait",
            ready.display(),
            pids.display()
        );
        let mut root =
            Command::new("sh").args(["-c", &script]).stdin(Stdio::null()).spawn().unwrap();
        let mut sibling = Command::new("sleep").arg("300").spawn().unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        while !(pids.exists() && ready.exists()) && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(50));
        }
        thread::sleep(Duration::from_millis(300));
        let text = std::fs::read_to_string(&pids).unwrap();
        let children: Vec<u32> = text.split_whitespace().map(|pid| pid.parse().unwrap()).collect();

        let snapshot = capture(root.id(), &SystemHost);
        let members: Vec<u32> = snapshot.members.iter().map(|m| m.pid).collect();
        for pid in [root.id(), children[0], children[1]] {
            assert!(members.contains(&pid), "{pid} missing from {members:?}");
        }
        assert!(members.len() >= 4, "{members:?}");
        assert!(!members.contains(&sibling.id()));
        assert!(!members.contains(&std::process::id()));

        let result = terminate(&snapshot, Duration::from_millis(500), &SystemHost);
        let _ = root.wait();
        assert!(result.survivors.is_empty(), "{result:?}");
        // SIGKILL lands asynchronously: give the kernel a moment before calling a pid alive.
        let gone_by = std::time::Instant::now() + Duration::from_secs(3);
        for pid in members {
            while alive(pid) && std::time::Instant::now() < gone_by {
                thread::sleep(Duration::from_millis(20));
            }
            assert!(!alive(pid), "{pid} still alive");
        }
        assert!(alive(sibling.id()));
        let _ = sibling.kill();
        let _ = sibling.wait();
    }
}

#[test]
fn kills_again_when_a_member_forks_just_before_its_sigkill() {
    let mut fake = Fake::new(false, table());
    fake.ignore_term = vec![203];
    // 203 (own group) forks 204 right before SIGKILL lands; 204 is orphaned to
    // init but stays in group 203.
    fake.fork_on_kill.borrow_mut().push((203, row(204, 1, Some(203), "sleep")));
    let snapshot = capture(200, &fake);
    let result = terminate(&snapshot, Duration::from_millis(10), &fake);
    assert!(result.survivors.is_empty(), "{result:?}");
    assert!(result.signalled.contains(&204));
    assert!(fake.signals.borrow().contains(&(204, Signal::Kill)));
    assert_eq!(fake.pids(), OTHERS.to_vec());
}

#[test]
fn reports_survivors_after_the_last_kill_round() {
    let mut fake = Fake::new(false, table());
    fake.ignore_term = vec![203];
    // Every kill of the newest fork forks again: past the rounds it survives.
    {
        let mut forks = fake.fork_on_kill.borrow_mut();
        forks.push((203, row(204, 1, Some(203), "sleep")));
        forks.push((204, row(205, 1, Some(203), "sleep")));
        forks.push((205, row(206, 1, Some(203), "sleep")));
        forks.push((206, row(207, 1, Some(203), "sleep")));
    }
    let snapshot = capture(200, &fake);
    let result = terminate(&snapshot, Duration::from_millis(10), &fake);
    assert_eq!(result.survivors, vec![206]);
}

/// Listings in turn (the last one stays), when each PID's process started, and
/// what [`end_tree`] ends of PID 10, which started at 100.
fn ended(listings: &[&[(u32, u32)]], started: &[(u32, u64)]) -> Vec<u32> {
    let (looks, ended) = (RefCell::new(0), RefCell::new(Vec::new()));
    let list = || {
        let look = looks.replace_with(|look| *look + 1);
        let listed = listings[look.min(listings.len() - 1)];
        let running = |pid: &u32| !ended.borrow().contains(pid);
        let listed = listed.iter().filter(|(pid, _)| running(pid));
        Ok(listed.map(|(pid, ppid)| row(*pid, *ppid, None, "agent")).collect())
    };
    let hold = |pid| Some(((), started.iter().find(|(held, _)| *held == pid)?.1));
    end_tree((10, (), 100), list, hold, |pid, ()| ended.borrow_mut().push(pid));
    let mut ended = ended.into_inner();
    ended.sort_unstable();
    ended
}

#[test]
fn ends_what_a_process_started_and_what_that_starts_meanwhile() {
    let first: &[_] = &[(1, 0), (10, 1), (20, 10), (30, 20), (40, 1)];
    let later: &[_] = &[(1, 0), (20, 10), (30, 20), (31, 30), (40, 1)];
    let started = [(20, 110), (30, 120), (31, 130)];
    assert_eq!(ended(&[first, later], &started), [10, 20, 30, 31]);
}

#[test]
fn leaves_a_process_alone_that_got_the_pid_of_one_that_ended() {
    // 20 ended by itself, and what CoC (1) starts next gets its PID.
    let before: &[_] = &[(1, 0), (10, 1), (20, 10)];
    let after: &[_] = &[(1, 0), (20, 1)];
    assert_eq!(ended(&[before, after], &[(20, 200)]), [10]);
    // 50 was started by an earlier process with the PID 10.
    assert_eq!(ended(&[&[(1, 0), (10, 1), (50, 10)]], &[(50, 90)]), [10]);
}

#[test]
fn ends_what_was_started_by_one_that_ended_meanwhile() {
    let before: &[_] = &[(1, 0), (10, 1), (20, 10), (30, 20)];
    let after: &[_] = &[(1, 0), (30, 20)];
    assert_eq!(ended(&[before, after], &[(20, 110), (30, 120)]), [10, 30]);
}
