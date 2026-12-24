//! The iPhone Simulator that shows an app whose command names `{simulator}`.
//! It belongs to CoC and is kept, switched off, for the next app: a Mac has
//! room for one at a time. `serve-sim` then serves its screen as a web page on
//! the app's port, so that the rest is as for any other app.

use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::child_process::spawn_error_message;
use coc_native_core::ralph::json::Js;
use tokio::process::Command;
use tokio::sync::{Mutex, OwnedMutexGuard};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

/// Stands for the simulator's id in a command.
pub const PLACEHOLDER: &str = "{simulator}";
const NAME: &str = "CoC Preview";
/// A first boot takes minutes on a busy Mac.
const BOOT_LIMIT: Duration = Duration::from_secs(10 * 60);
/// The agent is told the same one (`app_preview` in `definitions.json`).
const VIEWER: &str = "npx --yes serve-sim@0.1.50";

/// The Mac's one place for a simulator.
pub struct Simulators {
    /// Runs Apple's tools; `None` where there are none.
    xcrun: Option<String>,
    place: Arc<Mutex<()>>,
}

impl Default for Simulators {
    fn default() -> Self {
        let xcrun = cfg!(target_os = "macos").then(|| "xcrun".to_owned());
        Self { xcrun, place: Arc::default() }
    }
}

/// The running simulator of an app.
#[derive(Debug)]
pub struct Simulator {
    xcrun: String,
    udid: String,
    _place: OwnedMutexGuard<()>,
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

async fn simctl(xcrun: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new(xcrun);
    command.arg("simctl").args(args).stdin(Stdio::null()).kill_on_drop(true);
    let ran = command.output().await.map_err(|error| spawn_error_message(xcrun, &error))?;
    if !ran.status.success() {
        let said = String::from_utf8_lossy(&ran.stderr);
        return Err(format!("simctl {} failed: {}", args[0], said.trim()));
    }
    Ok(String::from_utf8_lossy(&ran.stdout).trim().to_owned())
}

async fn listed(xcrun: &str, what: &str) -> Result<Js, String> {
    let text = simctl(xcrun, &["list", what, "--json"]).await?;
    let all = Js::parse(&text).ok_or("simctl did not answer JSON")?;
    Ok(all.prop(what))
}

/// The newest "iPhone N Pro" that the newest installed iOS runs, and that iOS.
fn newest_phone(runtimes: &Js) -> Option<(String, String)> {
    let version = |runtime: &Js| -> Vec<u32> {
        let version = runtime.prop("version").js_string();
        version.split('.').map(|part| part.parse().unwrap_or(0)).collect()
    };
    let number = |phone: &Js| -> Option<u32> {
        phone.prop("name").js_string().strip_prefix("iPhone ")?.strip_suffix(" Pro")?.parse().ok()
    };
    let ios = items(runtimes)
        .iter()
        .filter(|runtime| runtime.prop("platform").js_string() == "iOS")
        .filter(|runtime| runtime.prop("isAvailable").truthy())
        .max_by_key(|runtime| version(runtime))?;
    let phones = ios.prop("supportedDeviceTypes");
    let phone = items(&phones)
        .iter()
        .filter(|phone| number(phone).is_some())
        .max_by_key(|phone| number(phone))?;
    let id = |of: &Js| of.prop("identifier").js_string();
    Some((id(phone), id(ios)))
}

impl Simulators {
    /// Starts CoC's simulator, or takes it over when it still runs. `None`
    /// once `stop` fires.
    pub async fn start(&self, stop: &CancellationToken) -> Result<Option<Simulator>, String> {
        let xcrun = self.xcrun.clone();
        let xcrun = xcrun.ok_or("An iPhone Simulator runs only on a Mac with Xcode")?;
        let place = Arc::clone(&self.place).try_lock_owned().map_err(|_| {
            "Another thread's app is in the iPhone Simulator. Stop it first; it also stops once \
             nobody watches it"
        })?;
        let mut own = None;
        for (_, devices) in listed(&xcrun, "devices").await?.spread_entries() {
            for device in items(&devices) {
                let name = device.prop("name").js_string();
                if name == NAME && device.prop("isAvailable").truthy() {
                    own = Some(device.prop("udid").js_string());
                } else if device.prop("state").js_string() != "Shutdown" {
                    return Err(format!(
                        "An iPhone Simulator already runs on this Mac: {name}. There is room for \
                         one at a time"
                    ));
                }
            }
        }
        let udid = match own {
            Some(udid) => udid,
            None => {
                let (phone, ios) = newest_phone(&listed(&xcrun, "runtimes").await?).ok_or(
                    "Xcode has no iOS simulator installed (Xcode > Settings > Components)",
                )?;
                simctl(&xcrun, &["create", NAME, &phone, &ios]).await?
            }
        };
        let simulator = Simulator { xcrun, udid, _place: place };
        // Boots it, and waits until it is ready.
        let boot = ["bootstatus", &simulator.udid, "-b"];
        let ready = tokio::select! {
            ready = timeout(BOOT_LIMIT, simctl(&simulator.xcrun, &boot)) => match ready {
                Ok(ready) => ready.map(|_| true),
                Err(_) => Err("The iPhone Simulator did not start within 10 minutes".into()),
            },
            () = stop.cancelled() => Ok(false),
        };
        if ready != Ok(true) {
            simulator.shut_down().await;
            return ready.map(|_| None);
        }
        Ok(Some(simulator))
    }
}

impl Simulator {
    /// `command`, and then what serves the screen on `{port}`.
    pub fn command(&self, command: &str) -> String {
        let command = command.replace(PLACEHOLDER, &self.udid);
        format!("({command}\n) && exec {VIEWER} --port {{port}} --panes none --fit {}", self.udid)
    }

    pub fn udid(&self) -> &str {
        &self.udid
    }

    pub async fn shut_down(self) {
        if let Err(error) = simctl(&self.xcrun, &["shutdown", &self.udid]).await {
            eprintln!("[coc-server] {error}");
        }
    }
}

#[cfg(all(test, unix))]
pub(super) mod tests {
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    use super::*;

    /// Apple's tools as far as they are used, with their state in a folder.
    const XCRUN: &str = r#"#!/bin/sh
cd "$(dirname "$0")"
shift
echo "$*" >> said
case "$1 $2" in
    "list devices") cat devices.json ;;
    "list runtimes") cat runtimes.json ;;
    "create "*)
        echo '{"devices":{"26":[{"name":"CoC Preview","udid":"OWN","state":"Shutdown","isAvailable":true}]}}' > devices.json
        echo OWN ;;
    "bootstatus "*) [ ! -e slow ] || exec sleep 60; [ ! -e broken ] || { echo no room >&2; exit 1; } ;;
esac
"#;

    pub fn mac(folder: &Path) -> Simulators {
        let xcrun = folder.join("xcrun");
        std::fs::write(&xcrun, XCRUN).unwrap();
        std::fs::set_permissions(&xcrun, std::fs::Permissions::from_mode(0o755)).unwrap();
        devices(folder, r#"{"devices":{}}"#);
        let runtimes = r#"{"runtimes":[
            {"platform":"iOS","version":"26.0.1","isAvailable":true,"identifier":"ios-26","supportedDeviceTypes":[
                {"name":"iPhone 17 Pro","identifier":"17-pro"},{"name":"iPhone 9 Pro","identifier":"9-pro"},
                {"name":"iPhone 17 Pro Max","identifier":"17-max"},{"name":"iPad Pro","identifier":"ipad"}]},
            {"platform":"iOS","version":"9.3","isAvailable":true,"identifier":"ios-9","supportedDeviceTypes":[]},
            {"platform":"iOS","version":"27.0","isAvailable":false,"identifier":"ios-27","supportedDeviceTypes":[]},
            {"platform":"watchOS","version":"28","isAvailable":true,"identifier":"watch","supportedDeviceTypes":[]}]}"#;
        std::fs::write(folder.join("runtimes.json"), runtimes).unwrap();
        Simulators { xcrun: Some(xcrun.to_string_lossy().into_owned()), place: Arc::default() }
    }

    fn devices(folder: &Path, json: &str) {
        std::fs::write(folder.join("devices.json"), json).unwrap();
    }

    /// What Apple's tools were asked since the last time.
    pub fn asked(folder: &Path) -> Vec<String> {
        let said = std::fs::read_to_string(folder.join("said")).unwrap_or_default();
        let _ = std::fs::remove_file(folder.join("said"));
        said.lines().map(str::to_owned).collect()
    }

    #[tokio::test]
    async fn one_app_at_a_time_gets_coc_s_own_simulator() {
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path();
        let (mac, stop) = (mac(folder), CancellationToken::new());
        let simulator = mac.start(&stop).await.unwrap().unwrap();
        let first = [
            "list devices --json",
            "list runtimes --json",
            "create CoC Preview 17-pro ios-26",
            "bootstatus OWN -b",
        ];
        assert_eq!(asked(folder), first);
        assert_eq!(
            simulator.command("build {simulator}; run # it"),
            "(build OWN; run # it\n) && exec npx --yes serve-sim@0.1.50 --port {port} --panes none --fit OWN"
        );
        assert!(mac.start(&stop).await.unwrap_err().starts_with("Another thread's app"));
        simulator.shut_down().await;
        assert_eq!(asked(folder), ["shutdown OWN"]);
        // The same one again.
        mac.start(&stop).await.unwrap().unwrap();
        assert_eq!(asked(folder), ["list devices --json", "bootstatus OWN -b"]);
    }

    #[tokio::test]
    async fn a_mac_with_another_simulator_running_gets_no_second() {
        let folder = tempfile::tempdir().unwrap();
        let (mac, stop) = (mac(folder.path()), CancellationToken::new());
        devices(
            folder.path(),
            r#"{"devices":{"26":[{"name":"iPhone 17","udid":"A","state":"Booted","isAvailable":true}]}}"#,
        );
        assert!(mac
            .start(&stop)
            .await
            .unwrap_err()
            .contains("already runs on this Mac: iPhone 17."));
        assert_eq!(asked(folder.path()), ["list devices --json"]);
        let none = Simulators { xcrun: None, place: Arc::default() };
        assert!(none.start(&stop).await.unwrap_err().contains("only on a Mac"));
    }

    #[tokio::test]
    async fn one_that_does_not_start_is_shut_down() {
        let folder = tempfile::tempdir().unwrap();
        let (mac, stop) = (mac(folder.path()), CancellationToken::new());
        std::fs::write(folder.path().join("broken"), "").unwrap();
        assert_eq!(mac.start(&stop).await.unwrap_err(), "simctl bootstatus failed: no room");
        assert_eq!(asked(folder.path()).last().unwrap(), "shutdown OWN");
        std::fs::write(folder.path().join("slow"), "").unwrap();
        let cancel = async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            stop.cancel();
        };
        let (started, ()) = tokio::join!(mac.start(&stop), cancel);
        assert!(started.unwrap().is_none());
        assert_eq!(asked(folder.path()).last().unwrap(), "shutdown OWN");
    }
}
