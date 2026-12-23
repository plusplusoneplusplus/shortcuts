//! `ssh -N <host>` children for the SSH servers. `remote_connectors::ssh` owns
//! the states, the retries and the texts; this runs what it asks for.
//!
//! When the local port is taken by an SSH tunnel that already reaches the same
//! server (its identity was seen through a forward of our own), that tunnel is
//! used, and checked every few seconds for as long as it is.

use std::collections::HashMap;
use std::io::{ErrorKind, Read};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_native_core::child_process::{
    exit_code_and_signal, spawn_error_code, spawn_error_message, Supervised,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_connectors::ssh::{
    SshAttempt, SshConnectorCore, SshConnectorCoreOptions, SshServerRef,
};
use coc_native_core::remote_connectors::ssh_output::{
    coc_not_answering, is_forward_bind_error, port_conflict, SshOutput,
};
use coc_native_core::remote_connectors::ConnectorEffect;
use tokio::sync::watch;

use super::{ended, filled, now, number, text, RemoteServers, Shell};

/// How long the last output of an ended child is waited for.
const DRAIN: Duration = Duration::from_millis(500);

/// Why an attempt was stopped from outside.
#[derive(Clone)]
struct Abort {
    /// `None` when something replaced the attempt, which then owns the state.
    message: Option<String>,
    permanent: bool,
}

type Output = Arc<Mutex<SshOutput>>;

fn output(output: &Output) -> MutexGuard<'_, SshOutput> {
    output.lock().unwrap_or_else(PoisonError::into_inner)
}

fn confirmed(forward: Option<&Output>) -> bool {
    forward.is_some_and(|forward| {
        let forward = output(forward);
        forward.confirmed() && !forward.failed()
    })
}

fn failed(forward: Option<&Output>) -> bool {
    forward.is_some_and(|forward| output(forward).failed())
}

/// A tunnel that was there before, and is used.
struct Adopted {
    token: u64,
    server: Js,
    identity: String,
    generation: u32,
}

pub(super) struct State {
    core: SshConnectorCore,
    shell: Shell,
    /// The records as their connections were last asked for.
    servers: HashMap<String, Js>,
    /// What the running child of a server printed.
    forwards: HashMap<String, Output>,
    aborts: HashMap<String, (u64, watch::Sender<Option<Abort>>)>,
    adopted: HashMap<String, Adopted>,
    last_token: u64,
}

impl Default for State {
    fn default() -> Self {
        Self {
            core: SshConnectorCore::new(SshConnectorCoreOptions::default()),
            shell: Shell::default(),
            servers: HashMap::new(),
            forwards: HashMap::new(),
            aborts: HashMap::new(),
            adopted: HashMap::new(),
            last_token: 0,
        }
    }
}

impl State {
    fn token(&mut self) -> u64 {
        self.last_token += 1;
        self.last_token
    }

    fn release(&mut self, id: &str, token: u64) {
        if self.aborts.get(id).is_some_and(|(current, _)| *current == token) {
            self.aborts.remove(id);
        }
    }
}

/// One attempt to connect a server.
struct Attempt {
    id: String,
    server: Js,
    generation: u32,
    url: String,
    forward: Option<Output>,
    /// Names its entry in `aborts`.
    token: u64,
    abort: watch::Receiver<Option<Abort>>,
}

fn server_ref(server: &Js) -> SshServerRef {
    SshServerRef {
        id: text(server, "id"),
        host: text(server, "host"),
        local_port: number(server, "localPort"),
    }
}

fn local_url(server: &Js) -> String {
    format!("http://127.0.0.1:{}", number(server, "localPort"))
}

impl RemoteServers {
    fn ssh(&self) -> MutexGuard<'_, State> {
        self.inner.ssh.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(super) fn ssh_state(&self, id: &str) -> Js {
        let ssh = self.ssh();
        let Some(state) = ssh.core.state(id) else { return Js::Undef };
        let adopted = state.status == "online" && ssh.adopted.contains_key(id);
        let error = if adopted {
            Some("Using an existing SSH tunnel.")
        } else {
            state.last_error.as_deref()
        };
        Js::obj(vec![
            ("status", Js::str(&state.status)),
            ("effectiveUrl", Js::opt_str(state.effective_url.as_deref())),
            ("lastChecked", Js::opt_num(state.last_checked)),
            ("lastError", Js::opt_str(error)),
        ])
    }

    /// Starts the tunnel, or joins the attempt in progress. After a failure it
    /// keeps retrying in the background.
    pub(super) async fn connect_ssh(&self, server: &Js) {
        let id = text(server, "id");
        let wait = {
            let mut ssh = self.ssh();
            ssh.servers.insert(id.clone(), server.clone());
            if let Some(adopted) = ssh.adopted.get(&id) {
                let same = |key: &str| adopted.server.prop(key) == server.prop(key);
                if same("host") && same("localPort") {
                    return;
                }
                ssh.adopted.remove(&id);
            }
            let running = ssh.shell.running(&id);
            match ssh.core.connect(server_ref(server), running.is_some(), now()) {
                Ok(step) if step.action == "join" => running,
                Ok(step) if step.action == "start" => {
                    self.apply_ssh(&mut ssh, step.effects);
                    self.start_ssh(&mut ssh, &id, step.generation, false);
                    ssh.shell.running(&id)
                }
                _ => None,
            }
        };
        ended(wait).await;
    }

    /// Ends the tunnel or the attempt and connects again now.
    pub(super) async fn reconnect_ssh(&self, server: &Js) {
        let id = text(server, "id");
        let wait = {
            let mut ssh = self.ssh();
            self.reconnect_ssh_now(&mut ssh, &id, server);
            ssh.shell.running(&id)
        };
        ended(wait).await;
    }

    fn reconnect_ssh_now(&self, ssh: &mut State, id: &str, server: &Js) {
        ssh.adopted.remove(id);
        ssh.forwards.remove(id);
        ssh.servers.insert(id.to_owned(), server.clone());
        // Refused only once this process is stopping.
        let Ok(step) = ssh.core.reconnect(server_ref(server), now()) else { return };
        ssh.shell.pending.remove(id);
        self.apply_ssh(ssh, step.effects);
        self.start_ssh(ssh, id, step.generation, false);
    }

    pub(super) fn disconnect_ssh(&self, id: &str) {
        let mut ssh = self.ssh();
        ssh.adopted.remove(id);
        ssh.forwards.remove(id);
        ssh.servers.remove(id);
        let outcome = ssh.core.disconnect(id, now());
        ssh.shell.pending.remove(id);
        self.apply_ssh(&mut ssh, outcome.effects);
    }

    /// Ends every attempt and timer; answers the children, for `stop` to end.
    pub(super) fn stop_ssh(&self) -> Vec<Supervised> {
        let mut ssh = self.ssh();
        ssh.adopted.clear();
        ssh.core.dispose(now());
        ssh.aborts.clear();
        ssh.shell.timers.drain().for_each(|(_, timer)| timer.abort());
        ssh.shell.children.drain().map(|(_, child)| child).collect()
    }

    fn start_ssh(&self, ssh: &mut State, id: &str, generation: u32, background: bool) {
        let Some(server) = ssh.servers.get(id).cloned() else { return };
        let begun = ssh.core.begin_attempt(id, background, now());
        let token = ssh.token();
        let (stop, abort) = watch::channel(None);
        ssh.aborts.insert(id.to_owned(), (token, stop));
        if let Some(child) = begun.child {
            self.spawn_ssh(ssh, &server, child, &begun);
        }
        let attempt = Attempt {
            id: id.to_owned(),
            forward: ssh.forwards.get(id).cloned(),
            server,
            generation,
            url: begun.effective_url,
            token,
            abort,
        };
        // The task waits for this lock, so it ends after `start` named it.
        let (servers, id) = (self.clone(), id.to_owned());
        let next = ssh.shell.last_attempt + 1;
        ssh.shell.start(&id.clone(), async move {
            let changed = servers.attempt_ssh(attempt).await;
            servers.ssh().shell.ended(&id, next);
            if changed {
                servers.changed(&id, "connection").await;
            }
        });
        self.moved();
    }

    /// Whether the attempt set the connection's state, or was replaced.
    async fn attempt_ssh(&self, mut attempt: Attempt) -> bool {
        let mut stopped = attempt.abort.clone();
        let reached = tokio::select! {
            reached = self.reach_ssh(&mut attempt) => reached,
            _ = stopped.wait_for(Option::is_some) => Ok(()),
        };
        let abort = attempt.abort.borrow().clone();
        // The sender goes away without a word when this process stops.
        let replaced = abort.is_none() && attempt.abort.has_changed().is_err();
        let (error, permanent) = match (abort, reached) {
            _ if replaced => return false,
            (Some(Abort { message: None, .. }), _) => return false,
            (Some(Abort { message: Some(message), permanent }), _) => (message, permanent),
            (None, Err(message)) => (message, false),
            (None, Ok(())) => {
                let mut ssh = self.ssh();
                let outcome = ssh.core.attempt_succeeded(&attempt.id, attempt.generation, now());
                if outcome.current {
                    ssh.release(&attempt.id, attempt.token);
                    self.apply_ssh(&mut ssh, outcome.effects);
                }
                return outcome.current;
            }
        };
        self.ssh_failed(attempt, error, permanent).await
    }

    /// Waits until the remote CoC answers through the tunnel, and keeps the
    /// identity it has when the forward is certainly our own.
    async fn reach_ssh(&self, attempt: &mut Attempt) -> Result<(), String> {
        let options = &self.inner.options;
        let forward = attempt.forward.clone();
        let mut healthy_since: Option<Instant> = None;
        let accept = |healthy: bool| {
            if !healthy || failed(forward.as_ref()) {
                healthy_since = None;
                return false;
            }
            let since = *healthy_since.get_or_insert_with(Instant::now);
            confirmed(forward.as_ref()) || since.elapsed() >= options.unconfirmed
        };
        let waited = self.wait_healthy(&attempt.url, "SSH tunnel", options.ssh_ready, accept);
        if let Err(message) = waited.await {
            let label = text(&attempt.server, "label");
            let known = forward.and_then(|forward| output(&forward).timeout_message(&label));
            return Err(known.unwrap_or(message));
        }
        if !confirmed(attempt.forward.as_ref()) {
            return Ok(());
        }
        let Some(identity) = self.identity_at(&attempt.url).await else { return Ok(()) };
        if confirmed(attempt.forward.as_ref()) {
            attempt.server.set("expectedIdentity", Js::str(&identity));
            if let Some(server) = self.ssh().servers.get_mut(&attempt.id) {
                server.set("expectedIdentity", Js::str(&identity));
            }
            let server = attempt.server.clone();
            let saved =
                self.with_store(move |store| store.remember_identity(&server, &identity, now()));
            // Already logged; the tunnel itself works.
            let _ = saved.await;
        }
        Ok(())
    }

    async fn ssh_failed(&self, attempt: Attempt, mut message: String, permanent: bool) -> bool {
        let Attempt { id, server, generation, forward, token, abort, .. } = attempt;
        let expected = filled(&server, "expectedIdentity");
        if failed(forward.as_ref()) || is_forward_bind_error(&message) {
            // Something else holds the port: the same server, or a stranger.
            let found = self.identity_at(&attempt.url).await;
            if let Some(identity) = found.clone().filter(|_| found == expected) {
                let mut ssh = self.ssh();
                let outcome = ssh.core.attempt_succeeded(&id, generation, now());
                if outcome.current {
                    ssh.release(&id, token);
                    self.apply_ssh(&mut ssh, outcome.effects);
                    self.adopt_ssh(&mut ssh, server, identity, generation);
                }
                return outcome.current;
            }
            let port = number(&server, "localPort");
            message = port_conflict(port, expected.is_some(), found.is_some());
        }
        let mut ssh = self.ssh();
        let held = abort.borrow().is_none() && confirmed(ssh.forwards.get(&id));
        let outcome = if held {
            ssh.core.forward_unhealthy(&id, generation, message, now())
        } else {
            ssh.core.attempt_failed(&id, generation, message, permanent, now())
        };
        if outcome.current {
            ssh.release(&id, token);
            self.apply_ssh(&mut ssh, outcome.effects);
        }
        outcome.current
    }

    fn spawn_ssh(&self, ssh: &mut State, server: &Js, token: u32, attempt: &SshAttempt) {
        let id = text(server, "id");
        // `-v` says when the forward is up. Its output is read by `SshOutput`.
        let args: Vec<String> =
            std::iter::once("-v".into()).chain(attempt.args.iter().cloned()).collect();
        let program = &self.inner.options.ssh;
        let mut child = match ssh_command(program, &args).spawn() {
            Ok(child) => child,
            Err(error) => {
                let message = spawn_error_message(&attempt.command, &error);
                let code = spawn_error_code(&error);
                let effects = ssh.core.child_error(&id, token, message, code, now());
                self.apply_ssh(ssh, effects);
                return;
            }
        };
        let forward: Output = Arc::new(Mutex::new(SshOutput::new(number(server, "localPort"))));
        ssh.forwards.insert(id.clone(), forward.clone());
        let (read, reads) = mpsc::channel();
        if let Some(mut stderr) = child.stderr.take() {
            let (servers, id, forward) = (self.clone(), id.clone(), forward.clone());
            std::thread::spawn(move || {
                let mut chunk = [0; 4096];
                while let Ok(size @ 1..) = stderr.read(&mut chunk) {
                    let said = output(&forward).push(&String::from_utf8_lossy(&chunk[..size]));
                    if !said.is_empty() {
                        servers.ssh().core.child_stderr(&id, token, &said);
                    }
                }
                let _ = read.send(());
            });
        }
        let runtime = tokio::runtime::Handle::current();
        let servers = self.clone();
        let exited = move |status| {
            let (code, signal) = exit_code_and_signal(status);
            // Timers need the runtime.
            runtime.spawn(async move {
                let mut ssh = servers.ssh();
                let said = output(&forward).end();
                if !said.is_empty() {
                    ssh.core.child_stderr(&id, token, &said);
                }
                ssh.shell.children.remove(&token);
                if ssh.forwards.get(&id).is_some_and(|current| Arc::ptr_eq(current, &forward)) {
                    ssh.forwards.remove(&id);
                }
                let code = code.map(f64::from);
                let effects = ssh.core.child_exit(&id, token, code, signal, now());
                servers.apply_ssh(&mut ssh, effects);
                drop(ssh);
                servers.moved();
            });
        };
        match Supervised::watch(child, "coc-ssh", reads, 1, DRAIN, exited) {
            Ok(child) => {
                ssh.shell.children.insert(token, child);
            }
            Err(error) => eprintln!("[coc-server] cannot watch ssh: {error}"),
        }
    }

    /// Uses the tunnel someone else started, for as long as it reaches the
    /// same server.
    fn adopt_ssh(&self, ssh: &mut State, server: Js, identity: String, generation: u32) {
        let token = ssh.token();
        let id = text(&server, "id");
        let url = local_url(&server);
        let port = number(&server, "localPort") as u16;
        ssh.adopted.insert(id.clone(), Adopted { token, server, identity, generation });
        let servers = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(servers.inner.options.adopted_check).await;
                if servers.adopted_ssh(&id) != Some(token) {
                    return;
                }
                let seen = servers.identity_at(&url).await;
                let closed = seen.is_none() && port_closed(port).await;
                if servers.adopted_ssh(&id) != Some(token) {
                    return;
                }
                if closed {
                    let mut ssh = servers.ssh();
                    let Some(adopted) = ssh.adopted.remove(&id) else { return };
                    servers.reconnect_ssh_now(&mut ssh, &id, &adopted.server);
                    return;
                }
                if !servers.observe_adopted(&id, seen.as_deref()).await {
                    return;
                }
            }
        });
    }

    /// Names the adopted tunnel of a server, if it has one.
    pub(super) fn adopted_ssh(&self, id: &str) -> Option<u64> {
        self.ssh().adopted.get(id).map(|adopted| adopted.token)
    }

    /// Notes who answered through an adopted tunnel; false when it now reaches
    /// another server, and a tunnel of our own is started.
    pub(super) async fn observe_adopted(&self, id: &str, identity: Option<&str>) -> bool {
        let (kept, changed) = {
            let mut ssh = self.ssh();
            let Some(adopted) = ssh.adopted.get(id) else { return true };
            let healthy = identity == Some(adopted.identity.as_str());
            if healthy || identity.is_none() {
                let generation = adopted.generation;
                let error = coc_not_answering(&text(&adopted.server, "label"));
                let online = ssh.core.state(id).is_some_and(|state| state.status == "online");
                if healthy != online {
                    let outcome = if healthy {
                        ssh.core.attempt_succeeded(id, generation, now())
                    } else {
                        ssh.core.forward_unhealthy(id, generation, error, now())
                    };
                    self.apply_ssh(&mut ssh, outcome.effects);
                }
                (true, healthy != online)
            } else {
                let server = adopted.server.clone();
                self.reconnect_ssh_now(&mut ssh, id, &server);
                (false, true)
            }
        };
        if changed {
            self.changed(id, "connection").await;
        }
        kept
    }

    fn retry_ssh(&self, id: &str, token: u32, generation: u32) {
        let mut ssh = self.ssh();
        ssh.shell.timers.remove(&token);
        let running = ssh.shell.running(id).is_some();
        if ssh.core.retry_due(id, token, generation, running) {
            self.start_ssh(&mut ssh, id, generation, true);
        }
    }

    fn apply_ssh(&self, ssh: &mut State, effects: Vec<ConnectorEffect>) {
        for effect in effects {
            let ConnectorEffect {
                kind, token, generation, delay_ms, message, permanent, id, ..
            } = effect;
            let id = id.unwrap_or_default();
            match kind.as_str() {
                "setTimer" => {
                    let (token, generation) = (token.unwrap_or(0), generation.unwrap_or(0));
                    let delay = Duration::from_millis(delay_ms.unwrap_or(0.0) as u64);
                    let servers = self.clone();
                    let timer = tokio::spawn(async move {
                        tokio::time::sleep(delay).await;
                        servers.retry_ssh(&id, token, generation);
                    });
                    ssh.shell.timers.insert(token, timer.abort_handle());
                }
                "clearTimer" => ssh.shell.clear_timer(token),
                "kill" => ssh.shell.kill(token),
                "abort" => {
                    let permanent = permanent.unwrap_or(false);
                    let stop = if message.is_none() {
                        ssh.aborts.remove(&id).map(|(_, stop)| stop)
                    } else {
                        ssh.aborts.get(&id).map(|(_, stop)| stop.clone())
                    };
                    if let Some(stop) = stop {
                        // The first reason stands.
                        stop.send_if_modified(|abort| {
                            let first = abort.is_none();
                            if first {
                                *abort = Some(Abort { message, permanent });
                            }
                            first
                        });
                    }
                }
                "retry" => {
                    let mut bytes = [0; 4];
                    let _ = getrandom::getrandom(&mut bytes);
                    let random = f64::from(u32::from_le_bytes(bytes)) / 4_294_967_296.0;
                    let effects = ssh.core.schedule_retry(&id, random, now());
                    self.apply_ssh(ssh, effects);
                }
                "log" => eprintln!("[coc-server] {}", message.unwrap_or_default()),
                other => unreachable!("an SSH connector effect {other}"),
            }
        }
    }
}

/// `ssh`, in a session of its own: `kill` reaches what it started, and without
/// a terminal it says that a password is needed where it would wait for one.
fn ssh_command(program: &str, args: &[String]) -> Command {
    #[cfg(windows)]
    let mut command = coc_native_core::child_process::command(program, args, Stdio::null());
    #[cfg(unix)]
    let mut command = Command::new(program);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.args(args).stdin(Stdio::null()).stderr(Stdio::piped());
        // SAFETY: `setsid(2)` is safe to call between fork and exec.
        unsafe {
            command.pre_exec(|| match libc::setsid() {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            });
        }
    }
    command.stdout(Stdio::null());
    command
}

/// Whether nothing listens on the local port any more.
async fn port_closed(port: u16) -> bool {
    let connect = tokio::net::TcpStream::connect(("127.0.0.1", port));
    match tokio::time::timeout(Duration::from_secs(1), connect).await {
        Ok(Err(error)) => error.kind() == ErrorKind::ConnectionRefused,
        Ok(Ok(_)) | Err(_) => false,
    }
}
