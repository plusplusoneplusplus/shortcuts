use coc_native_core::devtunnel::manager::{
    DevTunnelHostError, DevTunnelHostInput, DevTunnelHostManagerOptions, DevTunnelHostTransition,
    HostManager,
};

fn manager() -> HostManager {
    HostManager::new(DevTunnelHostManagerOptions {
        url_timeout_ms: 5000.0,
        restart_interval_ms: 60000.0,
        liveness_interval_ms: 1000.0,
        probe_timeout_ms: 500.0,
        binding_timeout_ms: 10000.0,
        probe_enabled: true,
    })
}

fn input(kind: &str, generation: u32) -> DevTunnelHostInput {
    DevTunnelHostInput { kind: kind.into(), generation: Some(generation), ..Default::default() }
}

fn start(manager: &mut HostManager) -> DevTunnelHostTransition {
    manager
        .dispatch(DevTunnelHostInput {
            kind: "start".into(),
            tunnel_id: Some("box-coc".into()),
            port: Some(4000.0),
            ..Default::default()
        })
        .unwrap()
}

fn online(manager: &mut HostManager) -> u32 {
    let generation = start(manager).generation;
    let binding = manager
        .dispatch(DevTunnelHostInput { port: Some(4000.0), ..input("binding", generation) })
        .unwrap();
    assert!(binding.effects.iter().any(|effect| effect.kind == "spawn"));
    manager.dispatch(input("spawned", generation)).unwrap();
    let ready = manager
        .dispatch(DevTunnelHostInput {
            text: Some("https://abc-4000.usw2.devtunnels.ms".into()),
            ..input("output", generation)
        })
        .unwrap();
    assert_eq!(ready.state.status, "online");
    assert_eq!(ready.state.public_url.as_deref(), Some("https://abc-4000.usw2.devtunnels.ms"));
    generation
}

#[test]
fn duplicate_start_preserves_one_host_and_restart_clock() {
    let mut manager = manager();
    let first = start(&mut manager);
    let duplicate = start(&mut manager);
    assert_eq!(first.generation, duplicate.generation);
    assert!(!duplicate.effects.iter().any(|effect| effect.kind == "binding"));
    let generation = online(&mut manager);
    let duplicate = start(&mut manager);
    assert_eq!(generation, duplicate.generation);
    assert!(!duplicate
        .effects
        .iter()
        .any(|effect| { effect.kind == "cancel" && effect.timer.as_deref() == Some("restart") }));
}

#[test]
fn stop_and_reconfigure_revoke_pending_results() {
    let mut manager = manager();
    let old = start(&mut manager).generation;
    let stopped = manager.dispatch(input("stop", old)).unwrap();
    assert_eq!(stopped.state.status, "off");
    assert!(stopped
        .effects
        .iter()
        .any(|effect| { effect.kind == "settle" && effect.generation == old }));
    let fresh = start(&mut manager).generation;
    let stale = manager
        .dispatch(DevTunnelHostInput { port: Some(4000.0), ..input("binding", old) })
        .unwrap();
    assert!(stale.effects.is_empty());
    let replaced = manager
        .dispatch(DevTunnelHostInput {
            tunnel_id: Some("other".into()),
            port: Some(5000.0),
            ..input("reconfigure", fresh)
        })
        .unwrap();
    assert!(replaced.generation > fresh);
    assert!(replaced.effects.iter().any(|effect| {
        effect.kind == "binding"
            && effect.tunnel_id.as_deref() == Some("other")
            && effect.port == Some(5000.0)
    }));
    assert!(manager.dispatch(input("exit", fresh)).unwrap().effects.is_empty());
}

#[test]
fn binding_timeout_settles_then_ignores_late_success() {
    let mut manager = manager();
    let generation = start(&mut manager).generation;
    let failed = manager.dispatch(input("binding-timeout", generation)).unwrap();
    assert_eq!(failed.state.status, "failed");
    assert_eq!(failed.state.error.unwrap().category, "reconcile-failed");
    assert!(failed.effects.iter().any(|effect| {
        effect.kind == "arm"
            && effect.timer.as_deref() == Some("backoff")
            && effect.delay_ms == Some(2000.0)
    }));
    let late = manager
        .dispatch(DevTunnelHostInput { port: Some(4000.0), ..input("binding", generation) })
        .unwrap();
    assert!(late.effects.is_empty());
    let retry = manager.dispatch(input("backoff", generation)).unwrap();
    assert!(retry.generation > generation);
    assert_eq!(retry.state.status, "starting");
}

#[test]
fn reconnect_episode_notifies_once_and_backoff_escalates() {
    let mut manager = manager();
    let generation = online(&mut manager);
    let failed = manager.dispatch(input("exit", generation)).unwrap();
    assert_eq!(failed.state.status, "failed");
    assert_eq!(failed.effects.iter().filter(|effect| effect.kind == "notify").count(), 1);
    let retry = manager.dispatch(input("backoff", generation)).unwrap();
    let failed = manager
        .dispatch(DevTunnelHostInput {
            error: Some(DevTunnelHostError {
                category: "reconcile-failed".into(),
                message: "failed".into(),
                detail: None,
            }),
            ..input("failed", retry.generation)
        })
        .unwrap();
    assert!(!failed.effects.iter().any(|effect| effect.kind == "notify"));
    assert!(failed.effects.iter().any(|effect| {
        effect.kind == "arm"
            && effect.timer.as_deref() == Some("backoff")
            && effect.delay_ms == Some(4000.0)
    }));
}

#[test]
fn liveness_deadline_revokes_old_probe_without_tearing_down_healthy_host() {
    let mut manager = manager();
    let generation = online(&mut manager);
    let first = manager.dispatch(input("liveness", generation)).unwrap();
    let operation = first.effects.iter().find(|effect| effect.kind == "probe").unwrap().operation;
    manager
        .dispatch(DevTunnelHostInput { operation, ..input("probe-timeout", generation) })
        .unwrap();
    let second = manager.dispatch(input("liveness", generation)).unwrap();
    let fresh = second.effects.iter().find(|effect| effect.kind == "probe").unwrap().operation;
    assert_ne!(operation, fresh);
    let late = manager
        .dispatch(DevTunnelHostInput { operation, hosts: Some(0.0), ..input("probe", generation) })
        .unwrap();
    assert!(late.effects.is_empty());
    let healthy = manager
        .dispatch(DevTunnelHostInput {
            operation: fresh,
            hosts: Some(1.0),
            ..input("probe", generation)
        })
        .unwrap();
    assert_eq!(healthy.state.status, "online");
    assert!(!healthy.effects.iter().any(|effect| effect.kind == "kill"));
}

#[test]
fn two_misses_with_unknown_between_disconnect_and_restart_is_silent() {
    let mut manager = manager();
    let generation = online(&mut manager);
    for (hosts, status) in [(Some(0.0), "online"), (None, "online"), (Some(0.0), "failed")] {
        let probe = manager.dispatch(input("liveness", generation)).unwrap();
        let operation =
            probe.effects.iter().find(|effect| effect.kind == "probe").unwrap().operation;
        let result = manager
            .dispatch(DevTunnelHostInput { operation, hosts, ..input("probe", generation) })
            .unwrap();
        assert_eq!(result.state.status, status);
        if status == "failed" {
            assert!(result.effects.iter().any(|effect| effect.kind == "kill"));
            assert_eq!(result.state.error.unwrap().category, "host-disconnected");
        }
    }
    manager.dispatch(input("stop", generation)).unwrap();
    let generation = online(&mut manager);
    let restart = manager.dispatch(input("restart", generation)).unwrap();
    assert_eq!(restart.state.status, "starting");
    assert!(restart.generation > generation);
    assert!(restart.effects.iter().any(|effect| effect.kind == "kill"));
    assert!(!restart.effects.iter().any(|effect| effect.kind == "notify"));
}
