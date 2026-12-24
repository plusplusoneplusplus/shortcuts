//! The Azure CLI (`az`) as the accounts use it: listing the accounts it holds
//! and signing one in. Its tokens are `credentials.rs`.

use std::future::Future;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use coc_base::exec::{exec, exec_file, ExecOptions};
use coc_native_core::providers::accounts::AzRunner;
use coc_native_core::providers::ProviderError;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

/// Gets each piece of a login's output as it arrives.
pub type OnOutput = Box<dyn Fn(&str) + Send + Sync>;
/// Runs `az login --use-device-code` until it exits or the token ends it.
pub type AzLogin = Arc<
    dyn Fn(OnOutput, CancellationToken) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

/// Runs `az`. Its arguments are CoC's own words, never a person's input: on
/// Windows `az` is a batch file, so they pass a shell.
pub fn runner() -> AzRunner {
    Arc::new(|args| {
        Box::pin(async move {
            let options =
                ExecOptions { timeout: Duration::from_secs(60), ..ExecOptions::default() };
            let ran = if cfg!(windows) {
                exec(&format!("az {}", args.join(" ")), &options).await
            } else {
                let args: Vec<&str> = args.iter().map(String::as_str).collect();
                exec_file("az", &args, &options).await
            };
            ran.map(|output| output.stdout).map_err(|error| ProviderError::other(error.message))
        })
    })
}

pub fn login() -> AzLogin {
    Arc::new(|on_output, cancel| Box::pin(run_login(on_output, cancel)))
}

async fn run_login(on_output: OnOutput, cancel: CancellationToken) -> Result<(), String> {
    let mut command = if cfg!(windows) {
        let shell = std::env::var_os("ComSpec").filter(|shell| !shell.is_empty());
        let mut command = Command::new(shell.unwrap_or_else(|| "cmd.exe".into()));
        command.args(["/d", "/s", "/c", "az"]);
        command
    } else {
        Command::new("az")
    };
    command
        .args(["login", "--use-device-code", "--allow-no-subscriptions", "--output", "none"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child =
        command.spawn().map_err(|error| format!("could not run the Azure CLI: {error}"))?;
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let work = async {
        tokio::join!(forward(stdout, &on_output), forward(stderr, &on_output));
        child.wait().await
    };
    let status = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err("Sign-in was cancelled.".to_owned()),
        status = work => status.map_err(|error| error.to_string())?,
    };
    if status.success() {
        return Ok(());
    }
    let code = status.code().map_or("null".to_owned(), |code| code.to_string());
    Err(format!("az login exited with code {code}"))
}

async fn forward(stream: Option<impl AsyncRead + Unpin>, on_output: &OnOutput) {
    let Some(mut stream) = stream else { return };
    let mut chunk = [0; 4096];
    while let Ok(read @ 1..) = stream.read(&mut chunk).await {
        on_output(&String::from_utf8_lossy(&chunk[..read]));
    }
}
