//! `RunCommand` and `LaunchTerminal` of `chat_service`: a canvas extension's
//! slash command in a chat, and a fresh session of the default agent's command
//! line tool in a terminal window.
//!
//! Node knows which extensions a chat has and keeps them running, so it runs
//! the command (the `canvas-command` stream of coc's
//! `server/canvas-extensions/front-registration.ts`); a caller that goes away
//! closes the stream, which cancels the command. Node also says which agent is
//! the default one, since that can depend on the agents' plan usage
//! (`terminal-launch`, coc's `server/processes/process-resume-handler.ts`).

use std::io;
use std::process::{Command, Stdio};
use std::sync::Arc;

use coc_api::v1::{
    LaunchTerminalRequest, LaunchTerminalResponse, RunCommandRequest, RunCommandResponse,
};
use coc_base::workspace::translate_for_host_filesystem_async;
use coc_native_core::child_process::spawn_error_message;
use coc_native_core::forge_utils::js_trim;
use serde::Deserialize;
use serde_json::json;

use super::chat_queue::refuse;
use super::chat_reads::{blocking, ChatReads};
use super::{failed, node_query_failed, Answer, Code};
use crate::rpc::{slow_query, stream_and_wait};

/// The last line of Node's `canvas-command` stream.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Ran {
    /// Whether an extension of the chat has the command.
    Handled(bool),
    Error(String),
}

/// Node's `terminal-launch` answer.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Agent {
    Known {
        provider: String,
        /// The folder this server runs in.
        folder: String,
    },
    Error(String),
}

/// A way to open a terminal window.
#[derive(Debug, PartialEq)]
struct Launcher {
    terminal: &'static str,
    program: &'static str,
    args: Vec<String>,
}

fn cli(provider: &str) -> &'static str {
    match provider {
        "codex" => "codex --dangerously-bypass-approvals-and-sandbox",
        "claude" => "claude --dangerously-skip-permissions",
        _ => "copilot --yolo",
    }
}

/// The command shown to the user and the ways to run it in a window on `os`
/// ([`std::env::consts::OS`]), best first.
fn launchers(os: &str, folder: &str, provider: &str) -> (String, Vec<Launcher>) {
    let cli = cli(provider);
    if os == "windows" {
        let folder = format!("\"{}\"", folder.replace('"', "\"\""));
        // One verbatim command line: `cmd.exe` has quoting rules of its own.
        let line = format!("/c start \"\" /D {folder} powershell.exe -NoExit -Command {cli}");
        let powershell =
            Launcher { terminal: "powershell", program: "cmd.exe", args: vec![line] };
        return (format!("cd /d {folder} && {cli}"), vec![powershell]);
    }
    let command = format!("cd '{}' && {cli}", folder.replace('\'', "'\\''"));
    let launcher = |terminal, program, args: &[&str]| Launcher {
        terminal,
        program,
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
    };
    if os == "macos" {
        let script = command.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!("tell application \"Terminal\" to do script \"{script}\"");
        let activate = "tell application \"Terminal\" to activate";
        let args = ["-e", activate, "-e", &script];
        return (command, vec![launcher("Terminal", "osascript", &args)]);
    }
    let known = [
        ("x-terminal-emulator", Some("-e")),
        ("gnome-terminal", Some("--")),
        ("konsole", Some("-e")),
        ("xfce4-terminal", Some("-e")),
        ("xterm", Some("-e")),
        ("alacritty", Some("-e")),
        ("kitty", None),
        ("tilix", Some("-e")),
        ("terminator", Some("-x")),
    ];
    let found = known.map(|(terminal, flag)| {
        let args: Vec<_> = flag.into_iter().chain(["/bin/sh", "-lc", &command]).collect();
        launcher(terminal, terminal, &args)
    });
    (command, found.into())
}

/// Starts it on its own: it stays when this server stops, and a Ctrl+C in this
/// server's terminal doesn't reach it.
fn start(launcher: &Launcher) -> io::Result<()> {
    let mut command = Command::new(launcher.program);
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x8;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        launcher.args.iter().for_each(|arg| {
            command.raw_arg(arg);
        });
    }
    #[cfg(not(windows))]
    command.args(&launcher.args);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // SAFETY: `setsid` is async-signal-safe.
        unsafe {
            command.pre_exec(|| match libc::setsid() {
                -1 => Err(io::Error::last_os_error()),
                _ => Ok(()),
            });
        }
    }
    let mut child = command.spawn()?;
    // Collects its exit code, so no zombie stays behind.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Opens the window. Without one on Linux: why, for the user.
fn launch(launchers: &[Launcher]) -> Result<Result<&'static str, String>, String> {
    let linux = !cfg!(any(windows, target_os = "macos"));
    let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    if linux && !set("DISPLAY") && !set("WAYLAND_DISPLAY") {
        return Ok(Err("No GUI display detected for terminal auto-launch.".to_owned()));
    }
    let mut last = String::new();
    for launcher in launchers {
        match start(launcher) {
            Ok(()) => return Ok(Ok(launcher.terminal)),
            Err(error) => last = spawn_error_message(launcher.program, &error),
        }
    }
    if linux {
        return Ok(Err(format!("No supported terminal launcher found ({last}).")));
    }
    Err(last)
}

impl ChatReads {
    pub async fn run_command(
        self: Arc<Self>,
        req: RunCommandRequest,
    ) -> Result<RunCommandResponse, Answer> {
        const WHAT: &str = "running the extension's command";
        let workspace = self.workspace_of(req.chat_id.clone()).await?;
        if req.name.is_empty() {
            return Err(refuse(Code::InvalidArgument, "name is required"));
        }
        if workspace.is_empty() {
            return Ok(RunCommandResponse { handled: false });
        }
        let body = json!({
            "workspaceId": workspace, "chatId": req.chat_id, "name": req.name, "args": req.args,
        });
        let mut lines = stream_and_wait(&self.node, "canvas-command", &body)
            .await
            .map_err(|error| node_query_failed(WHAT, error))?;
        match lines.next().await.map_err(|error| node_query_failed(WHAT, error))? {
            Ran::Handled(handled) => Ok(RunCommandResponse { handled }),
            Ran::Error(message) => Err(refuse(Code::FailedPrecondition, message)),
        }
    }

    pub async fn launch_terminal(
        self: Arc<Self>,
        req: LaunchTerminalRequest,
    ) -> Result<LaunchTerminalResponse, Answer> {
        const WHAT: &str = "asking Node for the default agent";
        let agent = slow_query(&self.node, "terminal-launch", &json!({}))
            .await
            .map_err(|error| node_query_failed(WHAT, error))?;
        let agent = serde_json::from_value(agent).map_err(|error| failed(WHAT, error))?;
        let (provider, own) = match agent {
            Agent::Known { provider, folder } => (provider, folder),
            Agent::Error(message) => return Err(refuse(Code::Internal, message)),
        };
        let folder = match js_trim(&req.working_directory) {
            "" => own,
            folder => folder.to_owned(),
        };
        let place = translate_for_host_filesystem_async(cfg!(windows), &folder, None)
            .await
            .map_err(|error| refuse(Code::Internal, error.to_string()))?;
        let (command, launchers) = launchers(std::env::consts::OS, &place, &provider);
        let started = blocking(move || {
            launch(&launchers).map_err(|message| refuse(Code::Internal, message))
        })
        .await?;
        let (terminal, reason) = match started {
            Ok(terminal) => (terminal.to_owned(), String::new()),
            Err(reason) => (String::new(), reason),
        };
        let launched = !terminal.is_empty();
        eprintln!(
            "[Chat] launch-terminal workingDirectory={folder} provider={provider} launched={launched}"
        );
        let working_directory = folder;
        Ok(LaunchTerminalResponse {
            working_directory,
            provider,
            launched,
            terminal,
            reason,
            command,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_agent_has_its_command_line() {
        for (provider, cli) in [
            ("codex", "codex --dangerously-bypass-approvals-and-sandbox"),
            ("claude", "claude --dangerously-skip-permissions"),
            ("copilot", "copilot --yolo"),
            ("freehand", "copilot --yolo"),
        ] {
            assert_eq!(launchers("linux", "/w", provider).0, format!("cd '/w' && {cli}"));
        }
    }

    #[test]
    fn a_folder_cannot_end_its_quotes() {
        let (command, found) = launchers("linux", "/it's", "copilot");
        assert_eq!(command, r"cd '/it'\''s' && copilot --yolo");
        assert_eq!(found[0].args, ["-e", "/bin/sh", "-lc", &command]);
        assert_eq!(found[6].args, ["/bin/sh", "-lc", &command]);

        let (command, found) = launchers("macos", r#"/a"b\c'd"#, "claude");
        assert_eq!(command, r#"cd '/a"b\c'\''d' && claude --dangerously-skip-permissions"#);
        let script = r#"tell application "Terminal" to do script "cd '/a\"b\\c'\\''d' && claude --dangerously-skip-permissions""#;
        assert_eq!(found[0].args[3], script);

        let (command, found) = launchers("windows", r"C:\My repo", "codex");
        let cli = "codex --dangerously-bypass-approvals-and-sandbox";
        assert_eq!(command, format!(r#"cd /d "C:\My repo" && {cli}"#));
        let line =
            format!(r#"/c start "" /D "C:\My repo" powershell.exe -NoExit -Command {cli}"#);
        assert_eq!(found, [Launcher { terminal: "powershell", program: "cmd.exe", args: vec![line] }]);
    }

    #[cfg(unix)]
    #[test]
    fn a_program_starts_in_a_session_of_its_own() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("session");
        // Written whole, then moved: the test never sees half of it.
        let script = format!("ps -o sess= -p $$ > {0}.new; mv {0}.new {0}", file.display());
        let args = vec!["-c".to_owned(), script];
        start(&Launcher { terminal: "sh", program: "sh", args }).unwrap();
        let session = (0..500).find_map(|_| {
            std::thread::sleep(std::time::Duration::from_millis(20));
            std::fs::read_to_string(&file).ok()
        });
        assert!(session.is_some(), "the program did not run");
        // macOS prints a pointer for `sess`, so only Linux compares it.
        #[cfg(target_os = "linux")]
        {
            // SAFETY: reads this process's session id.
            let own = unsafe { libc::getsid(0) }.to_string();
            assert_ne!(session.unwrap().trim(), own);
        }
        let gone = Launcher { terminal: "", program: "no-such-terminal", args: Vec::new() };
        let error = start(&gone).unwrap_err();
        assert_eq!(spawn_error_message(gone.program, &error), "spawn no-such-terminal ENOENT");
    }
}
