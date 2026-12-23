//! What is known about each remote server's connection: the last health
//! answer, the probe whose answer still counts, and Dev Tunnels that look
//! connected but no longer reach the remote.

use std::collections::{HashMap, HashSet};

use super::{set, text, text_of};
use crate::devtunnel::js::string_to_number;
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;
use crate::repo_groups::values::date_parse;

/// Failed probes in a row through a Dev Tunnel the connector still calls
/// online before it is reconnected. `devtunnel connect` can stay alive after
/// sleep, a network change or a re-host while its forward reaches nothing.
pub const STALE_TUNNEL_HEALTH_MISSES: u32 = 2;

/// `{ target, now, error?, server? }`: a health record from what the remote
/// answered to `GetServer` (Connect JSON), or why it did not.
pub(super) fn health_report(op: &Js) -> Js {
    let (target, now) = (op.prop("target"), op.prop("now"));
    let base_url = set(target.prop("baseUrl"));
    let error = if base_url == Js::Undef {
        let last = target.prop("lastError");
        if last.is_nullish() {
            Js::str("No effective endpoint is available")
        } else {
            last
        }
    } else {
        op.prop("error")
    };
    let online = error == Js::Undef;
    let mut fields = vec![
        ("serverId", target.prop("serverId")),
        ("kind", target.prop("kind")),
        ("status", Js::str(if online { "online" } else { "offline" })),
        ("effectiveUrl", base_url),
        ("tunnelId", target.prop("tunnelId")),
        ("localPort", target.prop("localPort")),
        ("publicUrl", target.prop("publicUrl")),
        ("lastChecked", now.clone()),
        ("error", error),
    ];
    if online {
        let server = op.prop("server");
        let named = |key: &str| {
            text_of(&server.prop(key))
                .filter(|text| !js_trim(text).is_empty())
                .map_or(Js::Undef, Js::Str)
        };
        let started = text_of(&server.prop("startedAt")).map_or(f64::NAN, |at| date_parse(&at));
        let uptime = ((now.to_number() - started) / 1000.0).floor().max(0.0);
        let chats = match server.prop("chatCount") {
            Js::Undef | Js::Null => 0.0,
            Js::Str(count) => string_to_number(&count),
            count => count.to_number(),
        };
        let finite = |n: f64, known: bool| if known { Js::Num(n) } else { Js::Undef };
        fields.extend([
            ("serverIdentity", named("identity")),
            ("version", named("version")),
            ("commit", named("commit")),
            ("serverName", named("name")),
            ("uptime", finite(uptime, started.is_finite())),
            ("processCount", finite(chats, chats.is_finite())),
        ]);
    }
    Js::obj(fields)
}

/// The state behind the server list, by server id.
#[derive(Default)]
pub struct RemoteServerRuntime {
    health: HashMap<String, Js>,
    /// The newest probe of each server; an older one's answer is dropped.
    probes: HashMap<String, u64>,
    last_probe: u64,
    in_flight: HashSet<String>,
    /// When listing last started a probe.
    listed_at: HashMap<String, f64>,
    /// Failed probes in a row, by tunnel id.
    stale: HashMap<String, u32>,
}

impl RemoteServerRuntime {
    /// A server's runtime from its record and its connector's `state`
    /// (`undefined` when it never connected).
    pub fn runtime(&self, server: &Js, state: &Js) -> Js {
        let id = text(server, "id");
        let health = self.health.get(&id).cloned().unwrap_or(Js::Undef);
        let kind = text(server, "kind");
        let url = if kind == "url" { server.prop("url") } else { state.prop("effectiveUrl") };
        // An answer from an earlier endpoint says nothing about this one.
        let same_endpoint = url.truthy() && health.prop("effectiveUrl") == url;
        let online_here = same_endpoint && health.prop("status") == Js::str("online");
        let stale = url.truthy() && health != Js::Undef && !same_endpoint;
        // Online, the server is what it answers now. Offline (or never probed
        // since a restart here), it is still the one it last answered as, so
        // calls to it wait on the event channel rather than being refused. An
        // answer from another endpoint counts for neither until it is probed.
        let identity = if online_here {
            health.prop("serverIdentity")
        } else if stale {
            Js::Undef
        } else {
            server.prop("knownIdentity")
        };
        let mut fields = vec![
            ("serverId", server.prop("id")),
            ("kind", server.prop("kind")),
            ("serverIdentity", identity),
            ("effectiveUrl", url),
        ];
        if kind == "url" {
            let online = health.prop("status") == Js::str("online");
            let status = match &health {
                Js::Undef => "idle",
                _ if online => "online",
                _ => "offline",
            };
            fields.extend([
                ("status", Js::str(status)),
                ("lastChecked", health.prop("lastChecked")),
                ("lastError", if online { Js::Undef } else { health.prop("error") }),
            ]);
            return Js::obj(fields);
        }
        let status = state.prop("status");
        fields.push(("status", if status.is_nullish() { Js::str("idle") } else { status }));
        if kind == "ssh" {
            fields.push(("localPort", server.prop("localPort")));
        } else {
            fields.extend([
                ("tunnelId", server.prop("tunnelId")),
                ("localPort", state.prop("port")),
                ("publicUrl", state.prop("publicUrl")),
            ]);
        }
        fields.extend([
            ("lastChecked", state.prop("lastChecked")),
            ("lastError", state.prop("lastError")),
        ]);
        Js::obj(fields)
    }

    /// Starts a probe, which revokes any probe before it.
    pub fn begin_probe(&mut self, id: &str) -> u64 {
        self.last_probe += 1;
        self.probes.insert(id.to_owned(), self.last_probe);
        self.last_probe
    }

    /// Whether the probe's answer still counts: no newer probe started, and
    /// the server was not changed or removed.
    pub fn is_current(&self, id: &str, probe: u64) -> bool {
        self.probes.get(id) == Some(&probe)
    }

    /// Ends the current probe, keeping its answer when there is one.
    pub fn end_probe(&mut self, id: &str, health: Option<Js>) {
        self.probes.remove(id);
        if let Some(health) = health {
            self.health.insert(id.to_owned(), health);
        }
    }

    /// Whether listing should probe this server now: at most once per
    /// `fresh_ms`, since the list is read on every thread lookup. Marks it
    /// started; [`Self::listed_probe_done`] ends it.
    pub fn claim_listed_probe(&mut self, id: &str, now: f64, fresh_ms: f64) -> bool {
        let recent = self.listed_at.get(id).is_some_and(|at| now - at < fresh_ms);
        if recent || self.in_flight.contains(id) {
            return false;
        }
        self.listed_at.insert(id.to_owned(), now);
        self.in_flight.insert(id.to_owned());
        true
    }

    pub fn listed_probe_done(&mut self, id: &str) {
        self.in_flight.remove(id);
    }

    /// Notes a probe through a Dev Tunnel; true when the tunnel should be
    /// reconnected.
    pub fn tunnel_probed(&mut self, tunnel_id: &str, healthy: bool, connected: bool) -> bool {
        if healthy || !connected {
            self.stale.remove(tunnel_id);
            return false;
        }
        let misses = self.stale.entry(tunnel_id.to_owned()).or_default();
        *misses += 1;
        let stale = *misses >= STALE_TUNNEL_HEALTH_MISSES;
        if stale {
            self.stale.remove(tunnel_id);
        }
        stale
    }

    /// Forgets a server that was changed or removed.
    pub fn forget(&mut self, id: &str) {
        self.listed_at.remove(id);
        self.probes.remove(id);
        self.health.remove(id);
    }
}
