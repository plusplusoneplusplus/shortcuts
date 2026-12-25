//! The watcher that ends the agents of a server that was killed
//! (`coc-server agent-watch`, core's `agent_work`).

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use coc_native_core::child_process;
use coc_native_core::process_tree::{capture, ProcessHost, SystemHost};
use coc_native_core::processes::background_commands::begin;
use serde_json::json;

/// A stand-in agent: starts a command once it is told to, and says so.
fn agent() -> Child {
    let (program, args) = if cfg!(windows) {
        ("cmd", ["/v:on", "/c", "set /p x= & ping -n 300 127.0.0.1"])
    } else {
        ("sh", ["-c", "read x; sleep 300 & echo up; wait", "agent"])
    };
    child_process::command(program, &args.map(str::to_owned), Stdio::piped()).spawn().unwrap()
}

/// An agent and its launcher exit as soon as their server is gone, before
/// anybody looked at what it just started.
#[cfg(windows)]
#[test]
fn the_command_of_an_agent_that_ended_first_ends_too() {
    let mut watcher = Command::new(env!("CARGO_BIN_EXE_coc-server"))
        .arg("agent-watch")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let mut told = watcher.stdin.take().unwrap();
    let args = ["/c", "cmd", "/v:on", "/c", "set /p x= & ping -n 300 127.0.0.1"];
    let mut launcher =
        child_process::command("cmd", &args.map(str::to_owned), Stdio::piped()).spawn().unwrap();
    let pid = launcher.id();
    let named = |name: &str| -> Vec<u32> {
        let members = capture(pid, &SystemHost).members;
        members
            .iter()
            .filter(|row| row.name.eq_ignore_ascii_case(name))
            .map(|row| row.pid)
            .collect()
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while named("cmd.exe").len() < 2 {
        assert!(Instant::now() < deadline, "the launcher started no agent");
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut began = begin(pid, true, &SystemHost);
    began.without_parts(&began.clone());
    writeln!(told, "{}", json!({ "id": 0, "began": began })).unwrap();
    // The watcher holds them from the first line on.
    std::thread::sleep(Duration::from_millis(500));
    let mut stdin = launcher.stdin.take().unwrap();
    stdin.write_all(b"go\r\n").unwrap();
    let mut stdout = BufReader::new(launcher.stdout.take().unwrap());
    stdout.read_line(&mut String::new()).unwrap();
    let (agents, commands) = (named("cmd.exe"), named("ping.exe"));
    assert_eq!((agents.len(), commands.len()), (2, 1));
    for row in SystemHost.list().unwrap().iter().filter(|row| agents.contains(&row.pid)) {
        SystemHost.end(row, false);
    }
    launcher.wait().unwrap();
    assert_eq!((running(&agents), running(&commands)), (0, 1));

    drop(told);
    assert!(watcher.wait().unwrap().success());
    assert_eq!(running(&commands), 0);
}

/// How many of these run. The list leaves out those that ended with nobody to
/// wait for them, as in a container whose first process never does.
fn running(pids: &[u32]) -> usize {
    SystemHost.list().unwrap().iter().filter(|row| pids.contains(&row.pid)).count()
}

#[test]
fn a_killed_servers_agents_end_and_those_whose_reply_was_over_go_on() {
    let mut watcher = Command::new(env!("CARGO_BIN_EXE_coc-server"))
        .arg("agent-watch")
        .stdin(Stdio::piped())
        // It says that the agent still runs, which this process has yet to wait for.
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut told = watcher.stdin.take().unwrap();
    let mut agents = [agent(), agent()];
    let mut pids = Vec::new();
    for (id, agent) in agents.iter_mut().enumerate() {
        let began = begin(agent.id(), true, &SystemHost);
        writeln!(told, "{}", json!({ "id": id, "began": began })).unwrap();
        agent.stdin.as_mut().unwrap().write_all(b"go\r\n").unwrap();
        let mut said = String::new();
        BufReader::new(agent.stdout.as_mut().unwrap()).read_line(&mut said).unwrap();
        let members = capture(agent.id(), &SystemHost).members;
        assert!(members.len() > 1, "{members:?}");
        pids.push(members.iter().map(|row| row.pid).collect::<Vec<_>>());
    }
    writeln!(told, "{}", json!({ "id": 1 })).unwrap();

    drop(told);
    assert!(watcher.wait().unwrap().success());
    let deadline = Instant::now() + Duration::from_secs(20);
    // The agent is this process's child: gone once waited for.
    while agents[0].try_wait().unwrap().is_none() || running(&pids[0]) > 0 {
        assert!(Instant::now() < deadline, "the agent or its command still runs");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(running(&pids[1]), pids[1].len());
    child_process::kill_tree(&mut agents[1], child_process::SIGKILL);
    agents[1].wait().unwrap();
}
