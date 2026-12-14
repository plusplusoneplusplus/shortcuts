//! The `desktop-devtunnel.json` preference: `tunnelId`, `enabled`, `version`
//! and the optional cached `publicUrl`, under the shared data dir.
//!
//! Parsing rejects a truncated or hand-edited file instead of partly honouring
//! it; `publicUrl` is a derived cache, so a bad one is dropped, never an error.
//! [`format_config`] writes exactly what `JSON.stringify(config, null, 2)`
//! plus a newline wrote. Reading, writing and the atomic rename stay with the
//! caller, whose filesystem seams the host app injects.

use super::js::{is_integer, js_trim, regex};
use super::url::canonical_public_url;
use crate::transcripts::json::{write_js_number, write_js_string, Json};

/// The on-disk schema version.
pub const VERSION: f64 = 1.0;
/// The preference file name under the data dir.
pub const FILENAME: &str = "desktop-devtunnel.json";

/// The persisted, machine-global Dev Tunnel preference.
#[derive(Clone, Debug, PartialEq)]
pub struct DevTunnelConfig {
    pub tunnel_id: String,
    pub enabled: bool,
    pub version: f64,
    pub public_url: Option<String>,
}

/// A malformed `desktop-devtunnel.json`; the message names the problem.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl std::fmt::Display for ConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

fn slug(text: &str) -> String {
    let lowered = js_trim(text).to_lowercase();
    let dashed = regex("[^a-z0-9-]+", "").replace_all(&lowered, "-");
    let edges = regex("^-+|-+$", "");
    edges.replace_all(&dashed, "")
}

/// `<computer-name>-<suffix>`: the leading host label, lowercased and reduced
/// to `[a-z0-9-]` (`desktop` when nothing is left). `suffix` defaults to
/// `coc`; CoCContainer passes `coccontainer`.
pub fn default_tunnel_id(computer_name: &str, suffix: Option<&str>) -> String {
    let base = slug(computer_name.split('.').next().unwrap_or_default());
    let suffix = slug(suffix.filter(|s| !s.is_empty()).unwrap_or("coc"));
    format!(
        "{}-{}",
        if base.is_empty() { "desktop" } else { &base },
        if suffix.is_empty() { "coc" } else { &suffix }
    )
}

/// The feature-off config for a machine with no saved preference.
pub fn default_config(computer_name: &str, suffix: Option<&str>) -> DevTunnelConfig {
    DevTunnelConfig {
        tunnel_id: default_tunnel_id(computer_name, suffix),
        enabled: false,
        version: VERSION,
        public_url: None,
    }
}

/// Validate a parsed value (`parseDevTunnelConfig`).
pub fn parse_config_value(raw: &Json) -> Result<DevTunnelConfig, ConfigError> {
    let error = |what: &str| Err(ConfigError(format!("{FILENAME} {what}")));
    if !matches!(raw, Json::Obj(_) | Json::Arr(_)) {
        return error("is not a JSON object");
    }
    let tunnel_id = match raw.get("tunnelId") {
        Some(Json::Str(id)) if !js_trim(id).is_empty() => js_trim(id).to_owned(),
        _ => return error("is missing a valid \"tunnelId\""),
    };
    let enabled = match raw.get("enabled") {
        Some(Json::Bool(flag)) => *flag,
        _ => return error("is missing a valid \"enabled\" flag"),
    };
    let version = match raw.get("version") {
        Some(Json::Num(version)) if is_integer(*version) && *version >= 1.0 => *version,
        _ => return error("has an invalid \"version\""),
    };
    let public_url = raw.get("publicUrl").and_then(Json::as_str).and_then(canonical_public_url);
    Ok(DevTunnelConfig { tunnel_id, enabled, version, public_url })
}

/// Parse the file's text: invalid JSON and invalid fields are both errors.
pub fn parse_config_text(text: &str) -> Result<DevTunnelConfig, ConfigError> {
    let parsed = Json::parse(text)
        .ok_or_else(|| ConfigError(format!("{FILENAME} contains invalid JSON")))?;
    parse_config_value(&parsed)
}

/// The file's bytes: `JSON.stringify(config, null, 2) + "\n"`.
pub fn format_config(config: &DevTunnelConfig) -> String {
    let mut out = String::from("{\n  \"tunnelId\": ");
    write_js_string(&mut out, &config.tunnel_id);
    out.push_str(",\n  \"enabled\": ");
    out.push_str(if config.enabled { "true" } else { "false" });
    out.push_str(",\n  \"version\": ");
    write_js_number(&mut out, config.version);
    if let Some(url) = &config.public_url {
        out.push_str(",\n  \"publicUrl\": ");
        write_js_string(&mut out, url);
    }
    out.push_str("\n}\n");
    out
}
