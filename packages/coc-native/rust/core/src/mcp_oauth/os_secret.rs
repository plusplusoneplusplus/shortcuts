//! One generic password from the OS credential store.
//!
//! - macOS: `/usr/bin/security find-generic-password -s <service> -a <account> -w`.
//!   Claude Code writes its Keychain item with `security`, whose ACL trusts the
//!   `apple-tool:` partition. Reading through the Security framework from the
//!   Node process would show an access prompt for every item, so the lookup
//!   stays a `security` child, as it was in TypeScript and as auth-sdk's
//!   Claude reader does.
//! - Linux: the Secret Service over D-Bus (`dbus-secret-service`, auth-sdk's
//!   choice), searching the attributes `service` and `username` exactly as
//!   `secret-tool lookup service <service> username <account>` did. That is
//!   what the `keyring` crate writes, plus its optional `target`. Locked
//!   items are skipped rather than prompting.
//! - Windows and anything else: no secret, as before.
//!
//! Any failure — no tool, no session bus, no Secret Service, nothing stored,
//! a timeout — reads as "no secret". Values are trimmed and decoded with
//! [`decode_keychain_value`], as the TypeScript did on both platforms.

#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::time::Duration;

use crate::transcripts::js_trim;

/// Every lookup gives up after this long, like the old `execFileSync` timeout.
#[cfg(any(target_os = "macos", target_os = "linux"))]
const TIMEOUT: Duration = Duration::from_secs(5);

/// The secret stored under `service` / `account`, or `None`.
pub fn read_os_secret(service: &str, account: &str) -> Option<String> {
    let raw = read_raw(service, account)?;
    let trimmed = js_trim(&raw);
    (!trimmed.is_empty()).then(|| decode_keychain_value(trimmed))
}

/// `security -w` prints binary-safe values (written with `-X`) as bare hex.
/// Hex that decodes to something starting with `{` is decoded; anything else
/// is returned as is.
pub fn decode_keychain_value(value: &str) -> String {
    if !value.is_empty()
        && value.len().is_multiple_of(2)
        && value.bytes().all(|b| b.is_ascii_hexdigit())
    {
        let bytes: Vec<u8> = (0..value.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&value[i..i + 2], 16).expect("checked hex"))
            .collect();
        let decoded = String::from_utf8_lossy(&bytes);
        if decoded.starts_with('{') {
            return decoded.into_owned();
        }
    }
    value.to_owned()
}

#[cfg(target_os = "macos")]
fn read_raw(service: &str, account: &str) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let mut child = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service, "-a", account, "-w"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let bytes = reader.join().ok()?.ok()?;
    status.success().then(|| String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(target_os = "linux")]
fn read_raw(service: &str, account: &str) -> Option<String> {
    use dbus_secret_service::{EncryptionType, SecretService};
    use std::collections::HashMap;

    let connection =
        SecretService::connect_with_connection_timeout(EncryptionType::Dh, TIMEOUT).ok()?;
    let items = connection
        .search_items(HashMap::from([("service", service), ("username", account)]))
        .ok()?;
    let item = items.unlocked.into_iter().next()?;
    let bytes = item.get_secret().ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn read_raw(_service: &str, _account: &str) -> Option<String> {
    None
}
