//! Keeps the MCP sign-ins of Copilot's CLI alive when no Node server runs, as
//! coc's `server/mcp-oauth/mcp-oauth-infrastructure.ts` does: tokens from
//! Microsoft are refreshed before they expire, and older sign-ins to the same
//! server are deleted. The rules are in core's `mcp_oauth::maintenance`.
//!
//! On purpose unlike Node: the settings are read before each pass, so turning it
//! on or off needs no restart, and nothing is touched while the global MCP
//! config can't be read, because that names the Teams server CoC signs in to
//! itself.

use std::future::Future;
use std::path::{Path, PathBuf};
use std::time::Duration;

use coc_native_core::mcp_config::{self, McpSource};
use coc_native_core::mcp_oauth::{
    now_ms, run_maintenance_pass, MaintenancePassOptions, MaintenancePassResult,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;

use super::teams::TEAMS;
use crate::live_config::LiveConfig;

const EVERY: Duration = Duration::from_secs(5 * 60);
/// A token is refreshed when it lasts no longer than this.
const EXPIRES_WITHIN: f64 = 10.0 * 60.0;

/// Look after the sign-ins under `home` for as long as this process runs.
pub async fn keep_fresh(live: LiveConfig, home: PathBuf) {
    let is_on = || live.snapshot().is_some_and(|live| is_on(&live.config));
    regularly(is_on, || async {
        match options(&home) {
            Ok(options) => tell(&run_maintenance_pass(options).await),
            Err(error) => {
                eprintln!("[mcp] cannot refresh Copilot's sign-ins to MCP servers: {error}");
            }
        }
    })
    .await;
}

fn is_on(config: &Js) -> bool {
    let of = config.prop("mcpOauth");
    let yes = Js::Bool(true);
    of.prop("enabled") == yes && of.prop("autoRefresh").prop("enabled") == yes
}

/// Run `pass` now and [`EVERY`] so often, while `is_on`.
async fn regularly<F: Future<Output = ()>>(is_on: impl Fn() -> bool, pass: impl Fn() -> F) {
    loop {
        if is_on() {
            pass().await;
        }
        tokio::time::sleep(EVERY).await;
    }
}

fn options(home: &Path) -> Result<MaintenancePassOptions, String> {
    let folder = home.join(".copilot");
    let config = folder.join("mcp-config.json");
    let config = mcp_config::load_file(&config.to_string_lossy(), McpSource::Global);
    if !config.success {
        return Err(config.error.unwrap_or_else(|| "the MCP config cannot be read".to_owned()));
    }
    let teams = config.servers.iter().filter(|(name, _)| name == TEAMS);
    let urls = teams.filter_map(|(_, config)| config.get("url").and_then(Json::as_str));
    Ok(MaintenancePassOptions {
        cache_dir: folder.join("mcp-oauth-config"),
        skip_server_urls: urls.map(str::to_owned).collect(),
        expiry_window_seconds: EXPIRES_WITHIN,
        now_ms: now_ms(),
    })
}

/// Say in the log what was done, if anything: only how many.
fn tell(done: &MaintenancePassResult) {
    let (removed, of) = (done.dedup.duplicates_removed, &done.refresh);
    if removed + of.succeeded + of.invalidated + of.transient_failures > 0 {
        eprintln!(
            "[mcp] Copilot's sign-ins to MCP servers: {} refreshed, {} no longer valid, {} to try again, {removed} old ones deleted",
            of.succeeded, of.invalidated, of.transient_failures
        );
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use serde_json::json;

    use super::*;

    #[test]
    fn it_needs_both_settings() {
        for (enabled, refresh, on) in
            [(true, true, true), (true, false, false), (false, true, false)]
        {
            let config = json!({ "mcpOauth": { "enabled": enabled, "autoRefresh": { "enabled": refresh } } });
            assert_eq!(is_on(&Js::from_value(&config)), on);
        }
        assert!(!is_on(&Js::obj(vec![])));
    }

    #[tokio::test(start_paused = true)]
    async fn it_starts_at_once_and_follows_the_setting() {
        let started = tokio::time::Instant::now();
        let (looks, passes) = (Cell::new(0), RefCell::new(Vec::new()));
        // Off at the third look.
        let is_on = || looks.replace(looks.get() + 1) != 2;
        let pass = || {
            passes.borrow_mut().push(started.elapsed().as_secs() / 60);
            async {}
        };
        let limit = Duration::from_secs(21 * 60);
        assert!(tokio::time::timeout(limit, regularly(is_on, pass)).await.is_err());
        assert_eq!(*passes.borrow(), [0, 5, 15, 20]);
    }

    /// A sign-in that needs no refresh, so nothing leaves this computer.
    fn sign_in(home: &Path, name: &str, url: &str, expires_in: f64) {
        let folder = home.join(".copilot").join("mcp-oauth-config");
        std::fs::create_dir_all(&folder).unwrap();
        let about = json!({ "serverUrl": url }).to_string();
        std::fs::write(folder.join(format!("{name}.json")), about).unwrap();
        let expires_at = now_ms() / 1000.0 + expires_in;
        let token = json!({ "accessToken": "t", "expiresAt": expires_at }).to_string();
        std::fs::write(folder.join(format!("{name}.tokens.json")), token).unwrap();
    }

    #[tokio::test]
    async fn old_sign_ins_go_but_those_of_the_teams_server_are_left_alone() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let teams = "https://teams.example/tenants/t/mcp";
        for (name, url, expires_in) in [
            ("old", "https://mine.example/mcp", 3_600.0),
            ("new", "https://mine.example/mcp", 7_200.0),
            ("teams-old", teams, 3_600.0),
            ("teams-new", teams, 7_200.0),
        ] {
            sign_in(home, name, url, expires_in);
        }
        let config = home.join(".copilot").join("mcp-config.json");
        std::fs::write(&config, "{ damaged").unwrap();
        assert!(options(home).is_err());

        let servers = json!({ TEAMS: { "type": "http", "url": teams } });
        std::fs::write(&config, json!({ "mcpServers": servers }).to_string()).unwrap();
        let done = run_maintenance_pass(options(home).unwrap()).await;
        assert_eq!((done.dedup.duplicates_removed, done.refresh.attempted), (1, 0));
        let folder = home.join(".copilot").join("mcp-oauth-config");
        let is_there = |name: &str| folder.join(format!("{name}.tokens.json")).exists();
        assert_eq!(
            ["old", "new", "teams-old", "teams-new"].map(is_there),
            [false, true, true, true]
        );
        // No MCP config at all is fine too.
        std::fs::remove_file(&config).unwrap();
        assert!(options(home).unwrap().skip_server_urls.is_empty());
    }
}
