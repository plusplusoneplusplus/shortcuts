//! Async process helpers, the counterpart of `coc-core/platform/exec-utils.ts`.
//!
//! Same defaults as the TypeScript versions: a 30 s timeout and a 50 MiB
//! output cap. When a command fails, its trimmed stderr is appended to the
//! error message unless the message already contains it.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

/// `{ stdout, stderr }` of a finished process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: String,
    pub stderr: String,
}

/// Options shared by [`exec`] and [`exec_file`].
#[derive(Debug, Clone)]
pub struct ExecOptions {
    pub timeout: Duration,
    /// Per-stream output cap in bytes; going over kills the process.
    pub max_buffer: usize,
    pub cwd: Option<String>,
    /// Extra environment variables, added to the inherited environment.
    pub env: HashMap<String, String>,
}

impl Default for ExecOptions {
    fn default() -> Self {
        ExecOptions {
            timeout: Duration::from_secs(30),
            max_buffer: 50 * 1024 * 1024,
            cwd: None,
            env: HashMap::new(),
        }
    }
}

/// Why a process did not finish cleanly. `message` carries stderr when there
/// was any, like the augmented `Error.message` in TypeScript.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct ExecError {
    pub message: String,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
}

/// Run `command` through the shell (`sh -c`, or `cmd /d /s /c` on Windows).
pub async fn exec(command: &str, options: &ExecOptions) -> Result<ExecOutput, ExecError> {
    let mut cmd;
    if cfg!(windows) {
        cmd = Command::new("cmd.exe");
        cmd.args(["/d", "/s", "/c", command]);
    } else {
        cmd = Command::new("/bin/sh");
        cmd.args(["-c", command]);
    }
    run(cmd, command, options).await
}

/// Run `file` with `args`, no shell involved.
pub async fn exec_file(
    file: &str,
    args: &[&str],
    options: &ExecOptions,
) -> Result<ExecOutput, ExecError> {
    let mut cmd = Command::new(file);
    cmd.args(args);
    let mut description = file.to_owned();
    for arg in args {
        description.push(' ');
        description.push_str(arg);
    }
    run(cmd, &description, options).await
}

async fn read_capped(mut stream: impl AsyncRead + Unpin, cap: usize) -> (Vec<u8>, bool) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return (buf, false),
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > cap {
                    buf.truncate(cap);
                    return (buf, true);
                }
            }
        }
    }
}

async fn run(
    mut cmd: Command,
    description: &str,
    options: &ExecOptions,
) -> Result<ExecOutput, ExecError> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if let Some(cwd) = &options.cwd {
        cmd.current_dir(cwd);
    }
    cmd.envs(&options.env);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW, like `windowsHide`

    let fail = |message: String, stdout: String, stderr: String, exit_code| {
        let trimmed = stderr.trim();
        let message = if !trimmed.is_empty() && !message.contains(trimmed) {
            format!("{message}\n{trimmed}")
        } else {
            message
        };
        ExecError { message, stdout, stderr, exit_code }
    };

    let mut child = cmd.spawn().map_err(|e| {
        fail(format!("spawn {description} failed: {e}"), String::new(), String::new(), None)
    })?;
    let out = child.stdout.take().expect("piped stdout");
    let err = child.stderr.take().expect("piped stderr");
    let cap = options.max_buffer;

    let work = async {
        let ((o, o_over), (e, e_over)) = tokio::join!(read_capped(out, cap), read_capped(err, cap));
        if o_over || e_over {
            let _ = child.start_kill();
        }
        let status = child.wait().await;
        (o, e, o_over || e_over, status)
    };
    match tokio::time::timeout(options.timeout, work).await {
        Err(_) => Err(fail(
            format!(
                "Command failed: {description}\ntimed out after {} ms",
                options.timeout.as_millis()
            ),
            String::new(),
            String::new(),
            None,
        )),
        Ok((o, e, over, status)) => {
            let stdout = String::from_utf8_lossy(&o).into_owned();
            let stderr = String::from_utf8_lossy(&e).into_owned();
            if over {
                return Err(fail(
                    "stdout or stderr maxBuffer length exceeded".to_owned(),
                    stdout,
                    stderr,
                    None,
                ));
            }
            match status {
                Ok(s) if s.success() => Ok(ExecOutput { stdout, stderr }),
                Ok(s) => {
                    Err(fail(format!("Command failed: {description}"), stdout, stderr, s.code()))
                }
                Err(e) => {
                    Err(fail(format!("Command failed: {description}: {e}"), stdout, stderr, None))
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_returns_stdout_and_stderr() {
        let out = exec("echo out; echo err 1>&2", &ExecOptions::default()).await.unwrap();
        assert_eq!(out, ExecOutput { stdout: "out\n".into(), stderr: "err\n".into() });
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn failure_appends_stderr_to_message() {
        let err =
            exec("echo b$(echo oom) 1>&2; exit 3", &ExecOptions::default()).await.unwrap_err();
        assert_eq!(err.exit_code, Some(3));
        assert!(err.message.starts_with("Command failed: echo b$(echo oom) 1>&2; exit 3"));
        assert!(err.message.ends_with("\nboom"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_file_runs_without_a_shell() {
        let out = exec_file("/bin/echo", &["$HOME"], &ExecOptions::default()).await.unwrap();
        assert_eq!(out.stdout, "$HOME\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_a_slow_command() {
        let options = ExecOptions { timeout: Duration::from_millis(100), ..Default::default() };
        let err = exec_file("/bin/sleep", &["5"], &options).await.unwrap_err();
        assert!(err.message.contains("timed out"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_over_max_buffer_fails() {
        let options = ExecOptions { max_buffer: 10, ..Default::default() };
        let err = exec("yes | head -c 1000", &options).await.unwrap_err();
        assert!(err.message.contains("maxBuffer"));
    }

    #[tokio::test]
    async fn missing_binary_is_an_error() {
        assert!(exec_file("definitely-not-a-binary-xyz", &[], &ExecOptions::default())
            .await
            .is_err());
    }
}
