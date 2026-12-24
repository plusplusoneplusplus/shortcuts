//! `teams-messaging.json`: which Teams channel the bridge uses. Node's
//! `messaging/teams-messaging-manager.ts` reads and writes the same file.

use std::path::Path;

use coc_native_core::messaging::files::replace_file;
use serde::Serialize;
use serde_json::Value;

const REGIONS: [&str; 3] = ["amer", "emea", "apac"];

/// The saved fields, in the order they are written.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
    pub enabled: bool,
    pub bot_name: String,
    pub team_name: String,
    pub channel_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    pub outbound_backend: &'static str,
    pub enable_trouter: bool,
    pub ic3_region: Option<&'static str>,
}

/// The settings, and what is wrong with the file.
pub struct Read {
    pub settings: Settings,
    /// The saved backend is none we have: nothing connects until one is set.
    pub invalid_backend: bool,
    pub error: Option<String>,
    /// The file can't be read at all.
    pub unreadable: bool,
}

/// What a change does to the connection.
#[derive(Debug, Default, PartialEq)]
pub struct Change {
    /// The connection was made with a setting that changes.
    pub disconnects: bool,
    /// Another account, team or channel: the saved ids are no longer theirs.
    pub forgets_channel: bool,
}

/// The channel each machine gets unless another is named.
fn default_channel_name(hostname: &str) -> String {
    let parts =
        hostname.split(|c: char| !c.is_ascii_alphanumeric()).filter(|part| !part.is_empty());
    let name: String = parts.collect::<Vec<_>>().join("-").chars().take(46).collect();
    let name = name.trim_end_matches('-');
    format!("CoC-{}", if name.is_empty() { "Machine" } else { name })
}

pub fn region(name: &Value) -> Option<&'static str> {
    REGIONS.into_iter().find(|region| name == region)
}

fn is_guid(text: &str) -> bool {
    text.len() == 36 && uuid::Uuid::try_parse(text).is_ok()
}

impl Settings {
    fn defaults(channel_name: String) -> Self {
        Self {
            tenant_id: None,
            client_id: None,
            enabled: false,
            bot_name: "CoC".into(),
            team_name: "Coc".into(),
            channel_name,
            team_id: None,
            channel_id: None,
            outbound_backend: "graph",
            enable_trouter: false,
            ic3_region: None,
        }
    }

    pub fn read(file: &Path, hostname: &str) -> Read {
        let read =
            |settings| Read { settings, invalid_backend: false, error: None, unreadable: false };
        let mut settings = Self::defaults("Coc-General".into());
        let saved = match std::fs::read_to_string(file) {
            Ok(text) => serde_json::from_str::<Value>(&text).map_err(|error| error.to_string()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return read(Self::defaults(default_channel_name(hostname)));
            }
            Err(error) => Err(error.to_string()),
        };
        let saved = match saved {
            Ok(saved) => saved,
            Err(error) => {
                let error = Some(format!("Cannot read Teams settings: {error}"));
                return Read { error, unreadable: true, ..read(settings) };
            }
        };
        let text = |name: &str| saved[name].as_str().map(str::to_owned);
        let filled = |name: &str| text(name).filter(|text| !text.is_empty());
        settings.tenant_id = filled("tenantId");
        settings.client_id = filled("clientId");
        settings.team_id = filled("teamId");
        settings.channel_id = filled("channelId");
        settings.enabled = saved["enabled"] == true;
        settings.enable_trouter = saved["enableTrouter"] == true;
        settings.bot_name = text("botName").unwrap_or(settings.bot_name);
        settings.team_name = text("teamName").unwrap_or(settings.team_name);
        settings.channel_name = text("channelName").unwrap_or(settings.channel_name);
        settings.ic3_region = region(&saved["ic3Region"]);
        let mut read = read(settings);
        let backend = saved.get("outboundBackend");
        if backend.is_some_and(|backend| backend != "graph") {
            read.invalid_backend = true;
            read.error = Some(INVALID_BACKEND.into());
        }
        if !saved["ic3Region"].is_null() && read.settings.ic3_region.is_none() {
            let error =
                "Invalid saved IC3 region; configure Teams connection settings and reconnect";
            read.error = Some(error.into());
        }
        read
    }

    pub fn save(&self, file: &Path) -> Result<(), String> {
        let text = serde_json::to_string_pretty(self).expect("settings are JSON");
        replace_file(&file.to_string_lossy(), &text)
    }

    /// Why `patch` can't be saved, or what saving it changes.
    pub fn check(&self, patch: &Value, invalid_backend: bool) -> Result<Change, String> {
        let given = |name: &str| patch.get(name);
        for name in ["tenantId", "clientId"] {
            let valid =
                |value: &Value| value.as_str().is_some_and(|id| id.is_empty() || is_guid(id));
            if given(name).is_some_and(|value| !valid(value)) {
                return Err(format!("{name} must be a GUID"));
            }
        }
        let backend = given("outboundBackend");
        if invalid_backend && backend.is_none() {
            return Err("Configure a valid outboundBackend before updating Teams settings".into());
        }
        if backend.is_some_and(|backend| backend != "graph") {
            return Err("outboundBackend must be graph".into());
        }
        let trouter = given("enableTrouter");
        if trouter.is_some_and(|trouter| !trouter.is_boolean()) {
            return Err("enableTrouter must be a boolean".into());
        }
        let new_region = given("ic3Region");
        if new_region.is_some_and(|name| !name.is_null() && region(name).is_none()) {
            return Err("IC3 region must be amer, emea, apac, or null (unconfigured)".into());
        }
        let other = |name: &str, old: &Option<String>| {
            given(name).is_some_and(|new| new.as_str() != Some(old.as_deref().unwrap_or_default()))
        };
        let account = other("tenantId", &self.tenant_id) || other("clientId", &self.client_id);
        let forgets_channel =
            account || given("teamName").is_some() || given("channelName").is_some();
        let disconnects = forgets_channel
            || given("enabled").is_some_and(|enabled| enabled == false)
            || given("botName").is_some()
            || (invalid_backend && backend.is_some())
            || new_region.is_some_and(|name| region(name) != self.ic3_region)
            || trouter.is_some_and(|trouter| *trouter != self.enable_trouter);
        Ok(Change { disconnects, forgets_channel })
    }

    /// Takes over a checked patch.
    pub fn apply(&mut self, patch: &Value, change: &Change) {
        if change.forgets_channel {
            (self.team_id, self.channel_id) = (None, None);
        }
        for (name, id) in [("tenantId", &mut self.tenant_id), ("clientId", &mut self.client_id)] {
            if let Some(new) = patch.get(name).and_then(Value::as_str) {
                *id = Some(new.to_owned()).filter(|new| !new.is_empty());
            }
        }
        let names = [
            ("botName", &mut self.bot_name),
            ("teamName", &mut self.team_name),
            ("channelName", &mut self.channel_name),
        ];
        for (name, text) in names {
            if let Some(new) = patch.get(name).and_then(Value::as_str) {
                *text = new.to_owned();
            }
        }
        self.enabled = patch["enabled"].as_bool().unwrap_or(self.enabled);
        self.enable_trouter = patch["enableTrouter"].as_bool().unwrap_or(self.enable_trouter);
        if let Some(name) = patch.get("ic3Region") {
            self.ic3_region = region(name);
        }
    }
}

pub const INVALID_BACKEND: &str =
    "Invalid saved outbound backend; configure Teams connection settings and reconnect";

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_machine_gets_a_channel_of_its_own() {
        let long = "a".repeat(45) + ".local";
        let cases = [
            ("my-mac.local", "CoC-my-mac-local"),
            ("  _host_ ", "CoC-host"),
            ("...", "CoC-Machine"),
            (&long, &format!("CoC-{}", "a".repeat(45))),
        ];
        for (hostname, name) in cases {
            assert_eq!(default_channel_name(hostname), name);
        }
    }

    #[test]
    fn a_change_that_the_connection_was_made_with_ends_it() {
        let tenant = "11111111-1111-4111-8111-111111111111";
        let mut settings = Settings::defaults("General".into());
        settings.tenant_id = Some(tenant.into());
        settings.team_id = Some("team".into());
        let check = |patch: Value| settings.check(&patch, false).unwrap();
        let kept = Change::default();
        for patch in [
            json!({ "enabled": true }),
            json!({ "tenantId": tenant, "clientId": "" }),
            json!({ "enableTrouter": false, "ic3Region": null, "outboundBackend": "graph" }),
        ] {
            assert_eq!(check(patch), kept);
        }
        for patch in [
            json!({ "enabled": false }),
            json!({ "botName": "CoC" }),
            json!({ "ic3Region": "emea" }),
            json!({ "enableTrouter": true }),
        ] {
            assert_eq!(check(patch), Change { disconnects: true, forgets_channel: false });
        }
        for patch in [json!({ "tenantId": "" }), json!({ "teamName": "Coc" })] {
            assert_eq!(check(patch), Change { disconnects: true, forgets_channel: true });
        }
        let patch = json!({ "tenantId": "", "teamName": "Other", "ic3Region": "apac" });
        let change = check(patch.clone());
        settings.apply(&patch, &change);
        assert_eq!((&settings.tenant_id, &settings.team_id), (&None, &None));
        assert_eq!((&*settings.team_name, settings.ic3_region), ("Other", Some("apac")));
    }
}
