//! N-API binding for the remote-server tunnel supervisors
//! (`coc-native-core::remote_connectors`). Every method is synchronous state
//! bookkeeping; the Node shells in `packages/coc` spawn, poll and time.

use coc_native_core::remote_connectors::devtunnel::{
    DevTunnelConnectionState, DevTunnelConnectorCore, DevTunnelFailure, DevTunnelForward,
    DevTunnelOutcome, DevTunnelPortList, DevTunnelStep,
};
use coc_native_core::remote_connectors::health::HealthWait;
use coc_native_core::remote_connectors::ssh::{
    SshAttempt, SshConnectionState, SshConnectorCore, SshConnectorCoreOptions, SshOutcome,
    SshServerRef, SshStep,
};
use coc_native_core::remote_connectors::ssh_output::{self, SshOutput};
use coc_native_core::remote_connectors::ConnectorEffect;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn rejected(message: String) -> Error {
    Error::new(Status::GenericFailure, message)
}

#[napi]
pub struct NativeSshConnectorCore {
    core: SshConnectorCore,
}

#[napi]
impl NativeSshConnectorCore {
    #[napi(constructor)]
    pub fn new(options: SshConnectorCoreOptions) -> Self {
        Self { core: SshConnectorCore::new(options) }
    }

    #[napi]
    pub fn state(&self, server_id: String) -> Option<SshConnectionState> {
        self.core.state(&server_id)
    }

    #[napi]
    pub fn states(&self) -> Vec<SshConnectionState> {
        self.core.states()
    }

    #[napi]
    pub fn configured_state(&mut self, server: SshServerRef) -> SshConnectionState {
        self.core.configured_state(server)
    }

    /// Throws the disposed error text.
    #[napi]
    pub fn connect(
        &mut self,
        server: SshServerRef,
        has_pending: bool,
        now: f64,
    ) -> Result<SshStep> {
        self.core.connect(server, has_pending, now).map_err(rejected)
    }

    #[napi]
    pub fn reconnect(&mut self, server: SshServerRef, now: f64) -> Result<SshStep> {
        self.core.reconnect(server, now).map_err(rejected)
    }

    #[napi]
    pub fn disconnect(&mut self, server_id: String, now: f64) -> SshOutcome {
        self.core.disconnect(&server_id, now)
    }

    #[napi]
    pub fn dispose(&mut self, now: f64) -> Vec<ConnectorEffect> {
        self.core.dispose(now)
    }

    #[napi]
    pub fn begin_attempt(&mut self, server_id: String, background: bool, now: f64) -> SshAttempt {
        self.core.begin_attempt(&server_id, background, now)
    }

    #[napi]
    pub fn spawn_failed(&mut self, server_id: String, token: u32) {
        self.core.spawn_failed(&server_id, token);
    }

    #[napi]
    pub fn child_stderr(&mut self, server_id: String, token: u32, chunk: String) {
        self.core.child_stderr(&server_id, token, &chunk);
    }

    #[napi]
    pub fn child_exit(
        &mut self,
        server_id: String,
        token: u32,
        code: Option<f64>,
        signal: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.core.child_exit(&server_id, token, code, signal, now)
    }

    #[napi]
    pub fn child_error(
        &mut self,
        server_id: String,
        token: u32,
        message: String,
        code: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.core.child_error(&server_id, token, message, code, now)
    }

    #[napi]
    pub fn attempt_succeeded(
        &mut self,
        server_id: String,
        generation: u32,
        now: f64,
    ) -> SshOutcome {
        self.core.attempt_succeeded(&server_id, generation, now)
    }

    #[napi]
    pub fn attempt_failed(
        &mut self,
        server_id: String,
        generation: u32,
        message: String,
        permanent: bool,
        now: f64,
    ) -> SshOutcome {
        self.core.attempt_failed(&server_id, generation, message, permanent, now)
    }

    #[napi]
    pub fn schedule_retry(
        &mut self,
        server_id: String,
        random: f64,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.core.schedule_retry(&server_id, random, now)
    }

    #[napi]
    pub fn forward_unhealthy(
        &mut self,
        server_id: String,
        generation: u32,
        message: String,
        now: f64,
    ) -> SshOutcome {
        self.core.forward_unhealthy(&server_id, generation, message, now)
    }

    #[napi]
    pub fn retry_due(
        &mut self,
        server_id: String,
        token: u32,
        generation: u32,
        has_pending: bool,
    ) -> bool {
        self.core.retry_due(&server_id, token, generation, has_pending)
    }
}

#[napi]
pub struct NativeDevTunnelConnectorCore {
    core: DevTunnelConnectorCore,
}

impl Default for NativeDevTunnelConnectorCore {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl NativeDevTunnelConnectorCore {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { core: DevTunnelConnectorCore::new() }
    }

    /// Creates an idle entry for an unknown id; throws once disposed.
    #[napi]
    pub fn state(&mut self, tunnel_id: String) -> Result<DevTunnelConnectionState> {
        self.core.state(&tunnel_id).map_err(rejected)
    }

    #[napi]
    pub fn peek_state(&self, tunnel_id: String) -> Option<DevTunnelConnectionState> {
        self.core.peek_state(&tunnel_id)
    }

    #[napi]
    pub fn states(&self) -> Vec<DevTunnelConnectionState> {
        self.core.states()
    }

    #[napi]
    pub fn connect(&mut self, tunnel_id: String, has_pending: bool) -> Result<DevTunnelStep> {
        self.core.connect(&tunnel_id, has_pending).map_err(rejected)
    }

    #[napi]
    pub fn disconnect(&mut self, tunnel_id: String, now: f64) -> Result<DevTunnelOutcome> {
        self.core.disconnect(&tunnel_id, now).map_err(rejected)
    }

    #[napi]
    pub fn dispose(&mut self, now: f64) -> Vec<ConnectorEffect> {
        self.core.dispose(now)
    }

    #[napi]
    pub fn begin_attempt(&mut self, tunnel_id: String, now: f64) {
        self.core.begin_attempt(&tunnel_id, now);
    }

    #[napi]
    pub fn port_list(
        &mut self,
        tunnel_id: String,
        generation: u32,
        stdout: String,
        stderr: String,
    ) -> DevTunnelPortList {
        self.core.port_list(&tunnel_id, generation, &stdout, &stderr)
    }

    #[napi]
    pub fn spawn_failed(&mut self, tunnel_id: String, token: u32) {
        self.core.spawn_failed(&tunnel_id, token);
    }

    #[napi]
    pub fn child(&self, tunnel_id: String) -> Option<u32> {
        self.core.child(&tunnel_id)
    }

    #[napi]
    pub fn child_output(&mut self, tunnel_id: String, token: u32, chunk: String, host_port: f64) {
        self.core.child_output(&tunnel_id, token, &chunk, host_port);
    }

    #[napi]
    pub fn forward(&self, tunnel_id: String, token: Option<u32>) -> DevTunnelForward {
        self.core.forward(&tunnel_id, token)
    }

    #[napi]
    pub fn is_current(&self, tunnel_id: String, generation: u32) -> bool {
        self.core.is_current(&tunnel_id, generation)
    }

    #[napi]
    pub fn attempt_succeeded(
        &mut self,
        tunnel_id: String,
        generation: u32,
        local_port: f64,
        public_url: Option<String>,
        now: f64,
    ) -> DevTunnelOutcome {
        self.core.attempt_succeeded(&tunnel_id, generation, local_port, public_url, now)
    }

    #[napi]
    pub fn attempt_failed(
        &mut self,
        tunnel_id: String,
        generation: u32,
        failure: DevTunnelFailure,
        now: f64,
    ) -> DevTunnelOutcome {
        self.core.attempt_failed(&tunnel_id, generation, failure, now)
    }

    #[napi]
    pub fn timer_due(
        &mut self,
        tunnel_id: String,
        token: u32,
        generation: u32,
        has_pending: bool,
    ) -> String {
        self.core.timer_due(&tunnel_id, token, generation, has_pending)
    }

    #[napi]
    pub fn child_exit(
        &mut self,
        tunnel_id: String,
        token: u32,
        code: Option<f64>,
        signal: Option<String>,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.core.child_exit(&tunnel_id, token, code, signal, now)
    }

    #[napi]
    pub fn child_error(
        &mut self,
        tunnel_id: String,
        token: u32,
        message: String,
        now: f64,
    ) -> Vec<ConnectorEffect> {
        self.core.child_error(&tunnel_id, token, message, now)
    }
}

/// Deadline bookkeeping for one health wait.
#[napi]
pub struct NativeConnectorHealthWait {
    wait: HealthWait,
}

#[napi]
impl NativeConnectorHealthWait {
    #[napi(constructor)]
    pub fn new(label: String, timeout_ms: f64, request_timeout_ms: f64, now: f64) -> Self {
        Self { wait: HealthWait::new(&label, timeout_ms, request_timeout_ms, now) }
    }

    /// The next request's time budget; absent once the deadline has passed.
    #[napi]
    pub fn next_attempt(&self, now: f64) -> Option<f64> {
        self.wait.next_attempt(now)
    }

    #[napi]
    pub fn record_error(&mut self, message: String) {
        self.wait.record_error(&message);
    }

    #[napi]
    pub fn should_poll_again(&self, now: f64) -> bool {
        self.wait.should_poll_again(now)
    }

    #[napi]
    pub fn timeout_message(&self) -> String {
        self.wait.timeout_message()
    }

    #[napi]
    pub fn cancelled_message(&self) -> String {
        self.wait.cancelled_message()
    }
}

/// Reads the `ssh -v` output of one tunnel child.
#[napi]
pub struct NativeSshOutput {
    output: SshOutput,
}

#[napi]
impl NativeSshOutput {
    #[napi(constructor)]
    pub fn new(local_port: f64) -> Self {
        Self { output: SshOutput::new(local_port) }
    }

    /// Returns the finished lines that are not debug output.
    #[napi]
    pub fn push(&mut self, chunk: String) -> String {
        self.output.push(&chunk)
    }

    /// The child ended: reads a last line without a newline.
    #[napi]
    pub fn end(&mut self) -> String {
        self.output.end()
    }

    #[napi]
    pub fn confirmed(&self) -> bool {
        self.output.confirmed()
    }

    #[napi]
    pub fn failed(&self) -> bool {
        self.output.failed()
    }

    #[napi]
    pub fn timeout_message(&self, label: String) -> Option<String> {
        self.output.timeout_message(&label)
    }
}

#[napi]
pub fn is_ssh_forward_bind_error(text: String) -> bool {
    ssh_output::is_forward_bind_error(&text)
}

#[napi]
pub fn ssh_port_conflict(local_port: f64, has_expected: bool, answered: bool) -> String {
    ssh_output::port_conflict(local_port, has_expected, answered)
}

#[napi]
pub fn ssh_coc_not_answering(label: String) -> String {
    ssh_output::coc_not_answering(&label)
}
