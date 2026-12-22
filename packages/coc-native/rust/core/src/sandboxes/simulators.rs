//! Best-effort cleanup of the iOS simulators a sandbox thread made for itself.
//!
//! A thread names its simulators with its sandbox id, whole or shortened ("CoC
//! Image Paging sb5ab8ba6" for sandbox `sb5ab8ba6…`), so when the sandbox
//! closes, the simulators whose name carries that id are shut down and
//! deleted. Nothing else is touched.
//!
//! Host operations: `command(program, args)` runs a command and answers its
//! output; `log(message, details)`.

use crate::llm_tools::{is, items, Host, ToolError, ToolResult};
use crate::ralph::json::Js;

/// Shortest id prefix that counts as the sandbox's: `sb` and 7 hex digits,
/// like a short commit sha.
const MIN_ID_PREFIX: usize = 9;

/// Whether a simulator name carries `sandbox_id`, whole or as a word that is
/// a long enough prefix of it.
pub fn belongs(name: &str, sandbox_id: &str) -> bool {
    let (name, id) = (name.to_lowercase(), sandbox_id.to_lowercase());
    if id.len() < MIN_ID_PREFIX {
        return false;
    }
    name.contains(&id)
        || name
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| word.len() >= MIN_ID_PREFIX && id.starts_with(word))
}

async fn simctl(host: &impl Host, args: &[&str]) -> ToolResult {
    let args = std::iter::once("simctl").chain(args.iter().copied()).map(Js::str).collect();
    host.call("command", vec![Js::str("xcrun"), Js::Arr(args)]).await
}

async fn devices(host: &impl Host) -> Result<Vec<Js>, ToolError> {
    let listed = simctl(host, &["list", "devices", "--json"]).await?.js_string();
    let listed = Js::parse(&listed).ok_or_else(|| ToolError::new("simctl did not answer JSON"))?;
    let runtimes = listed.prop("devices").spread_entries();
    Ok(runtimes.iter().flat_map(|(_, devices)| items(devices).to_vec()).collect())
}

/// Shuts down and deletes the simulators named with `sandboxId` and answers
/// their names. macOS only; a command that fails is logged, never raised.
pub async fn cleanup(args: &Js, host: &impl Host) -> ToolResult {
    if !is(&args.prop("platform"), "darwin") {
        return Ok(Js::Arr(vec![]));
    }
    let id = args.prop("sandboxId");
    let log = |message: &str, details: Vec<(&str, Js)>| {
        let mut entry = Js::obj(vec![("sandboxId", id.clone())]);
        for (key, value) in details {
            entry.set(key, value);
        }
        vec![Js::Str(format!("Sandbox simulator cleanup: {message}")), entry]
    };
    let devices = match devices(host).await {
        Ok(devices) => devices,
        Err(error) => {
            // No Xcode, or simctl failed: nothing to clean up here.
            let error = vec![("error", Js::Str(error.message))];
            host.call("log", log("could not list simulators", error)).await?;
            return Ok(Js::Arr(vec![]));
        }
    };
    let mut deleted = Vec::new();
    for device in devices {
        let (name, udid) = (device.prop("name"), device.prop("udid"));
        if !udid.truthy() || !name.truthy() || !belongs(&name.js_string(), &id.js_string()) {
            continue;
        }
        let udid_text = udid.js_string();
        if !is(&device.prop("state"), "Shutdown") {
            // One that is already off, or fails to stop, is deleted all the same.
            let _ = simctl(host, &["shutdown", &udid_text]).await;
        }
        let mut details = vec![("name", name.clone()), ("udid", udid)];
        match simctl(host, &["delete", &udid_text]).await {
            Ok(_) => {
                deleted.push(name);
                host.call("log", log("deleted simulator", details)).await?;
            }
            Err(error) => {
                details.push(("error", Js::Str(error.message)));
                host.call("log", log("could not delete simulator", details)).await?;
            }
        }
    }
    Ok(Js::Arr(deleted))
}
