//! Decision tests for the SSH and Dev Tunnel connector cores. End-to-end
//! parity with the TypeScript they replaced is the virtual-clock trace golden
//! in packages/coc/test/fixtures/remote-connectors/, replayed through the Node
//! shells by packages/coc/test/server/remote-connectors-golden.test.ts.

use coc_native_core::remote_connectors::devtunnel::{DevTunnelConnectorCore, DevTunnelFailure};
use coc_native_core::remote_connectors::health::HealthWait;
use coc_native_core::remote_connectors::ssh::{
    SshConnectorCore, SshConnectorCoreOptions, SshServerRef,
};
use coc_native_core::remote_connectors::ConnectorEffect;

fn server() -> SshServerRef {
    SshServerRef { id: "srv".into(), host: "box".into(), local_port: 4000.0 }
}

fn kinds(effects: &[ConnectorEffect]) -> Vec<&str> {
    effects.iter().map(|e| e.kind.as_str()).collect()
}

#[test]
fn ssh_backoff_doubles_with_jitter_and_caps() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions {
        initial_reconnect_backoff_ms: Some(1_000.0),
        max_reconnect_backoff_ms: Some(5_000.0),
        reconnect_jitter_ratio: Some(0.5),
    });
    let step = core.connect(server(), false, 0.0).unwrap();
    let mut delays = Vec::new();
    let mut logs = Vec::new();
    for (i, random) in [0.5, 0.0, 0.999, 0.5, 0.5].into_iter().enumerate() {
        core.begin_attempt("srv", i > 0, 0.0);
        let failed = core.attempt_failed("srv", step.generation, "down".into(), false, 0.0);
        assert!(failed.current);
        assert_eq!(kinds(&failed.effects).last(), Some(&"retry"));
        let effects = core.schedule_retry("srv", random, 0.0);
        delays.push(effects[0].delay_ms.unwrap());
        logs.push(effects[1].message.clone().unwrap());
        let token = effects[0].token.unwrap();
        assert!(core.retry_due("srv", token, step.generation, false));
    }
    // base 1000, 2000, 4000, 5000 (cap), 5000; spread 1 ± 0.5 * (2r - 1)
    assert_eq!(delays, vec![1_000.0, 1_000.0, 5_000.0, 5_000.0, 5_000.0]);
    assert_eq!(logs[0], "SSH tunnel to srv (box) failed: down; next retry in 1s");
    assert_eq!(logs[1], "SSH reconnect attempt 2 for srv (box) failed: down; next retry in 1s");
    assert_eq!(
        logs[2],
        "SSH tunnel to srv (box) is unreachable after 3 attempts: down; next retry in 5s. Retries back off up to 5s; press Reconnect to retry now."
    );
    // No retry requested: nothing to schedule.
    assert!(core.schedule_retry("srv", 0.5, 0.0).is_empty());
}

#[test]
fn ssh_verified_forward_polls_health_but_a_dead_child_returns_to_ssh_backoff() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions::default());
    let step = core.connect(server(), false, 0.0).unwrap();
    let child = core.begin_attempt("srv", false, 0.0).child.unwrap();
    for now in [100.0, 5_200.0, 10_300.0] {
        let failed = core.forward_unhealthy("srv", step.generation, "CoC is down".into(), now);
        assert_eq!(kinds(&failed.effects), vec!["retry"]);
        let effects = core.schedule_retry("srv", 0.99, now);
        assert_eq!(effects[0].delay_ms, Some(5_000.0));
        assert!(core.retry_due("srv", effects[0].token.unwrap(), step.generation, false));
        assert!(core.begin_attempt("srv", true, now + 5_000.0).child.is_none());
    }
    let effects = core.child_exit("srv", child, Some(255.0), None, 15_400.0);
    assert_eq!(kinds(&effects), vec!["abort"]);
    core.attempt_failed("srv", step.generation, "SSH is down".into(), false, 15_400.0);
    let scheduled = core.schedule_retry("srv", 0.5, 15_400.0);
    assert_eq!(scheduled[0].delay_ms, Some(2_000.0));
    assert!(core.retry_due("srv", scheduled[0].token.unwrap(), step.generation, false));
    assert!(core.begin_attempt("srv", true, 17_400.0).child.is_some());
    core.attempt_failed("srv", step.generation, "SSH is down".into(), false, 17_500.0);
    assert_eq!(core.schedule_retry("srv", 0.5, 17_500.0)[0].delay_ms, Some(4_000.0));
}

#[test]
fn ssh_child_exit_replaces_pending_health_timer_with_first_ssh_retry() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions::default());
    let step = core.connect(server(), false, 0.0).unwrap();
    let child = core.begin_attempt("srv", false, 0.0).child.unwrap();
    core.forward_unhealthy("srv", step.generation, "CoC is down".into(), 100.0);
    let health_timer = core.schedule_retry("srv", 0.5, 100.0)[0].token.unwrap();
    let effects = core.child_exit("srv", child, Some(255.0), None, 200.0);
    assert_eq!(kinds(&effects), vec!["clearTimer", "retry"]);
    assert_eq!(effects[0].token, Some(health_timer));
    let retry = core.schedule_retry("srv", 0.5, 200.0);
    assert_eq!(retry[0].delay_ms, Some(2_000.0));
    assert_eq!(core.state("srv").unwrap().next_retry_at, Some(2_200.0));
    assert!(core.retry_due("srv", retry[0].token.unwrap(), step.generation, false));
    assert!(core.begin_attempt("srv", true, 2_200.0).child.is_some());
}

#[test]
fn ssh_quiet_background_attempts_keep_the_failed_status() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions::default());
    let step = core.connect(server(), false, 0.0).unwrap();
    for _ in 0..3 {
        core.begin_attempt("srv", true, 0.0);
        core.attempt_failed("srv", step.generation, "down".into(), false, 1.0);
        core.schedule_retry("srv", 0.5, 1.0);
    }
    core.begin_attempt("srv", true, 50.0);
    let state = core.state("srv").unwrap();
    assert_eq!(state.status, "failed");
    assert_eq!(state.last_error.as_deref(), Some("down"));
    assert_eq!(state.next_retry_at, None);
    let ok = core.attempt_succeeded("srv", step.generation, 60.0);
    assert_eq!(kinds(&ok.effects), vec!["clearTimer", "log"]);
    assert_eq!(
        ok.effects[1].message.as_deref(),
        Some("SSH tunnel to srv (box) is back online after 3 failed attempts")
    );
    assert_eq!(ok.state.unwrap().status, "online");
}

#[test]
fn ssh_child_failures_and_generation_guards() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions::default());
    let step = core.connect(server(), false, 0.0).unwrap();
    let attempt = core.begin_attempt("srv", false, 0.0);
    let child = attempt.child.unwrap();
    let effects =
        core.child_error("srv", child, "spawn ssh ENOENT".into(), Some("ENOENT".into()), 1.0);
    assert_eq!(effects[0].kind, "abort");
    assert_eq!(effects[0].message.as_deref(), Some("ssh binary not found on PATH"));
    assert_eq!(effects[0].permanent, Some(true));
    // A second event from the same child is ignored.
    assert!(core.child_exit("srv", child, Some(1.0), None, 2.0).is_empty());
    let failed = core.attempt_failed(
        "srv",
        step.generation,
        "ssh binary not found on PATH".into(),
        true,
        3.0,
    );
    assert_eq!(kinds(&failed.effects), vec!["log"]);
    // Disconnect bumps the generation: late results are not current.
    let out = core.disconnect("srv", 4.0);
    assert_eq!(out.state.unwrap().status, "idle");
    assert!(!core.attempt_succeeded("srv", step.generation, 5.0).current);
    assert!(core.disconnect("missing", 5.0).state.unwrap().host.is_empty());
}

#[test]
fn ssh_stderr_tail_keeps_the_last_4096_units() {
    let mut core = SshConnectorCore::new(SshConnectorCoreOptions::default());
    core.connect(server(), false, 0.0).unwrap();
    core.begin_attempt("srv", false, 0.0);
    // Online tunnel drops: no attempt to abort, so the failure is recorded.
    core.attempt_succeeded("srv", 0, 1.0);
    let child = 1;
    core.child_stderr(
        "srv",
        child,
        &format!("Host key verification failed.\n{}", "x".repeat(5_000)),
    );
    let effects = core.child_exit("srv", child, None, Some("SIGKILL".into()), 2.0);
    assert_eq!(kinds(&effects), vec!["retry"]);
    let state = core.state("srv").unwrap();
    assert!(state
        .last_error
        .unwrap()
        .starts_with("ssh process exited unexpectedly signal SIGKILL: xxx"));
}

#[test]
fn devtunnel_port_list_spawn_and_failures() {
    let mut core = DevTunnelConnectorCore::new();
    let step = core.connect("t1", false).unwrap();
    assert_eq!(step.action, "start");
    core.begin_attempt("t1", 0.0);
    let list = core.port_list("t1", step.generation, "22 tcp ssh", "");
    assert_eq!(list.error.as_deref(), Some("No HTTP ports are configured for this DevTunnel"));
    let failed = core.attempt_failed(
        "t1",
        step.generation,
        DevTunnelFailure { port_list_error: list.error, ..Default::default() },
        1.0,
    );
    assert_eq!(
        failed.state.unwrap().last_error.as_deref(),
        Some("No HTTP ports are configured for this DevTunnel")
    );

    let list = core.port_list("t1", step.generation, "4000 http coc", "");
    let child = list.child.unwrap();
    core.child_output("t1", child, "Forwarding from 127.0.0.1:5", 4000.0);
    assert!(core.forward("t1", Some(child)).waiting);
    core.child_output("t1", child, "1234 to host port 4000\n", 4000.0);
    assert_eq!(core.forward("t1", Some(child)).port, Some(51234.0));
    let ok = core.attempt_succeeded("t1", step.generation, 51234.0, None, 2.0);
    assert_eq!(ok.state.unwrap().effective_url.as_deref(), Some("http://127.0.0.1:51234"));
    assert_eq!(core.connect("t1", false).unwrap().action, "ready");

    let out = core.disconnect("t1", 3.0).unwrap();
    assert_eq!(kinds(&out.effects), vec!["clearTimer", "kill"]);
    assert!(core.child_exit("t1", child, Some(0.0), None, 4.0).is_empty());
    core.dispose(5.0);
    assert_eq!(core.state("t1").unwrap_err(), "DevTunnel connector is disposed");
}

/// Connects `t1` and brings it online; answers its child.
fn online(core: &mut DevTunnelConnectorCore, now: f64) -> u32 {
    let step = core.connect("t1", false).unwrap();
    assert_eq!(step.action, "start");
    core.begin_attempt("t1", now);
    let child = core.port_list("t1", step.generation, "4000 http coc", "").child.unwrap();
    let ok = core.attempt_succeeded("t1", step.generation, 4000.0, None, now);
    assert_eq!(ok.state.unwrap().status, "online");
    child
}

/// The delay of the timer an effect list arms, with its token and generation.
fn timer(effects: &[ConnectorEffect]) -> Option<(f64, u32, u32)> {
    effects
        .iter()
        .find(|e| e.kind == "setTimer")
        .map(|e| (e.delay_ms.unwrap(), e.token.unwrap(), e.generation.unwrap()))
}

#[test]
fn devtunnel_retries_a_remote_that_went_away_until_it_answers_again() {
    let mut core = DevTunnelConnectorCore::new();
    let child = online(&mut core, 0.0);
    // The remote restarted: `devtunnel connect` exits.
    let exit = core.child_exit("t1", child, Some(1.0), None, 10.0);
    let (delay, token, generation) = timer(&exit).expect("a retry");
    assert_eq!(delay, 2_000.0);
    assert!(exit.iter().any(|e| e.kind == "log"
        && e.message.as_deref()
            == Some("Dev Tunnel t1 failed: devtunnel connect exited unexpectedly with code 1; next retry in 2s")));

    // Retries back off while the remote is still down, up to five minutes.
    let mut delays = vec![delay];
    let (mut token, mut generation) = (token, generation);
    for n in 0..9 {
        assert_eq!(core.timer_due("t1", token, generation, false), "retry", "retry {n}");
        let step = core.connect("t1", false).unwrap();
        assert_eq!(step.action, "start");
        core.begin_attempt("t1", 20.0);
        let failure = DevTunnelFailure { message: "fetch failed".into(), ..Default::default() };
        let failed = core.attempt_failed("t1", step.generation, failure, 21.0);
        assert_eq!(failed.state.unwrap().status, "failed");
        let next = timer(&failed.effects).expect("another retry");
        delays.push(next.0);
        (token, generation) = (next.1, next.2);
    }
    assert_eq!(delays, [2e3, 4e3, 8e3, 16e3, 32e3, 64e3, 128e3, 256e3, 300e3, 300e3]);

    // It is back: the next retry succeeds and the backoff starts over.
    assert_eq!(core.timer_due("t1", token, generation, false), "retry");
    let child = online(&mut core, 30.0);
    let exit = core.child_exit("t1", child, None, Some("SIGTERM".into()), 40.0);
    assert_eq!(timer(&exit).unwrap().0, 2_000.0);
}

#[test]
fn devtunnel_waits_for_the_user_when_no_retry_can_help() {
    for (failure, why) in [
        (
            DevTunnelFailure {
                code: Some("ENOENT".into()),
                message: "spawn devtunnel ENOENT".into(),
                ..Default::default()
            },
            "devtunnel CLI is not installed or not on PATH",
        ),
        (
            DevTunnelFailure {
                stderr: "Login required. Run devtunnel user login".into(),
                ..Default::default()
            },
            "devtunnel CLI is not authenticated",
        ),
        (
            DevTunnelFailure { stderr: "Tunnel not found: t1".into(), ..Default::default() },
            "Tunnel not found: t1",
        ),
        (
            DevTunnelFailure {
                port_list_error: Some("No HTTP ports are configured for this DevTunnel".into()),
                ..Default::default()
            },
            "No HTTP ports are configured for this DevTunnel",
        ),
    ] {
        let mut core = DevTunnelConnectorCore::new();
        let step = core.connect("t1", false).unwrap();
        core.begin_attempt("t1", 0.0);
        let failed = core.attempt_failed("t1", step.generation, failure, 1.0);
        assert_eq!(failed.state.unwrap().last_error.as_deref(), Some(why));
        assert_eq!(timer(&failed.effects), None, "{why}");
        assert_eq!(kinds(&failed.effects), vec!["log"]);
    }
}

#[test]
fn devtunnel_disconnect_and_renewal_end_a_pending_retry() {
    let mut core = DevTunnelConnectorCore::new();
    let child = online(&mut core, 0.0);
    let (_, token, generation) =
        timer(&core.child_exit("t1", child, Some(1.0), None, 1.0)).unwrap();
    let out = core.disconnect("t1", 2.0).unwrap();
    assert_eq!(kinds(&out.effects), vec!["clearTimer"]);
    assert_eq!(core.timer_due("t1", token, generation, false), "none");

    // A renewal fires only for an online tunnel.
    let child = online(&mut core, 3.0);
    let renewal = core.child_exit("t1", child, Some(1.0), None, 4.0);
    assert_eq!(timer(&renewal).unwrap().0, 2_000.0, "a fresh backoff after the disconnect");
    let mut core = DevTunnelConnectorCore::new();
    let step = core.connect("t1", false).unwrap();
    core.begin_attempt("t1", 0.0);
    core.port_list("t1", step.generation, "4000 http coc", "");
    let ok = core.attempt_succeeded("t1", step.generation, 4000.0, None, 0.0);
    let (delay, token, generation) = timer(&ok.effects).unwrap();
    assert_eq!(delay, 6.0 * 60.0 * 60.0 * 1000.0);
    assert_eq!(core.timer_due("t1", token, generation, false), "renew");
}

#[test]
fn health_wait_budget_and_messages() {
    let mut wait = HealthWait::new("DevTunnel", 20_000.0, 5_000.0, 100.0);
    assert_eq!(wait.next_attempt(100.0), Some(5_000.0));
    assert_eq!(wait.next_attempt(18_100.0), Some(2_000.0));
    assert_eq!(wait.next_attempt(20_100.0), Some(1.0));
    assert_eq!(wait.next_attempt(20_100.5), None);
    assert!(wait.should_poll_again(20_099.0));
    wait.record_error("fetch failed");
    assert_eq!(
        wait.timeout_message(),
        "DevTunnel did not become healthy within 20000ms: fetch failed"
    );
    assert_eq!(wait.cancelled_message(), "DevTunnel health wait cancelled");
}
