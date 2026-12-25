//! The watcher that ends the agents of a server that was killed
//! (`coc-server agent-watch`, core's `agent_work`).

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use coc_native_core::child_process;
use coc_native_core::process_tree::{capture, is_running, SystemHost};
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
    while agents[0].try_wait().unwrap().is_none() || pids[0].iter().any(|pid| is_running(*pid)) {
        assert!(Instant::now() < deadline, "the agent or its command still runs");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(pids[1].iter().all(|pid| is_running(*pid)));
    child_process::kill_tree(&mut agents[1], child_process::SIGKILL);
    agents[1].wait().unwrap();
}
