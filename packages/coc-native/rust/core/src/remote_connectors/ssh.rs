//! `ssh -N <host>` tunnel supervisor: one entry per remote server, with
//! capped, jittered exponential retry after transient failures and no retry
//! after auth or config failures until the user reconnects.

use super::{append_tail, exit_text, ConnectorEffect};
use crate::devtunnel::js::round;
use crate::forge_connectors::{format_delay, is_permanent_ssh_error, last_stderr_line};

const STDERR_TAIL_LIMIT: usize = 4_096;
pub const DEFAULT_INITIAL_RECONNECT_BACKOFF_MS: f64 = 2_000.0;
pub const DEFAULT_MAX_RECONNECT_BACKOFF_MS: f64 = 30.0 * 60_000.0;
pub const DEFAULT_RECONNECT_JITTER_RATIO: f64 = 0.2;
pub const FORWARD_HEALTH_RETRY_MS: f64 = 5_000.0;

/// After this many failures in a row the remote counts as unreachable:
/// background retries keep the `failed` status instead of flashing
/// `connecting`, and per-attempt logs drop to debug.
pub const SSH_UNREACHABLE_AFTER_FAILURES: u32 = 3;
/// While unreachable, a warn line is written only every Nth failed attempt.
pub const SSH_FAILURE_LOG_EVERY: u32 = 10;

pub const DISPOSED_ERROR: &str = "SSH connector is disposed";
pub const CANCELLED_ERROR: &str = "SSH connection attempt cancelled";

#[derive(Clone, Debug, Default)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshConnectorCoreOptions {
    pub initial_reconnect_backoff_ms: Option<f64>,
    pub max_reconnect_backoff_ms: Option<f64>,
    pub reconnect_jitter_ratio: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshServerRef {
    pub id: String,
    pub host: String,
    pub local_port: f64,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshConnectionState {
    pub server_id: String,
    pub host: String,
    pub local_port: f64,
    pub effective_url: Option<String>,
    pub status: String,
    pub last_error: Option<String>,
    pub started_at: Option<f64>,
    pub last_checked: Option<f64>,
    /// Failed attempts in a row since the last success, manual connect or reconnect.
    pub consecutive_failures: Option<f64>,
    /// When the next automatic retry runs (ms since epoch).
    pub next_retry_at: Option<f64>,
}

impl SshConnectionState {
    fn new(server: &SshServerRef, status: &str) -> Self {
        Self {
            server_id: server.id.clone(),
            host: server.host.clone(),
            local_port: server.local_port,
            effective_url: None,
            status: status.into(),
            last_error: None,
            started_at: None,
            last_checked: None,
            consecutive_failures: None,
            next_retry_at: None,
        }
    }
}

/// What `connect`/`reconnect` asks the shell to do.
#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshStep {
    /// `join` the attempt in progress, return the `ready` state, or `start` an attempt.
    pub action: String,
    pub state: Option<SshConnectionState>,
    pub generation: u32,
    pub effects: Vec<ConnectorEffect>,
}

/// Start of an attempt: spawn `ssh` with `child` as its token when set.
#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshAttempt {
    pub effective_url: String,
    pub child: Option<u32>,
    pub command: String,
    pub args: Vec<String>,
}

#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct SshOutcome {
    /// False when disconnect, reconnect or dispose replaced the attempt.
    pub current: bool,
    pub state: Option<SshConnectionState>,
    pub effects: Vec<ConnectorEffect>,
}

struct PendingRetry {
    message: String,
    failures: u32,
}

struct Entry {
    server: SshServerRef,
    state: SshConnectionState,
    generation: u32,
    stopped: bool,
    reconnect_backoff_ms: Option<f64>,
    failures: u32,
    reconnect_timer: Option<u32>,
    child: Option<u32>,
    /// An attempt's health wait is running and can be aborted.
    attempt_active: bool,
    /// The server as the attempt in progress started with it.
    attempt_server: Option<SshServerRef>,
    stderr_tail: Vec<u16>,
    pending_retry: Option<PendingRetry>,
}

pub struct SshConnectorCore {
    entries: Vec<Entry>,
    disposed: bool,
    next_token: u32,
    initial_backoff_ms: f64,
    max_backoff_ms: f64,
    jitter_ratio: f64,
}

impl SshConnectorCore {
    pub fn new(options: SshConnectorCoreOptions) -> Self {
        let initial =
            options.initial_reconnect_backoff_ms.unwrap_or(DEFAULT_INITIAL_RECONNECT_BACKOFF_MS);
        let max = options.max_reconnect_backoff_ms.unwrap_or(DEFAULT_MAX_RECONNECT_BACKOFF_MS);
        let jitter = options.reconnect_jitter_ratio.unwrap_or(DEFAULT_RECONNECT_JITTER_RATIO);
        Self {
            entries: Vec::new(),
            disposed: false,
            next_token: 0,
            initial_backoff_ms: initial,
            max_backoff_ms: js_max(initial, max),
            jitter_ratio: js_min(1.0, js_max(0.0, jitter)),
        }
    }

    pub fn state(&self, server_id: &str) -> Option<SshConnectionState> {
        self.find(server_id).map(|entry| entry.state.clone())
    }

    pub fn states(&self) -> Vec<SshConnectionState> {
        self.entries.iter().map(|entry| entry.state.clone()).collect()
    }

    /// The state `connectConfigured` reports after a failed connect; like the
    /// TypeScript it replaced, this registers the server even once disposed.
    pub fn configured_state(&mut self, server: SshServerRef) -> SshConnectionState {
        let index = self.get_or_create(server);
        self.entries[index].state.clone()
    }

    /// Start the tunnel, join the attempt in progress (`has_pending`), or
    /// return the online state. An explicit connect starts a fresh backoff.
    pub fn connect(
        &mut self,
        server: SshServerRef,
        has_pending: bool,
        _now: f64,
    ) -> Result<SshStep, String> {
        if self.disposed {
            return Err(DISPOSED_ERROR.into());
        }
        let index = self.get_or_create(server);
        let entry = &mut self.entries[index];
        if has_pending {
            return Ok(step("join", None, entry.generation, Vec::new()));
        }
        if entry.state.status == "online"
            && entry.child.is_some()
            && entry.state.effective_url.is_some()
        {
            return Ok(step("ready", Some(entry.state.clone()), entry.generation, Vec::new()));
        }
        let mut effects = Vec::new();
        clear_reconnect_timer(entry, &mut effects);
        entry.stopped = false;
        reset_backoff(entry);
        Ok(step("start", None, entry.generation, effects))
    }

    /// Tear down any tunnel or attempt and start again now with a fresh backoff.
    pub fn reconnect(&mut self, server: SshServerRef, now: f64) -> Result<SshStep, String> {
        if self.disposed {
            return Err(DISPOSED_ERROR.into());
        }
        let index = self.get_or_create(server);
        let entry = &mut self.entries[index];
        let mut effects = Vec::new();
        stop_entry(entry, &mut effects);
        entry.stopped = false;
        reset_backoff(entry);
        let mut state = SshConnectionState::new(&entry.server, "connecting");
        state.last_checked = Some(now);
        entry.state = state;
        Ok(step("start", None, entry.generation, effects))
    }

    pub fn disconnect(&mut self, server_id: &str, now: f64) -> SshOutcome {
        let Some(entry) = self.find_mut(server_id) else {
            let server =
                SshServerRef { id: server_id.into(), host: String::new(), local_port: 0.0 };
            return SshOutcome {
                current: true,
                state: Some(SshConnectionState::new(&server, "idle")),
                effects: Vec::new(),
            };
        };
        let mut effects = Vec::new();
        stop_entry(entry, &mut effects);
        entry.stopped = true;
        reset_backoff(entry);
        entry.state.status = "idle".into();
        entry.state.last_error = None;
        entry.state.consecutive_failures = None;
        entry.state.next_retry_at = None;
        entry.state.last_checked = Some(now);
        SshOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    pub fn dispose(&mut self, now: f64) -> Vec<ConnectorEffect> {
        self.disposed = true;
        let ids: Vec<String> = self.entries.iter().map(|entry| entry.server.id.clone()).collect();
        let mut effects = Vec::new();
        for id in ids {
            effects.extend(self.disconnect(&id, now).effects);
        }
        self.entries.clear();
        effects
    }

    /// The attempt starts: publish `connecting` (unless a background retry of
    /// an unreachable remote) and spawn `ssh` when no child is running.
    pub fn begin_attempt(&mut self, server_id: &str, background: bool, now: f64) -> SshAttempt {
        let entry = self.find_mut(server_id).expect("attempt for a known server");
        let quiet = background && entry.failures >= SSH_UNREACHABLE_AFTER_FAILURES;
        entry.state.server_id = entry.server.id.clone();
        entry.state.host = entry.server.host.clone();
        entry.state.local_port = entry.server.local_port;
        entry.state.next_retry_at = None;
        if !quiet {
            entry.state.status = "connecting".into();
            entry.state.last_error = None;
            entry.state.last_checked = Some(now);
        }
        entry.attempt_active = true;
        entry.attempt_server = Some(entry.server.clone());
        let effective_url = format!("http://127.0.0.1:{}", js_port(entry.server.local_port));
        let host = entry.server.host.clone();
        let child = if entry.child.is_none() {
            entry.stderr_tail.clear();
            self.next_token += 1;
            let token = self.next_token;
            let entry = self.find_mut(server_id).expect("known server");
            entry.child = Some(token);
            Some(token)
        } else {
            None
        };
        // A forward that cannot bind (another ssh, or a leftover from an earlier
        // run, holds the port) must end the child, not leave it up without it.
        let args = vec![
            "-N".into(),
            "-o".into(),
            "ExitOnForwardFailure=yes".into(),
            "-o".into(),
            "ServerAliveInterval=15".into(),
            "-o".into(),
            "ServerAliveCountMax=3".into(),
            "--".into(),
            host,
        ];
        SshAttempt { effective_url, child, command: "ssh".into(), args }
    }

    /// The shell's spawn threw before a child existed.
    pub fn spawn_failed(&mut self, server_id: &str, token: u32) {
        if let Some(entry) = self.find_mut(server_id) {
            if entry.child == Some(token) {
                entry.child = None;
            }
        }
    }

    pub fn child_stderr(&mut self, server_id: &str, token: u32, chunk: &str) {
        if let Some(entry) = self.find_mut(server_id) {
            if entry.child == Some(token) {
                append_tail(&mut entry.stderr_tail, chunk, STDERR_TAIL_LIMIT);
            }
        }
    }

    pub fn child_exit(
        &mut self,
        server_id: &str,
        token: u32,
        code: Option<f64>,
        signal: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        let (disposed, max) = (self.disposed, self.max_backoff_ms);
        let Some(entry) = self.find_mut(server_id) else { return Vec::new() };
        if entry.child != Some(token) {
            return Vec::new();
        }
        entry.child = None;
        let tail = String::from_utf16_lossy(&entry.stderr_tail);
        let base = exit_text("ssh process exited unexpectedly", code, signal.as_deref());
        let message = match last_stderr_line(&tail) {
            Some(detail) => format!("{base}: {detail}"),
            None => base,
        };
        let permanent = is_permanent_ssh_error(&tail);
        child_failure(entry, (disposed, max), message, permanent, now)
    }

    pub fn child_error(
        &mut self,
        server_id: &str,
        token: u32,
        message: String,
        code: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        let (disposed, max) = (self.disposed, self.max_backoff_ms);
        let Some(entry) = self.find_mut(server_id) else { return Vec::new() };
        if entry.child != Some(token) {
            return Vec::new();
        }
        entry.child = None;
        let (message, permanent) = if code.as_deref() == Some("ENOENT") {
            ("ssh binary not found on PATH".to_string(), true)
        } else {
            (message, false)
        };
        child_failure(entry, (disposed, max), message, permanent, now)
    }

    /// The tunnel answered health checks.
    pub fn attempt_succeeded(&mut self, server_id: &str, generation: u32, now: f64) -> SshOutcome {
        if !self.is_current(server_id, generation) {
            return SshOutcome { current: false, state: None, effects: Vec::new() };
        }
        let entry = self.find_mut(server_id).expect("current entry");
        let mut effects = Vec::new();
        entry.attempt_active = false;
        let server = entry.attempt_server.take().unwrap_or_else(|| entry.server.clone());
        clear_reconnect_timer(entry, &mut effects);
        if entry.failures > 0 {
            let failures = entry.failures;
            effects.push(ConnectorEffect::log(
                "info",
                format!(
                    "SSH tunnel to {} is back online after {failures} failed attempt{}",
                    who(&server),
                    if failures == 1 { "" } else { "s" }
                ),
            ));
        }
        reset_backoff(entry);
        let started_at = entry.state.started_at.unwrap_or(now);
        let mut state = SshConnectionState::new(&server, "online");
        state.effective_url = Some(format!("http://127.0.0.1:{}", js_port(server.local_port)));
        state.started_at = Some(started_at);
        state.last_checked = Some(now);
        entry.state = state;
        SshOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    /// The attempt failed with `message`: kill the child and record the failure.
    pub fn attempt_failed(
        &mut self,
        server_id: &str,
        generation: u32,
        message: String,
        permanent: bool,
        now: f64,
    ) -> SshOutcome {
        if !self.is_current(server_id, generation) {
            return SshOutcome { current: false, state: None, effects: Vec::new() };
        }
        let (disposed, max) = (self.disposed, self.max_backoff_ms);
        let entry = self.find_mut(server_id).expect("current entry");
        entry.attempt_active = false;
        let mut effects = Vec::new();
        if let Some(child) = entry.child.take() {
            effects.push(ConnectorEffect::kill(child));
        }
        record_failure(entry, (disposed, max), message, permanent, true, now, &mut effects);
        SshOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    /// CoC is down behind a verified forward. Keep our child, if any, and
    /// retry health cheaply. Adopted forwards are polled by the shell.
    pub fn forward_unhealthy(
        &mut self,
        server_id: &str,
        generation: u32,
        message: String,
        now: f64,
    ) -> SshOutcome {
        if !self.is_current(server_id, generation) {
            return SshOutcome { current: false, state: None, effects: Vec::new() };
        }
        let max = self.max_backoff_ms;
        let entry = self.find_mut(server_id).expect("current entry");
        entry.attempt_active = false;
        let mut effects = Vec::new();
        let retry = entry.child.is_some();
        record_failure(entry, (false, max), message, false, retry, now, &mut effects);
        SshOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    /// Answer to a `retry` effect: draw the jittered delay from `random`
    /// (in [0, 1)), arm the timer and log the failure with the delay.
    pub fn schedule_retry(
        &mut self,
        server_id: &str,
        random: f64,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        let (initial, max, jitter) =
            (self.initial_backoff_ms, self.max_backoff_ms, self.jitter_ratio);
        self.next_token += 1;
        let token = self.next_token;
        let Some(entry) = self.find_mut(server_id) else { return Vec::new() };
        let Some(pending) = entry.pending_retry.take() else { return Vec::new() };
        let (delay, log_max) = if entry.child.is_some() {
            (FORWARD_HEALTH_RETRY_MS, FORWARD_HEALTH_RETRY_MS)
        } else {
            let base = entry.reconnect_backoff_ms.unwrap_or(initial);
            entry.reconnect_backoff_ms = Some(js_min(base * 2.0, max));
            let spread = 1.0 + jitter * (2.0 * random - 1.0);
            (js_max(0.0, js_min(max, round(base * spread))), max)
        };
        entry.reconnect_timer = Some(token);
        entry.state.next_retry_at = Some(now + delay);
        let mut effects =
            vec![ConnectorEffect::set_timer(&entry.server.id, token, entry.generation, delay)];
        effects.push(failure_log(
            &entry.server,
            pending.failures,
            &pending.message,
            Some(delay),
            log_max,
        ));
        effects
    }

    /// A retry timer fired: whether to start a background attempt.
    pub fn retry_due(
        &mut self,
        server_id: &str,
        token: u32,
        generation: u32,
        has_pending: bool,
    ) -> bool {
        let current = self.is_current(server_id, generation);
        let Some(entry) = self.find_mut(server_id) else { return false };
        if entry.reconnect_timer == Some(token) {
            entry.reconnect_timer = None;
        }
        current && !entry.stopped && !has_pending
    }

    fn is_current(&self, server_id: &str, generation: u32) -> bool {
        !self.disposed && self.find(server_id).is_some_and(|entry| entry.generation == generation)
    }

    fn find(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.server.id == id)
    }

    fn find_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.server.id == id)
    }

    fn get_or_create(&mut self, server: SshServerRef) -> usize {
        if let Some(index) = self.entries.iter().position(|entry| entry.server.id == server.id) {
            self.entries[index].server = server;
            return index;
        }
        self.entries.push(Entry {
            state: SshConnectionState::new(&server, "idle"),
            server,
            generation: 0,
            stopped: false,
            reconnect_backoff_ms: None,
            failures: 0,
            reconnect_timer: None,
            child: None,
            attempt_active: false,
            attempt_server: None,
            stderr_tail: Vec::new(),
            pending_retry: None,
        });
        self.entries.len() - 1
    }
}

fn step(
    action: &str,
    state: Option<SshConnectionState>,
    generation: u32,
    effects: Vec<ConnectorEffect>,
) -> SshStep {
    SshStep { action: action.into(), state, generation, effects }
}

fn who(server: &SshServerRef) -> String {
    format!("{} ({})", server.id, server.host)
}

/// Cancel the attempt, retry timer and child of an entry.
fn stop_entry(entry: &mut Entry, effects: &mut Vec<ConnectorEffect>) {
    entry.generation = entry.generation.wrapping_add(1);
    clear_reconnect_timer(entry, effects);
    if entry.attempt_active {
        entry.attempt_active = false;
        effects.push(ConnectorEffect {
            id: Some(entry.server.id.clone()),
            ..ConnectorEffect::new("abort")
        });
    }
    entry.pending_retry = None;
    if let Some(child) = entry.child.take() {
        effects.push(ConnectorEffect::kill(child));
    }
}

fn clear_reconnect_timer(entry: &mut Entry, effects: &mut Vec<ConnectorEffect>) {
    if let Some(token) = entry.reconnect_timer.take() {
        effects.push(ConnectorEffect::clear_timer(token));
    }
    entry.state.next_retry_at = None;
}

fn reset_backoff(entry: &mut Entry) {
    entry.reconnect_backoff_ms = None;
    entry.failures = 0;
}

/// ssh died: fail the attempt in progress, or mark an online tunnel failed and retry.
fn child_failure(
    entry: &mut Entry,
    context: (bool, f64),
    message: String,
    permanent: bool,
    now: f64,
) -> Vec<ConnectorEffect> {
    let mut effects = Vec::new();
    if entry.attempt_active {
        effects.push(ConnectorEffect {
            id: Some(entry.server.id.clone()),
            message: Some(message),
            permanent: Some(permanent),
            ..ConnectorEffect::new("abort")
        });
        return effects;
    }
    clear_reconnect_timer(entry, &mut effects);
    record_failure(entry, context, message, permanent, true, now, &mut effects);
    effects
}

/// Mark the server failed and log; a transient failure asks the shell for a
/// random draw (`retry`) to schedule the next attempt. Logging is bounded:
/// warn on the first failure, when the remote becomes unreachable, and then
/// every SSH_FAILURE_LOG_EVERY attempts; the rest go to debug.
fn record_failure(
    entry: &mut Entry,
    (disposed, max_backoff_ms): (bool, f64),
    message: String,
    permanent: bool,
    retry: bool,
    now: f64,
    effects: &mut Vec<ConnectorEffect>,
) {
    entry.failures += 1;
    let failures = entry.failures;
    entry.state.status = "failed".into();
    entry.state.last_error = Some(message.clone());
    entry.state.consecutive_failures = Some(failures as f64);
    entry.state.last_checked = Some(now);
    if permanent {
        effects.push(ConnectorEffect::log(
            "warn",
            format!(
                "SSH tunnel to {} failed and will not retry until you reconnect: {message}",
                who(&entry.server)
            ),
        ));
        return;
    }
    if !retry || disposed || entry.stopped || entry.reconnect_timer.is_some() {
        // No new retry was scheduled: log without a delay.
        effects.push(failure_log(&entry.server, failures, &message, None, max_backoff_ms));
        return;
    }
    entry.pending_retry = Some(PendingRetry { message, failures });
    effects.push(ConnectorEffect {
        id: Some(entry.server.id.clone()),
        ..ConnectorEffect::new("retry")
    });
}

fn failure_log(
    server: &SshServerRef,
    failures: u32,
    message: &str,
    delay: Option<f64>,
    max_backoff_ms: f64,
) -> ConnectorEffect {
    let who = who(server);
    let next =
        delay.map(|delay| format!("; next retry in {}", format_delay(delay))).unwrap_or_default();
    if failures == 1 {
        ConnectorEffect::log("warn", format!("SSH tunnel to {who} failed: {message}{next}"))
    } else if failures == SSH_UNREACHABLE_AFTER_FAILURES {
        ConnectorEffect::log(
            "warn",
            format!(
                "SSH tunnel to {who} is unreachable after {failures} attempts: {message}{next}. Retries back off up to {}; press Reconnect to retry now.",
                format_delay(max_backoff_ms)
            ),
        )
    } else if failures > SSH_UNREACHABLE_AFTER_FAILURES
        && failures.is_multiple_of(SSH_FAILURE_LOG_EVERY)
    {
        ConnectorEffect::log(
            "warn",
            format!(
                "SSH tunnel to {who} still unreachable after {failures} attempts: {message}{next}"
            ),
        )
    } else {
        ConnectorEffect::log(
            "debug",
            format!("SSH reconnect attempt {failures} for {who} failed: {message}{next}"),
        )
    }
}

/// `Math.max` for two numbers (NaN wins).
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// `Math.min` for two numbers (NaN wins).
fn js_min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.min(b)
    }
}

fn js_port(port: f64) -> String {
    crate::devtunnel::js::number_string(port)
}
