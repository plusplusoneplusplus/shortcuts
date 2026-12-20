//! Host lifecycle decisions. The Node bridge executes effects and returns I/O
//! results tagged with the generation that requested them.

use super::cli::ErrorCategory;
use super::js::{bounded_detail, number_string, round};
use super::recovery::HostRecovery;
use super::url::select_url;

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostState {
    pub status: String,
    pub public_url: Option<String>,
    pub error: Option<DevTunnelHostError>,
}

#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostError {
    pub category: String,
    pub message: String,
    pub detail: Option<String>,
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostManagerOptions {
    pub url_timeout_ms: f64,
    pub restart_interval_ms: f64,
    pub liveness_interval_ms: f64,
    pub probe_timeout_ms: f64,
    pub binding_timeout_ms: f64,
    pub probe_enabled: bool,
}

#[derive(Default)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostInput {
    pub kind: String,
    pub generation: Option<u32>,
    pub operation: Option<u32>,
    pub tunnel_id: Option<String>,
    pub port: Option<f64>,
    pub trigger: Option<String>,
    pub text: Option<String>,
    pub hosts: Option<f64>,
    pub error: Option<DevTunnelHostError>,
    pub random: Option<f64>,
}

#[derive(Debug)]
#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostEffect {
    pub kind: String,
    pub generation: u32,
    pub operation: Option<u32>,
    pub timer: Option<String>,
    pub delay_ms: Option<f64>,
    pub tunnel_id: Option<String>,
    pub port: Option<f64>,
    pub state: Option<DevTunnelHostState>,
    pub message: Option<String>,
}

impl DevTunnelHostEffect {
    fn new(kind: &str, generation: u32) -> Self {
        Self {
            kind: kind.into(),
            generation,
            operation: None,
            timer: None,
            delay_ms: None,
            tunnel_id: None,
            port: None,
            state: None,
            message: None,
        }
    }
}

#[cfg_attr(feature = "napi", napi_derive::napi(object))]
pub struct DevTunnelHostTransition {
    pub generation: u32,
    pub state: DevTunnelHostState,
    pub effects: Vec<DevTunnelHostEffect>,
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Idle,
    Binding,
    AwaitingUrl,
    Online,
}

pub struct HostManager {
    options: DevTunnelHostManagerOptions,
    generation: u32,
    running: bool,
    phase: Phase,
    state: DevTunnelHostState,
    tunnel_id: String,
    port: f64,
    attempt_port: f64,
    trigger: String,
    output: String,
    probe_pending: Option<u32>,
    probe_sequence: u32,
    reconnect_pending: bool,
    recovery: HostRecovery,
}

impl HostManager {
    pub fn new(options: DevTunnelHostManagerOptions) -> Self {
        Self {
            options,
            generation: 0,
            running: false,
            phase: Phase::Idle,
            state: DevTunnelHostState { status: "off".into(), public_url: None, error: None },
            tunnel_id: String::new(),
            port: 0.0,
            attempt_port: 0.0,
            trigger: "manual".into(),
            output: String::new(),
            probe_pending: None,
            probe_sequence: 0,
            reconnect_pending: false,
            recovery: HostRecovery::default(),
        }
    }

    pub fn generation(&self) -> u32 {
        self.generation
    }

    pub fn state(&self) -> DevTunnelHostState {
        self.state.clone()
    }

    pub fn dispatch(
        &mut self,
        input: DevTunnelHostInput,
    ) -> Result<DevTunnelHostTransition, String> {
        let mut effects = Vec::new();
        let random = input.random.unwrap_or(0.5);
        match input.kind.as_str() {
            "start" => {
                let tunnel_id = input.tunnel_id.ok_or("start requires tunnelId")?;
                let port = input.port.ok_or("start requires port")?;
                let trigger = input.trigger.as_deref().unwrap_or("manual");
                if !matches!(trigger, "manual" | "launch") {
                    return Err("Invalid Dev Tunnel start trigger".into());
                }
                self.tunnel_id = tunnel_id;
                self.port = port;
                self.running = true;
                self.recovery.end_episode();
                self.cancel("backoff", &mut effects);
                self.begin(trigger, &mut effects);
            }
            "retry" => {
                self.running = true;
                self.cancel("backoff", &mut effects);
                self.begin("manual", &mut effects);
            }
            "reconfigure" => {
                let tunnel_id = input.tunnel_id.ok_or("reconfigure requires tunnelId")?;
                self.teardown(&mut effects);
                self.cancel("backoff", &mut effects);
                self.cancel("restart", &mut effects);
                self.recovery.reset();
                self.settle(&mut effects);
                self.generation += 1;
                self.tunnel_id = tunnel_id;
                if let Some(port) = input.port {
                    self.port = port;
                }
                if self.running {
                    self.begin("manual", &mut effects);
                } else {
                    self.emit("off", None, None, &mut effects);
                }
            }
            "stop" | "dispose" => {
                self.running = false;
                self.teardown(&mut effects);
                self.cancel("backoff", &mut effects);
                self.cancel("restart", &mut effects);
                self.recovery.reset();
                let stopped_generation = self.generation;
                self.generation += 1;
                if input.kind == "stop" {
                    self.emit("off", None, None, &mut effects);
                }
                self.settle_generation(stopped_generation, &mut effects);
            }
            "nudge" => {
                if self.running {
                    let reason = input.text.as_deref().unwrap_or("nudge");
                    if self.phase == Phase::Online {
                        self.log(
                            format!("[devtunnel] {reason}: checking the host connection now"),
                            &mut effects,
                        );
                        self.cancel("liveness", &mut effects);
                        self.probe(&mut effects);
                    } else if self.phase == Phase::Idle {
                        self.log(format!("[devtunnel] {reason}: reconnecting now"), &mut effects);
                        self.cancel("backoff", &mut effects);
                        self.recovery.nudge();
                        self.begin("reconnect", &mut effects);
                    }
                }
            }
            "binding" | "failed" | "spawned" | "output" | "exit" | "binding-timeout"
            | "url-timeout" | "restart" | "backoff" | "liveness" | "probe" | "probe-timeout" => {
                if input.generation != Some(self.generation) || !self.running {
                    return Ok(self.transition(effects));
                }
                match input.kind.as_str() {
                    "binding" if self.phase == Phase::Binding => {
                        let port = input.port.ok_or("binding requires port")?;
                        self.cancel("binding", &mut effects);
                        self.attempt_port = port;
                        effects.push(self.io("spawn"));
                    }
                    "failed" if self.phase == Phase::Binding => {
                        let error = input.error.ok_or("failed requires error")?;
                        if ErrorCategory::parse(&error.category).is_none() {
                            return Err("Invalid Dev Tunnel error category".into());
                        }
                        self.cancel("binding", &mut effects);
                        self.fail(error, false, random, &mut effects);
                    }
                    "binding-timeout" if self.phase == Phase::Binding => {
                        let seconds =
                            number_string(round(self.options.binding_timeout_ms / 1000.0));
                        self.log(
                            format!("[devtunnel] devtunnel call timed out after {seconds}s"),
                            &mut effects,
                        );
                        let mut error = Self::error(ErrorCategory::ReconcileFailed, None);
                        error.message =
                            format!("Configuring the dev tunnel timed out after {seconds}s.");
                        self.fail(error, false, random, &mut effects);
                    }
                    "spawned" if self.phase == Phase::Binding => {
                        self.phase = Phase::AwaitingUrl;
                        self.output.clear();
                        self.arm("url", self.options.url_timeout_ms, &mut effects);
                    }
                    "output" if matches!(self.phase, Phase::AwaitingUrl | Phase::Online) => {
                        self.output.push_str(input.text.as_deref().unwrap_or(""));
                        let units: Vec<u16> = self.output.encode_utf16().collect();
                        if units.len() > 64 * 1024 {
                            self.output =
                                String::from_utf16_lossy(&units[units.len() - 64 * 1024..]);
                        }
                        if self.phase == Phase::AwaitingUrl {
                            if let Some(url) = select_url(&self.output, self.attempt_port) {
                                self.cancel("url", &mut effects);
                                self.phase = Phase::Online;
                                self.recovery.reset();
                                self.arm("restart", self.options.restart_interval_ms, &mut effects);
                                self.schedule_liveness(&mut effects);
                                self.emit("online", Some(url), None, &mut effects);
                                self.settle(&mut effects);
                            }
                        }
                    }
                    "exit" if matches!(self.phase, Phase::AwaitingUrl | Phase::Online) => {
                        self.log(
                            format!(
                                "[devtunnel] host process exited ({})",
                                input.text.as_deref().unwrap_or("unknown")
                            ),
                            &mut effects,
                        );
                        let disconnected = self.phase == Phase::Online;
                        let detail = if self.output.is_empty() {
                            input.text.as_deref()
                        } else {
                            Some(self.output.as_str())
                        };
                        let error = Self::error(ErrorCategory::UnexpectedExit, detail);
                        effects.push(DevTunnelHostEffect::new("release", self.generation));
                        self.cancel("url", &mut effects);
                        self.cancel("restart", &mut effects);
                        self.cancel("liveness", &mut effects);
                        self.cancel("probe", &mut effects);
                        self.probe_pending = None;
                        self.fail(error, disconnected, random, &mut effects);
                    }
                    "url-timeout" if self.phase == Phase::AwaitingUrl => {
                        let error = Self::error(ErrorCategory::UrlTimeout, Some(&self.output));
                        self.teardown(&mut effects);
                        self.fail(error, false, random, &mut effects);
                    }
                    "restart" if self.phase == Phase::Online => {
                        self.teardown(&mut effects);
                        self.begin("restart", &mut effects);
                    }
                    "backoff" if self.reconnect_pending => {
                        self.reconnect_pending = false;
                        self.begin("reconnect", &mut effects);
                    }
                    "liveness" => self.probe(&mut effects),
                    "probe" | "probe-timeout"
                        if self.phase == Phase::Online
                            && self.probe_pending.is_some()
                            && input.operation == self.probe_pending =>
                    {
                        self.probe_pending = None;
                        self.cancel("probe", &mut effects);
                        if input.kind == "probe-timeout" {
                            let seconds =
                                number_string(round(self.options.probe_timeout_ms / 1000.0));
                            self.log(
                                format!("[devtunnel] devtunnel call timed out after {seconds}s"),
                                &mut effects,
                            );
                        }
                        if self.recovery.probe_result(input.hosts) {
                            self.log(
                                format!("[devtunnel] host for \"{}\" shows no service connection; reconnecting", self.tunnel_id),
                                &mut effects,
                            );
                            self.cancel("restart", &mut effects);
                            self.teardown(&mut effects);
                            self.fail(
                                Self::error(ErrorCategory::HostDisconnected, None),
                                true,
                                random,
                                &mut effects,
                            );
                        } else {
                            self.schedule_liveness(&mut effects);
                        }
                    }
                    _ => {}
                }
            }
            _ => return Err("Invalid Dev Tunnel host event".into()),
        }
        Ok(self.transition(effects))
    }

    fn transition(&self, effects: Vec<DevTunnelHostEffect>) -> DevTunnelHostTransition {
        DevTunnelHostTransition { generation: self.generation, state: self.state(), effects }
    }

    fn io(&self, kind: &str) -> DevTunnelHostEffect {
        let mut effect = DevTunnelHostEffect::new(kind, self.generation);
        effect.tunnel_id = Some(self.tunnel_id.clone());
        effect.port = Some(self.port);
        effect
    }

    fn begin(&mut self, trigger: &str, effects: &mut Vec<DevTunnelHostEffect>) {
        if self.phase != Phase::Idle {
            return;
        }
        self.cancel("restart", effects);
        self.generation += 1;
        self.phase = Phase::Binding;
        self.trigger = trigger.into();
        self.log(
            format!(
                "[devtunnel] {trigger} attempt for \"{}\" on port {}",
                self.tunnel_id,
                number_string(self.port)
            ),
            effects,
        );
        self.emit("starting", None, None, effects);
        self.arm("binding", self.options.binding_timeout_ms, effects);
        effects.push(self.io("binding"));
    }

    fn fail(
        &mut self,
        mut error: DevTunnelHostError,
        disconnected: bool,
        random: f64,
        effects: &mut Vec<DevTunnelHostEffect>,
    ) {
        self.phase = Phase::Idle;
        error.detail = error.detail.as_deref().and_then(Self::detail);
        self.emit("failed", None, Some(error), effects);
        let notify = if disconnected {
            self.recovery.disconnected()
        } else {
            self.recovery.attempt_failed(matches!(self.trigger.as_str(), "launch" | "restart"))
        };
        if notify {
            let mut effect = DevTunnelHostEffect::new("notify", self.generation);
            effect.state = Some(self.state());
            effects.push(effect);
        }
        if self.running && !self.reconnect_pending {
            let (delay, attempt) = self.recovery.next_delay(random);
            self.log(
                format!(
                    "[devtunnel] reconnect attempt {attempt} in {}s",
                    number_string(round(delay / 1000.0))
                ),
                effects,
            );
            self.reconnect_pending = true;
            self.arm("backoff", delay, effects);
        }
        self.settle(effects);
    }

    fn probe(&mut self, effects: &mut Vec<DevTunnelHostEffect>) {
        if self.phase == Phase::Online && self.options.probe_enabled && self.probe_pending.is_none()
        {
            self.probe_sequence += 1;
            self.probe_pending = Some(self.probe_sequence);
            self.arm("probe", self.options.probe_timeout_ms, effects);
            let mut effect = self.io("probe");
            effect.operation = self.probe_pending;
            effects.push(effect);
        }
    }

    fn schedule_liveness(&self, effects: &mut Vec<DevTunnelHostEffect>) {
        if self.options.probe_enabled {
            self.arm("liveness", self.options.liveness_interval_ms, effects);
        }
    }

    fn teardown(&mut self, effects: &mut Vec<DevTunnelHostEffect>) {
        for timer in ["url", "binding", "liveness", "probe"] {
            self.cancel(timer, effects);
        }
        effects.push(DevTunnelHostEffect::new("kill", self.generation));
        self.phase = Phase::Idle;
        self.probe_pending = None;
    }

    fn cancel(&mut self, timer: &str, effects: &mut Vec<DevTunnelHostEffect>) {
        if timer == "backoff" {
            self.reconnect_pending = false;
        }
        let mut effect = DevTunnelHostEffect::new("cancel", self.generation);
        effect.timer = Some(timer.into());
        effects.push(effect);
    }

    fn arm(&self, timer: &str, delay: f64, effects: &mut Vec<DevTunnelHostEffect>) {
        let mut effect = DevTunnelHostEffect::new("arm", self.generation);
        effect.timer = Some(timer.into());
        effect.delay_ms = Some(delay);
        if timer == "probe" {
            effect.operation = self.probe_pending;
        }
        effects.push(effect);
    }

    fn settle(&self, effects: &mut Vec<DevTunnelHostEffect>) {
        self.settle_generation(self.generation, effects);
    }

    fn settle_generation(&self, generation: u32, effects: &mut Vec<DevTunnelHostEffect>) {
        let mut effect = DevTunnelHostEffect::new("settle", generation);
        effect.state = Some(self.state());
        effects.push(effect);
    }

    fn log(&self, message: String, effects: &mut Vec<DevTunnelHostEffect>) {
        let mut effect = DevTunnelHostEffect::new("log", self.generation);
        effect.message = Some(message);
        effects.push(effect);
    }

    fn emit(
        &mut self,
        status: &str,
        public_url: Option<String>,
        error: Option<DevTunnelHostError>,
        effects: &mut Vec<DevTunnelHostEffect>,
    ) {
        let state = DevTunnelHostState { status: status.into(), public_url, error };
        if state == self.state {
            return;
        }
        self.log(
            format!(
                "[devtunnel] state: {status}{}{}",
                state.public_url.as_ref().map(|url| format!(" {url}")).unwrap_or_default(),
                state
                    .error
                    .as_ref()
                    .map(|error| format!(" ({}: {})", error.category, error.message))
                    .unwrap_or_default(),
            ),
            effects,
        );
        self.state = state;
        let mut effect = DevTunnelHostEffect::new("state", self.generation);
        effect.state = Some(self.state());
        effects.push(effect);
    }

    fn detail(text: &str) -> Option<String> {
        if text.trim().is_empty() {
            None
        } else {
            Some(bounded_detail(text, 2000))
        }
    }

    fn error(category: ErrorCategory, detail: Option<&str>) -> DevTunnelHostError {
        DevTunnelHostError {
            category: category.as_str().into(),
            message: category.default_message().into(),
            detail: detail.and_then(Self::detail),
        }
    }
}
