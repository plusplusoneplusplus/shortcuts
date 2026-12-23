//! `devtunnel connect <id>` supervisor: one entry per tunnel id. A failure is
//! published and, unless no retry can fix it (CLI missing or signed out,
//! tunnel gone, port list unreadable), retried after a doubling delay from
//! 2 s up to 5 min, so a remote that restarts is reached again once it hosts
//! its tunnel. An online tunnel is renewed every six hours so its relay
//! connection stays fresh.

use super::{append_tail, exit_text, ConnectorEffect};
use crate::forge_connectors::{
    classify_command_error, format_delay, is_permanent_devtunnel_error, parse_forwarded_port,
    parse_http_port_info,
};

pub const RENEWAL_INTERVAL_MS: f64 = 6.0 * 60.0 * 60.0 * 1000.0;
/// First retry after a failure; each next one waits twice as long.
pub const RETRY_INITIAL_MS: f64 = 2_000.0;
pub const RETRY_MAX_MS: f64 = 5.0 * 60_000.0;
const FORWARD_BUFFER_LIMIT: usize = 65_536;
pub const DISPOSED_ERROR: &str = "DevTunnel connector is disposed";
pub const CANCELLED_ERROR: &str = "DevTunnel connection attempt cancelled";

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelConnectionState {
    pub tunnel_id: String,
    pub port: Option<f64>,
    pub effective_url: Option<String>,
    pub public_url: Option<String>,
    pub status: String,
    pub last_error: Option<String>,
    pub started_at: Option<f64>,
    pub last_checked: Option<f64>,
}

impl DevTunnelConnectionState {
    fn new(tunnel_id: &str, status: &str) -> Self {
        Self {
            tunnel_id: tunnel_id.into(),
            port: None,
            effective_url: None,
            public_url: None,
            status: status.into(),
            last_error: None,
            started_at: None,
            last_checked: None,
        }
    }
}

#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelStep {
    /// `join`, `ready` or `start`.
    pub action: String,
    pub state: Option<DevTunnelConnectionState>,
    pub generation: u32,
}

/// The parsed `devtunnel port list` result, and the child to spawn when none runs.
#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelPortList {
    /// False when the attempt was cancelled.
    pub current: bool,
    /// The parse error shown as is; absent on success.
    pub error: Option<String>,
    pub port: Option<f64>,
    pub public_url: Option<String>,
    pub child: Option<u32>,
    pub command: String,
    pub args: Vec<String>,
}

/// Why an attempt failed, as the shell saw it.
#[derive(Debug, Default)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelFailure {
    /// A `devtunnel port list` parse error, shown as is.
    pub port_list_error: Option<String>,
    /// `error.code` when it is a string.
    pub code: Option<String>,
    pub message: String,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelOutcome {
    /// False when disconnect, reconnect or dispose replaced the attempt.
    pub current: bool,
    pub state: Option<DevTunnelConnectionState>,
    pub effects: Vec<ConnectorEffect>,
}

/// Whether to keep waiting for `devtunnel connect` to print its forwarded port.
#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelForward {
    pub waiting: bool,
    pub port: Option<f64>,
}

struct Entry {
    tunnel_id: String,
    state: DevTunnelConnectionState,
    child: Option<u32>,
    intentional_stop: bool,
    generation: u32,
    renewal_timer: Option<u32>,
    retry_timer: Option<u32>,
    /// The next retry's delay; `None` starts at [`RETRY_INITIAL_MS`].
    retry_delay_ms: Option<f64>,
    forwarded_port: Option<u32>,
    forward_buffer: Option<Vec<u16>>,
}

#[derive(Default)]
pub struct DevTunnelConnectorCore {
    entries: Vec<Entry>,
    disposed: bool,
    next_token: u32,
}

impl DevTunnelConnectorCore {
    pub fn new() -> Self {
        Self::default()
    }

    /// The tunnel's state; creates an idle entry for an unknown id.
    pub fn state(&mut self, tunnel_id: &str) -> Result<DevTunnelConnectionState, String> {
        let index = self.get_connection(tunnel_id)?;
        Ok(self.entries[index].state.clone())
    }

    /// The state without creating an entry.
    pub fn peek_state(&self, tunnel_id: &str) -> Option<DevTunnelConnectionState> {
        self.find(tunnel_id).map(|entry| entry.state.clone())
    }

    pub fn states(&self) -> Vec<DevTunnelConnectionState> {
        self.entries.iter().map(|entry| entry.state.clone()).collect()
    }

    pub fn connect(&mut self, tunnel_id: &str, has_pending: bool) -> Result<DevTunnelStep, String> {
        let index = self.get_connection(tunnel_id)?;
        let entry = &self.entries[index];
        let action = if has_pending {
            "join"
        } else if entry.state.status == "online"
            && entry.child.is_some()
            && entry.state.effective_url.is_some()
        {
            "ready"
        } else {
            "start"
        };
        Ok(DevTunnelStep {
            action: action.into(),
            state: (action == "ready").then(|| entry.state.clone()),
            generation: entry.generation,
        })
    }

    pub fn disconnect(&mut self, tunnel_id: &str, now: f64) -> Result<DevTunnelOutcome, String> {
        let index = self.get_connection(tunnel_id)?;
        let entry = &mut self.entries[index];
        let mut effects = Vec::new();
        entry.generation = entry.generation.wrapping_add(1);
        clear_renewal(entry, &mut effects);
        clear_retry(entry, &mut effects);
        entry.retry_delay_ms = None;
        entry.intentional_stop = true;
        if let Some(child) = entry.child {
            effects.push(ConnectorEffect::kill(child));
        }
        clear_child(entry);
        let mut state = DevTunnelConnectionState::new(tunnel_id, "idle");
        state.last_checked = Some(now);
        entry.state = state;
        Ok(DevTunnelOutcome { current: true, state: Some(entry.state.clone()), effects })
    }

    pub fn dispose(&mut self, now: f64) -> Vec<ConnectorEffect> {
        let mut effects = Vec::new();
        if !self.disposed {
            let ids: Vec<String> =
                self.entries.iter().map(|entry| entry.tunnel_id.clone()).collect();
            for id in ids {
                if let Ok(outcome) = self.disconnect(&id, now) {
                    effects.extend(outcome.effects);
                }
            }
        }
        self.disposed = true;
        self.entries.clear();
        effects
    }

    /// The attempt starts: publish `connecting`.
    pub fn begin_attempt(&mut self, tunnel_id: &str, now: f64) {
        if let Some(entry) = self.find_mut(tunnel_id) {
            entry.state.tunnel_id = tunnel_id.into();
            entry.state.status = "connecting".into();
            entry.state.last_error = None;
            entry.state.last_checked = Some(now);
        }
    }

    /// `devtunnel port list` answered: parse its single HTTP port and spawn
    /// `devtunnel connect` when no child runs.
    pub fn port_list(
        &mut self,
        tunnel_id: &str,
        generation: u32,
        stdout: &str,
        stderr: &str,
    ) -> DevTunnelPortList {
        let mut result = DevTunnelPortList {
            current: self.is_current(tunnel_id, generation),
            error: None,
            port: None,
            public_url: None,
            child: None,
            command: "devtunnel".into(),
            args: vec!["connect".into(), tunnel_id.into()],
        };
        if !result.current {
            return result;
        }
        match parse_http_port_info(&format!("{stdout}\n{stderr}")) {
            Err((_, message)) => result.error = Some(message.into()),
            Ok((port, public_url)) => {
                result.port = Some(port);
                result.public_url = public_url;
                self.next_token += 1;
                let token = self.next_token;
                let entry = self.find_mut(tunnel_id).expect("current entry");
                if entry.child.is_none() {
                    entry.intentional_stop = false;
                    clear_child(entry);
                    entry.child = Some(token);
                    result.child = Some(token);
                }
            }
        }
        result
    }

    /// The shell's spawn threw before a child existed.
    pub fn spawn_failed(&mut self, tunnel_id: &str, token: u32) {
        if let Some(entry) = self.find_mut(tunnel_id) {
            if entry.child == Some(token) {
                entry.child = None;
            }
        }
    }

    /// The running child's token, if any.
    pub fn child(&self, tunnel_id: &str) -> Option<u32> {
        self.find(tunnel_id).and_then(|entry| entry.child)
    }

    /// Output of `devtunnel connect`: learn the forwarded local port once.
    pub fn child_output(&mut self, tunnel_id: &str, token: u32, chunk: &str, host_port: f64) {
        let Some(entry) = self.find_mut(tunnel_id) else { return };
        if entry.child != Some(token) || entry.forwarded_port.is_some() {
            return;
        }
        let buffer = entry.forward_buffer.get_or_insert_with(Vec::new);
        append_tail(buffer, chunk, FORWARD_BUFFER_LIMIT);
        let text = String::from_utf16_lossy(buffer);
        if let Some(local) = parse_forwarded_port(&text, host_port) {
            entry.forwarded_port = Some(local);
            entry.forward_buffer = None;
        }
    }

    /// Forwarded-port wait: keep polling while `token` is the child and no port is known.
    pub fn forward(&self, tunnel_id: &str, token: Option<u32>) -> DevTunnelForward {
        match self.find(tunnel_id) {
            Some(entry) => DevTunnelForward {
                waiting: entry.forwarded_port.is_none() && token.is_some() && entry.child == token,
                port: entry.forwarded_port.map(f64::from),
            },
            None => DevTunnelForward { waiting: false, port: None },
        }
    }

    pub fn is_current(&self, tunnel_id: &str, generation: u32) -> bool {
        !self.disposed && self.find(tunnel_id).is_some_and(|entry| entry.generation == generation)
    }

    /// Health passed: publish `online` and arm the six-hour renewal.
    pub fn attempt_succeeded(
        &mut self,
        tunnel_id: &str,
        generation: u32,
        local_port: f64,
        public_url: Option<String>,
        now: f64,
    ) -> DevTunnelOutcome {
        if !self.is_current(tunnel_id, generation) {
            return DevTunnelOutcome { current: false, state: None, effects: Vec::new() };
        }
        self.next_token += 1;
        let token = self.next_token;
        let entry = self.find_mut(tunnel_id).expect("current entry");
        let mut state = DevTunnelConnectionState::new(tunnel_id, "online");
        state.port = Some(local_port);
        state.effective_url = Some(effective_url(local_port));
        state.public_url = public_url;
        state.started_at = Some(now);
        state.last_checked = Some(now);
        entry.state = state;
        let mut effects = Vec::new();
        clear_renewal(entry, &mut effects);
        clear_retry(entry, &mut effects);
        entry.retry_delay_ms = None;
        entry.renewal_timer = Some(token);
        effects.push(ConnectorEffect::set_timer(tunnel_id, token, generation, RENEWAL_INTERVAL_MS));
        DevTunnelOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    /// The attempt failed: kill the child and publish the classified error.
    pub fn attempt_failed(
        &mut self,
        tunnel_id: &str,
        generation: u32,
        failure: DevTunnelFailure,
        now: f64,
    ) -> DevTunnelOutcome {
        if !self.is_current(tunnel_id, generation) {
            return DevTunnelOutcome { current: false, state: None, effects: Vec::new() };
        }
        let entry = self.find_mut(tunnel_id).expect("current entry");
        let mut effects = Vec::new();
        entry.intentional_stop = true;
        if let Some(child) = entry.child {
            effects.push(ConnectorEffect::kill(child));
        }
        clear_child(entry);
        let permanent = failure.port_list_error.is_some();
        let message = failure.port_list_error.unwrap_or_else(|| {
            classify_command_error(
                failure.code.as_deref(),
                &failure.message,
                &failure.stdout,
                &failure.stderr,
            )
        });
        let permanent = permanent || is_permanent_devtunnel_error(&message);
        entry.state.tunnel_id = tunnel_id.into();
        entry.state.status = "failed".into();
        entry.state.last_error = Some(message);
        entry.state.last_checked = Some(now);
        let arms = !permanent && entry.retry_timer.is_none();
        let token = self.token_if(arms);
        let entry = self.find_mut(tunnel_id).expect("current entry");
        retry_later(entry, token, permanent, &mut effects);
        DevTunnelOutcome { current: true, state: Some(entry.state.clone()), effects }
    }

    /// A timer fired: `renew` (reconnect an online tunnel now, from
    /// scratch), `retry` (connect a failed one again, keeping the backoff),
    /// or `none`. `has_pending`: an attempt is already running.
    pub fn timer_due(
        &mut self,
        tunnel_id: &str,
        token: u32,
        generation: u32,
        has_pending: bool,
    ) -> String {
        let current = self.is_current(tunnel_id, generation);
        let Some(entry) = self.find_mut(tunnel_id) else { return "none".into() };
        let due = if entry.renewal_timer == Some(token) {
            entry.renewal_timer = None;
            current && entry.state.status == "online"
        } else if entry.retry_timer == Some(token) {
            entry.retry_timer = None;
            return if current && !has_pending && entry.state.status == "failed" {
                "retry".into()
            } else {
                "none".into()
            };
        } else {
            false
        };
        if due { "renew" } else { "none" }.into()
    }

    pub fn child_exit(
        &mut self,
        tunnel_id: &str,
        token: u32,
        code: Option<f64>,
        signal: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        let message = exit_text("devtunnel connect exited unexpectedly", code, signal.as_deref());
        self.child_failed(tunnel_id, token, message, now)
    }

    pub fn child_error(
        &mut self,
        tunnel_id: &str,
        token: u32,
        message: String,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.child_failed(tunnel_id, token, message, now)
    }

    fn child_failed(
        &mut self,
        tunnel_id: &str,
        token: u32,
        message: String,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        let Some(entry) = self.find_mut(tunnel_id) else { return Vec::new() };
        if entry.intentional_stop || entry.child != Some(token) {
            return Vec::new();
        }
        let mut effects = Vec::new();
        entry.generation = entry.generation.wrapping_add(1);
        clear_renewal(entry, &mut effects);
        clear_child(entry);
        entry.state.status = "failed".into();
        entry.state.last_error = Some(message);
        entry.state.last_checked = Some(now);
        let arms = entry.retry_timer.is_none();
        let token = self.token_if(arms);
        let entry = self.find_mut(tunnel_id).expect("found above");
        retry_later(entry, token, false, &mut effects);
        effects
    }

    /// A new timer token when `needed` (tokens stay dense, as before retries).
    fn token_if(&mut self, needed: bool) -> u32 {
        if needed {
            self.next_token += 1;
        }
        self.next_token
    }

    fn get_connection(&mut self, tunnel_id: &str) -> Result<usize, String> {
        if self.disposed {
            return Err(DISPOSED_ERROR.into());
        }
        if let Some(index) = self.entries.iter().position(|entry| entry.tunnel_id == tunnel_id) {
            return Ok(index);
        }
        self.entries.push(Entry {
            tunnel_id: tunnel_id.into(),
            state: DevTunnelConnectionState::new(tunnel_id, "idle"),
            child: None,
            intentional_stop: false,
            generation: 0,
            renewal_timer: None,
            retry_timer: None,
            retry_delay_ms: None,
            forwarded_port: None,
            forward_buffer: None,
        });
        Ok(self.entries.len() - 1)
    }

    fn find(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.tunnel_id == id)
    }

    fn find_mut(&mut self, id: &str) -> Option<&mut Entry> {
        self.entries.iter_mut().find(|entry| entry.tunnel_id == id)
    }
}

pub fn effective_url(port: f64) -> String {
    format!("http://127.0.0.1:{}", crate::devtunnel::js::number_string(port))
}

fn clear_renewal(entry: &mut Entry, effects: &mut Vec<ConnectorEffect>) {
    if let Some(token) = entry.renewal_timer.take() {
        effects.push(ConnectorEffect::clear_timer(token));
    }
}

fn clear_retry(entry: &mut Entry, effects: &mut Vec<ConnectorEffect>) {
    if let Some(token) = entry.retry_timer.take() {
        effects.push(ConnectorEffect::clear_timer(token));
    }
}

/// Arms the next retry of a failed tunnel with `token`, unless the failure is
/// `permanent` or a retry is already armed; logs either way.
fn retry_later(entry: &mut Entry, token: u32, permanent: bool, effects: &mut Vec<ConnectorEffect>) {
    let (id, why) = (entry.tunnel_id.clone(), entry.state.last_error.clone().unwrap_or_default());
    if permanent {
        clear_retry(entry, effects);
        effects.push(ConnectorEffect::log(
            "warn",
            format!("Dev Tunnel {id} failed and will not retry until you reconnect: {why}"),
        ));
        return;
    }
    if entry.retry_timer.is_some() {
        return;
    }
    let delay = entry.retry_delay_ms.unwrap_or(RETRY_INITIAL_MS);
    entry.retry_delay_ms = Some((delay * 2.0).min(RETRY_MAX_MS));
    entry.retry_timer = Some(token);
    effects.push(ConnectorEffect::set_timer(&id, token, entry.generation, delay));
    effects.push(ConnectorEffect::log(
        "info",
        format!("Dev Tunnel {id} failed: {why}; next retry in {}", format_delay(delay)),
    ));
}

fn clear_child(entry: &mut Entry) {
    entry.child = None;
    entry.forwarded_port = None;
    entry.forward_buffer = None;
}
