//! The signed-in Azure CLI user lookup that pins a Teams credential to the
//! account `az` is logged in with.

use messaging_connector::CancellationToken;
use napi::{Error, Result};
use napi_derive::napi;
use std::{process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command};

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: usize = 16 * 1024;
const ARGS: [&str; 8] = [
    "ad",
    "signed-in-user",
    "show",
    "--query",
    "id",
    "--output",
    "tsv",
    "--only-show-errors",
];

fn is_guid(value: &str) -> bool {
    let groups: Vec<&str> = value.split('-').collect();
    groups.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&groups)
            .all(|(len, g)| g.len() == *len && g.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// The object id `az` prints, when it is a GUID.
fn user_id(stdout: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(stdout).ok()?.trim();
    is_guid(text).then(|| text.to_owned())
}

fn command() -> Command {
    let args = &ARGS;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd.exe");
        command.args(["/d", "/s", "/c", &format!("az {}", args.join(" "))]);
        command
    } else {
        let mut command = Command::new("az");
        command.args(args);
        command
    };
    // CREATE_NO_WINDOW: the packaged desktop app has no console to inherit.
    #[cfg(windows)]
    command.creation_flags(0x0800_0000);
    command
}

fn failed() -> Error {
    Error::from_reason("IdentityVerificationFailed")
}

async fn lookup() -> Result<String> {
    let mut child = command()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| failed())?;
    let mut stdout = child.stdout.take().ok_or_else(failed)?;
    let mut output = Vec::new();
    let read = async {
        // One byte past the cap tells an oversized reply from a full one.
        (&mut stdout)
            .take(MAX_OUTPUT as u64 + 1)
            .read_to_end(&mut output)
            .await
            .map_err(|_| failed())?;
        if output.len() > MAX_OUTPUT {
            return Err(failed());
        }
        let status = child.wait().await.map_err(|_| failed())?;
        status.success().then_some(()).ok_or_else(failed)
    };
    tokio::time::timeout(TIMEOUT, read)
        .await
        .map_err(|_| failed())??;
    user_id(&output).ok_or_else(failed)
}

/// One cancellable lookup of the signed-in user's object id. Any failure,
/// including a cancel or the 30s deadline, rejects with
/// `IdentityVerificationFailed`.
#[napi]
pub struct NativeAzureCliUserLookup {
    token: CancellationToken,
}

#[napi]
impl NativeAzureCliUserLookup {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self {
            token: CancellationToken::new(),
        }
    }

    #[napi]
    pub fn cancel(&self) {
        self.token.cancel();
    }

    #[napi]
    pub async fn run(&self) -> Result<String> {
        let token = self.token.clone();
        tokio::select! {
            biased;
            _ = token.cancelled() => Err(failed()),
            value = lookup() => value,
        }
    }
}

impl Default for NativeAzureCliUserLookup {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_guid_is_a_user_id() {
        let id = "22222222-2222-4222-8222-222222222222";
        assert_eq!(user_id(format!("{id}\n").as_bytes()).as_deref(), Some(id));
        assert_eq!(
            user_id(b"  AAAAAAAA-aaaa-4aaa-8aaa-AAAAAAAAAAAA \r\n").as_deref(),
            Some("AAAAAAAA-aaaa-4aaa-8aaa-AAAAAAAAAAAA")
        );
        assert!(user_id(b"").is_none());
        assert!(user_id(b"not-a-guid").is_none());
        assert!(user_id(format!("{id}x").as_bytes()).is_none());
        assert!(user_id(&[0xff, 0xfe]).is_none());
    }

    #[tokio::test]
    async fn a_cancelled_lookup_fails_closed() {
        let lookup = NativeAzureCliUserLookup::new();
        lookup.cancel();
        assert_eq!(
            lookup.run().await.unwrap_err().reason,
            "IdentityVerificationFailed"
        );
    }
}
