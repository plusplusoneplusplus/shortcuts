//! Supervisors for the remote-server tunnels: `ssh -N <host>` and
//! `devtunnel connect <id>`. Sans-IO: the Node shells in `packages/coc`
//! (`server/servers/ssh-connector.ts`, `devtunnel-connector.ts`) spawn the
//! children, run the health checks and own the timers and promises; these
//! cores own every state, generation guard, backoff decision, error text and
//! log line, and tell the shell what to do through ordered effects.
//!
//! Parity with the TypeScript they replaced is pinned by the virtual-clock
//! trace golden in `packages/coc/test/fixtures/remote-connectors/`.

pub mod devtunnel;
pub mod health;
pub mod ssh;
pub mod ssh_output;

/// An I/O step for the Node shell, applied in order.
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct ConnectorEffect {
    /// `setTimer`, `clearTimer`, `kill`, `abort`, `log` or `retry`.
    pub kind: String,
    /// Timer or child token.
    pub token: Option<u32>,
    /// Generation a timer belongs to.
    pub generation: Option<u32>,
    pub delay_ms: Option<f64>,
    /// `debug`, `info` or `warn` for `log`.
    pub level: Option<String>,
    pub message: Option<String>,
    /// For `abort`: the failure is permanent (no retry until reconnect).
    pub permanent: Option<bool>,
    /// Server or tunnel id the effect belongs to.
    pub id: Option<String>,
}

impl ConnectorEffect {
    fn new(kind: &str) -> Self {
        Self {
            kind: kind.into(),
            token: None,
            generation: None,
            delay_ms: None,
            level: None,
            message: None,
            permanent: None,
            id: None,
        }
    }

    pub(crate) fn set_timer(id: &str, token: u32, generation: u32, delay_ms: f64) -> Self {
        Self {
            token: Some(token),
            generation: Some(generation),
            delay_ms: Some(delay_ms),
            id: Some(id.into()),
            ..Self::new("setTimer")
        }
    }

    pub(crate) fn clear_timer(token: u32) -> Self {
        Self { token: Some(token), ..Self::new("clearTimer") }
    }

    pub(crate) fn kill(token: u32) -> Self {
        Self { token: Some(token), ..Self::new("kill") }
    }

    pub(crate) fn log(level: &str, message: String) -> Self {
        Self { level: Some(level.into()), message: Some(message), ..Self::new("log") }
    }
}

/// Appends `chunk` and keeps the last `limit` UTF-16 code units, like
/// `` `${tail}${chunk}`.slice(-limit) ``.
pub(crate) fn append_tail(tail: &mut Vec<u16>, chunk: &str, limit: usize) {
    tail.extend(chunk.encode_utf16());
    if tail.len() > limit {
        tail.drain(..tail.len() - limit);
    }
}

/// `${prefix}${code !== null ? ` with code ${code}` : ''}${signal ? ` signal ${signal}` : ''}`
pub(crate) fn exit_text(prefix: &str, code: Option<f64>, signal: Option<&str>) -> String {
    let mut text = prefix.to_string();
    if let Some(code) = code {
        text.push_str(" with code ");
        text.push_str(&crate::devtunnel::js::number_string(code));
    }
    if let Some(signal) = signal.filter(|s| !s.is_empty()) {
        text.push_str(" signal ");
        text.push_str(signal);
    }
    text
}
