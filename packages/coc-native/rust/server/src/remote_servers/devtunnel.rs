//! `devtunnel connect <id>` children for the Dev Tunnel servers.
//! `remote_connectors::devtunnel` owns the states, the parsing and the texts;
//! this runs what it asks for, the retries after a failure too.

use std::io::Read;
use std::process::Stdio;
use std::sync::{mpsc, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_native_core::child_process::{
    command, exit_code_and_signal, spawn_error_code, spawn_error_message, Supervised,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_connectors::devtunnel::{
    DevTunnelConnectorCore, DevTunnelFailure, DevTunnelPortList, CANCELLED_ERROR,
};
use coc_native_core::remote_connectors::ConnectorEffect;

use super::{ended, now, RemoteServers, Shell};

const DRAIN: Duration = Duration::from_millis(500);

#[derive(Default)]
pub(super) struct State {
    core: DevTunnelConnectorCore,
    shell: Shell,
}

fn failure(message: impl Into<String>) -> DevTunnelFailure {
    DevTunnelFailure { message: message.into(), ..Default::default() }
}

impl RemoteServers {
    fn tunnels(&self) -> MutexGuard<'_, State> {
        self.inner.tunnels.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn tunnel_state(&self, tunnel: &str) -> Js {
        let Some(state) = self.tunnels().core.peek_state(tunnel) else { return Js::Undef };
        Js::obj(vec![
            ("status", Js::str(&state.status)),
            ("port", Js::opt_num(state.port)),
            ("effectiveUrl", Js::opt_str(state.effective_url.as_deref())),
            ("publicUrl", Js::opt_str(state.public_url.as_deref())),
            ("lastChecked", Js::opt_num(state.last_checked)),
            ("lastError", Js::opt_str(state.last_error.as_deref())),
        ])
    }

    /// Starts the tunnel, or joins the attempt in progress.
    pub(super) async fn connect_tunnel(&self, tunnel: &str) {
        let wait = {
            let mut tunnels = self.tunnels();
            self.connect_tunnel_now(&mut tunnels, tunnel);
            tunnels.shell.running(tunnel)
        };
        ended(wait).await;
    }

    fn connect_tunnel_now(&self, tunnels: &mut State, tunnel: &str) {
        let running = tunnels.shell.running(tunnel).is_some();
        // Refused only once this process is stopping.
        let Ok(step) = tunnels.core.connect(tunnel, running) else { return };
        if step.action != "start" {
            return;
        }
        tunnels.core.begin_attempt(tunnel, now());
        let (servers, id, generation) = (self.clone(), tunnel.to_owned(), step.generation);
        let next = tunnels.shell.last_attempt + 1;
        tunnels.shell.start(tunnel, async move {
            servers.attempt_tunnel(&id, generation).await;
            servers.tunnels().shell.ended(&id, next);
            servers.moved();
        });
        self.moved();
    }

    /// Connects again now; shares an attempt already in progress.
    pub(super) async fn reconnect_tunnel(&self, tunnel: &str) {
        let running = self.tunnels().shell.running(tunnel);
        if running.is_some() {
            return ended(running).await;
        }
        self.disconnect_tunnel(tunnel);
        self.connect_tunnel(tunnel).await;
    }

    pub(super) fn disconnect_tunnel(&self, tunnel: &str) {
        let mut tunnels = self.tunnels();
        let Ok(outcome) = tunnels.core.disconnect(tunnel, now()) else { return };
        tunnels.shell.pending.remove(tunnel);
        self.apply_tunnel(&mut tunnels, outcome.effects);
    }

    /// Ends every timer; answers the children, for `stop` to end.
    pub(super) fn stop_tunnels(&self) -> Vec<Supervised> {
        let mut tunnels = self.tunnels();
        tunnels.core.dispose(now());
        tunnels.shell.timers.drain().for_each(|(_, timer)| timer.abort());
        tunnels.shell.children.drain().map(|(_, child)| child).collect()
    }

    async fn attempt_tunnel(&self, tunnel: &str, generation: u32) {
        let reached = self.reach_tunnel(tunnel, generation).await;
        let mut tunnels = self.tunnels();
        let outcome = match reached {
            Ok((port, url)) => tunnels.core.attempt_succeeded(tunnel, generation, port, url, now()),
            Err(failure) => tunnels.core.attempt_failed(tunnel, generation, failure, now()),
        };
        // Otherwise something replaced the attempt and owns the state.
        if outcome.current {
            self.apply_tunnel(&mut tunnels, outcome.effects);
        }
    }

    /// The local port of a tunnel that answers, and its public URL.
    async fn reach_tunnel(
        &self,
        tunnel: &str,
        generation: u32,
    ) -> Result<(f64, Option<String>), DevTunnelFailure> {
        let options = &self.inner.options;
        let (stdout, stderr) = self.list_ports(tunnel).await?;
        let (port, public_url, token) = {
            let mut tunnels = self.tunnels();
            let list = tunnels.core.port_list(tunnel, generation, &stdout, &stderr);
            if !list.current {
                return Err(failure(CANCELLED_ERROR));
            }
            if let Some(error) = list.error {
                let port_list_error = Some(error.clone());
                return Err(DevTunnelFailure { port_list_error, ..failure(error) });
            }
            let port = list.port.unwrap_or_default();
            self.spawn_tunnel(&mut tunnels, tunnel, &list, port);
            (port, list.public_url, tunnels.core.child(tunnel))
        };
        // `devtunnel connect` may forward the port to another local one.
        let deadline = Instant::now() + options.forward_ready;
        let local = loop {
            let forward = self.tunnels().core.forward(tunnel, token);
            if !forward.waiting || Instant::now() >= deadline {
                break forward.port.unwrap_or(port);
            }
            tokio::time::sleep(options.poll).await;
        };
        if !self.tunnels().core.is_current(tunnel, generation) {
            return Err(failure(CANCELLED_ERROR));
        }
        let url = format!("http://127.0.0.1:{local}");
        let accept = |healthy| healthy || !self.tunnels().core.is_current(tunnel, generation);
        self.wait_healthy(&url, "DevTunnel", options.tunnel_ready, accept)
            .await
            .map_err(failure)?;
        Ok((local, public_url))
    }

    /// What `devtunnel port list` prints.
    async fn list_ports(&self, tunnel: &str) -> Result<(String, String), DevTunnelFailure> {
        let program = self.inner.options.devtunnel.clone();
        let args = ["port", "list", tunnel].map(str::to_owned).to_vec();
        let shown = format!("devtunnel {}", args.join(" "));
        let run = move || command(&program, &args, Stdio::null()).output();
        let done = tokio::task::spawn_blocking(run).await;
        let ran = done.map_err(|error| failure(error.to_string()))?;
        let ran = ran.map_err(|error| DevTunnelFailure {
            code: spawn_error_code(&error),
            ..failure(spawn_error_message("devtunnel", &error))
        })?;
        let stdout = String::from_utf8_lossy(&ran.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&ran.stderr).into_owned();
        if !ran.status.success() {
            let message = format!("Command failed: {shown}\n{stderr}");
            return Err(DevTunnelFailure { stdout, stderr, ..failure(message) });
        }
        Ok((stdout, stderr))
    }

    /// Starts `devtunnel connect` when the list asks for it.
    fn spawn_tunnel(&self, tunnels: &mut State, tunnel: &str, list: &DevTunnelPortList, port: f64) {
        let Some(token) = list.child else { return };
        let program = &self.inner.options.devtunnel;
        let mut child = match command(program, &list.args, Stdio::null()).spawn() {
            Ok(child) => child,
            Err(error) => {
                let message = spawn_error_message(&list.command, &error);
                let effects = tunnels.core.child_error(tunnel, token, message, now());
                self.apply_tunnel(tunnels, effects);
                return;
            }
        };
        let (read, reads) = mpsc::channel();
        let pipes = [
            child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
            child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>),
        ];
        for mut pipe in pipes.into_iter().flatten() {
            let (servers, tunnel, read) = (self.clone(), tunnel.to_owned(), read.clone());
            std::thread::spawn(move || {
                let mut chunk = [0; 4096];
                while let Ok(size @ 1..) = pipe.read(&mut chunk) {
                    let said = String::from_utf8_lossy(&chunk[..size]);
                    servers.tunnels().core.child_output(&tunnel, token, &said, port);
                }
                let _ = read.send(());
            });
        }
        let runtime = tokio::runtime::Handle::current();
        let (servers, tunnel) = (self.clone(), tunnel.to_owned());
        let exited = move |status| {
            let (code, signal) = exit_code_and_signal(status);
            // Timers need the runtime.
            runtime.spawn(async move {
                let mut tunnels = servers.tunnels();
                tunnels.shell.children.remove(&token);
                let code = code.map(f64::from);
                let effects = tunnels.core.child_exit(&tunnel, token, code, signal, now());
                servers.apply_tunnel(&mut tunnels, effects);
                drop(tunnels);
                servers.moved();
            });
        };
        match Supervised::watch(child, "coc-devtunnel", reads, 2, DRAIN, exited) {
            Ok(child) => {
                tunnels.shell.children.insert(token, child);
            }
            Err(error) => eprintln!("[coc-server] cannot watch devtunnel: {error}"),
        }
    }

    fn apply_tunnel(&self, tunnels: &mut State, effects: Vec<ConnectorEffect>) {
        for ConnectorEffect { kind, token, generation, delay_ms, id, message, .. } in effects {
            match kind.as_str() {
                "setTimer" => {
                    let (token, generation) = (token.unwrap_or(0), generation.unwrap_or(0));
                    let delay = Duration::from_millis(delay_ms.unwrap_or(0.0) as u64);
                    let (servers, tunnel) = (self.clone(), id.unwrap_or_default());
                    let timer = tokio::spawn(async move {
                        tokio::time::sleep(delay).await;
                        let due = {
                            let mut tunnels = servers.tunnels();
                            tunnels.shell.timers.remove(&token);
                            let running = tunnels.shell.running(&tunnel).is_some();
                            tunnels.core.timer_due(&tunnel, token, generation, running)
                        };
                        match due.as_str() {
                            "renew" => servers.reconnect_tunnel(&tunnel).await,
                            "retry" => servers.connect_tunnel(&tunnel).await,
                            _ => {}
                        }
                    });
                    tunnels.shell.timers.insert(token, timer.abort_handle());
                }
                "clearTimer" => tunnels.shell.clear_timer(token),
                "kill" => tunnels.shell.kill(token),
                "log" => eprintln!("[coc-server] {}", message.unwrap_or_default()),
                other => unreachable!("a Dev Tunnel connector effect {other}"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat_database::ChatDatabase;
    use crate::remote_servers::Options;

    /// One thread, so the check that listing starts only runs once this waits.
    #[tokio::test]
    async fn a_tunnel_lost_while_the_servers_are_listed_waits_for_its_retry() {
        let options = Options { devtunnel: "no-such-devtunnel".into(), ..Options::default() };
        let servers = RemoteServers::new(ChatDatabase::default(), options);
        let text = |key, value| (key, Js::str(value));
        let box_of = vec![text("id", "one"), text("kind", "devtunnel"), text("tunnelId", "box")];
        servers.records().push(Js::obj(box_of));
        let child = {
            let core = &mut servers.tunnels().core;
            let generation = core.connect("box", false).unwrap().generation;
            core.begin_attempt("box", now());
            let list = core.port_list("box", generation, "1 http coc", "");
            assert!(core.attempt_succeeded("box", generation, 1.0, None, now()).current);
            list.child.unwrap()
        };

        assert_eq!(servers.list()[0].prop("status"), Js::str("online"));
        servers.tunnels().core.child_exit("box", child, Some(1.0), None, now());
        while !servers.runtime().claim_listed_probe("one", now(), 0.0) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let state = servers.tunnel_state("box");
        assert_eq!(state.prop("status"), Js::str("failed"));
        let error = state.prop("lastError").js_string();
        assert!(error.starts_with("devtunnel connect exited"), "{error}");
    }
}
