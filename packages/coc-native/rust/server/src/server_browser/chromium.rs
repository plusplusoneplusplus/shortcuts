//! One headless Chromium with an empty temporary profile. DevTools runs over
//! inherited pipes, so no port is ever opened for it, and Chromium's own
//! sandbox stays on.

use std::collections::HashMap;
use std::future::Future;
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::child_process::exit_code_and_signal;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_browser;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, ChildStderr, Command};
use tokio::runtime::Handle;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio::task::JoinHandle;

use super::js;

/// The first start on a busy Windows machine can take over 30 seconds.
const START_LIMIT: Duration = Duration::from_secs(60);
const COMMAND_LIMIT: Duration = Duration::from_secs(60);
const STDERR_TAIL: usize = 2000;
/// How long what a dead Chromium printed may still arrive. Helper processes
/// can hold its output open for much longer.
const LAST_OUTPUT: Duration = Duration::from_secs(1);
const CLEAN_TRIES: u32 = 20;
const SWITCHES: [&str; 15] = [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-extensions",
    "--password-store=basic",
    "--use-mock-keychain",
    "--mute-audio",
    // As in Electron, going back loads the page anew, which frame tracking relies on.
    "--disable-features=BackForwardCache",
    // Pages no viewer is watching still run their timers and animations for the agent.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--no-startup-window",
];

/// Hears every DevTools event, in order: method, parameters and session. Runs
/// on the reading thread, so an event is taken up before a later answer is.
pub type Events = Box<dyn Fn(&Arc<Chromium>, &str, &Js, Option<&str>) + Send + Sync>;
pub type Exited = Box<dyn Fn(&Arc<Chromium>, &str) + Send + Sync>;

#[derive(Default)]
struct Calls {
    last: u64,
    pending: HashMap<u64, oneshot::Sender<Result<Js, String>>>,
    /// Why it is gone.
    exited: Option<String>,
}

pub struct Chromium {
    calls: Mutex<Calls>,
    write: mpsc::UnboundedSender<String>,
    kill: Notify,
    /// Whether the process is gone and its profile deleted.
    cleaned: watch::Sender<bool>,
    events: Events,
    on_exit: Exited,
}

impl Chromium {
    pub async fn start(
        executable: String,
        events: Events,
        on_exit: Exited,
    ) -> Result<Arc<Self>, String> {
        let failed = |error: io::Error| format!("Could not start Chromium: {error}");
        let profile = make_profile().map_err(failed)?;
        let (mut child, input, output) = match spawn(&executable, &profile) {
            Ok(started) => started,
            Err(error) => {
                clean(&profile).await;
                return Err(failed(error));
            }
        };
        let (write, queued) = mpsc::unbounded_channel();
        let this = Arc::new(Self {
            calls: Mutex::default(),
            write,
            kill: Notify::new(),
            cleaned: watch::Sender::new(false),
            events,
            on_exit,
        });
        std::thread::spawn(move || send_all(input, queued));
        let (reader, runtime) = (Arc::downgrade(&this), Handle::current());
        std::thread::spawn(move || {
            let _entered = runtime.enter();
            read_all(output, |message| reader.upgrade().map(|this| this.receive(message)));
        });
        let printed = Arc::new(Mutex::new(Printed::default()));
        let printing = tokio::spawn(collect(child.stderr.take(), Arc::clone(&printed)));
        tokio::spawn(Arc::clone(&this).follow(child, printing, printed, executable, profile));
        let version = this.send_within("Browser.getVersion", &js!({}), None, START_LIMIT).await;
        if let Err(error) = version {
            this.stop();
            return Err(error);
        }
        Ok(this)
    }

    /// Runs a DevTools command. It is sent at once, also when nobody awaits
    /// the answer.
    pub fn send(
        &self,
        method: &str,
        params: &Js,
        session: Option<&str>,
    ) -> impl Future<Output = Result<Js, String>> + Send + 'static {
        self.send_within(method, params, session, COMMAND_LIMIT)
    }

    fn send_within(
        &self,
        method: &str,
        params: &Js,
        session: Option<&str>,
        limit: Duration,
    ) -> impl Future<Output = Result<Js, String>> + Send + 'static {
        let (reply, answer) = oneshot::channel();
        let gone = {
            let mut calls = self.calls();
            if calls.exited.is_none() {
                calls.last += 1;
                let id = calls.last;
                calls.pending.insert(id, reply);
                let message = js!({
                    "id": id as f64, "method": method, "params": params, "sessionId": session,
                });
                let _ = self.write.send(message.stringify().unwrap_or_default());
            }
            calls.exited.clone()
        };
        let method = method.to_owned();
        async move {
            if let Some(why) = gone {
                return Err(why);
            }
            match tokio::time::timeout(limit, answer).await {
                Ok(Ok(answer)) => answer,
                Ok(Err(_)) => Err("Browser command failed".to_owned()),
                Err(_) => Err(format!("Browser command {method} timed out")),
            }
        }
    }

    /// Why Chromium is gone, once it is.
    pub fn gone(&self) -> Option<String> {
        self.calls().exited.clone()
    }

    /// Ends Chromium. For its user it is gone at once, since a killed Chromium
    /// can take half a minute to disappear on a busy Windows machine.
    pub fn stop(self: &Arc<Self>) {
        self.kill.notify_one();
        self.exit("The browser was stopped");
    }

    /// Once the process is gone and its profile is deleted.
    pub async fn cleaned(&self) {
        let _ = self.cleaned.subscribe().wait_for(|cleaned| *cleaned).await;
    }

    fn calls(&self) -> MutexGuard<'_, Calls> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn receive(self: &Arc<Self>, message: &str) {
        let Some(message) = Js::parse(message) else { return };
        let nothing = js!({});
        let Some(id) = message.get("id") else {
            if self.gone().is_some() {
                return;
            }
            let Some(Js::Str(method)) = message.get("method") else { return };
            let session = match message.get("sessionId") {
                Some(Js::Str(session)) => Some(session.as_str()),
                _ => None,
            };
            let params = message.get("params").unwrap_or(&nothing);
            return (self.events)(self, method, params, session);
        };
        let Some(reply) = self.calls().pending.remove(&(id.to_number() as u64)) else { return };
        let _ = reply.send(match message.get("error") {
            Some(error) => Err(match error.get("message") {
                Some(Js::Str(message)) => message.clone(),
                _ => "Browser command failed".to_owned(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(nothing)),
        });
    }

    fn exit(self: &Arc<Self>, why: &str) {
        let pending = {
            let mut calls = self.calls();
            if calls.exited.is_some() {
                return;
            }
            calls.exited = Some(why.to_owned());
            std::mem::take(&mut calls.pending)
        };
        for reply in pending.into_values() {
            let _ = reply.send(Err(why.to_owned()));
        }
        (self.on_exit)(self, why);
    }

    async fn follow(
        self: Arc<Self>,
        mut child: Child,
        printing: JoinHandle<()>,
        printed: Arc<Mutex<Printed>>,
        executable: String,
        profile: PathBuf,
    ) {
        let status = tokio::select! {
            status = child.wait() => status,
            () = self.kill.notified() => {
                let _ = child.start_kill();
                child.wait().await
            }
        };
        let said = async {
            let _ = tokio::time::timeout(LAST_OUTPUT, printing).await;
            let (code, signal) = exit_code_and_signal(status.ok());
            let printed = printed.lock().unwrap_or_else(PoisonError::into_inner);
            let exit = js!({
                "op": "exitMessage", "executable": &*executable,
                "sandboxBlocked": printed.sandbox_blocked, "stderr": printed.tail(),
                "code": code.map_or(Js::Null, |code| Js::Num(code.into())), "signal": signal,
            });
            drop(printed);
            let why = server_browser::run(&exit);
            self.exit(&why.map_or_else(|error| error, |why| why.js_string()));
        };
        tokio::join!(said, clean(&profile));
        self.cleaned.send_replace(true);
    }
}

/// The end of what Chromium printed.
#[derive(Default)]
struct Printed {
    bytes: Vec<u8>,
    /// Remembered, since what Chromium prints after it can push it out of the tail.
    sandbox_blocked: bool,
}

impl Printed {
    fn add(&mut self, more: &[u8]) {
        self.bytes.extend_from_slice(more);
        let blocked = b"No usable sandbox";
        self.sandbox_blocked |= self.bytes.windows(blocked.len()).any(|part| part == blocked);
        // Four bytes are the longest character.
        let extra = self.bytes.len().saturating_sub(4 * STDERR_TAIL);
        self.bytes.drain(..extra);
    }

    fn tail(&self) -> String {
        let text = String::from_utf8_lossy(&self.bytes);
        let extra = text.chars().count().saturating_sub(STDERR_TAIL);
        text.chars().skip(extra).collect()
    }
}

async fn collect(stderr: Option<ChildStderr>, printed: Arc<Mutex<Printed>>) {
    let Some(mut stderr) = stderr else { return };
    let mut chunk = [0; 4096];
    while let Ok(read @ 1..) = stderr.read(&mut chunk).await {
        printed.lock().unwrap_or_else(PoisonError::into_inner).add(&chunk[..read]);
    }
}

/// Writes each message with the zero byte that ends it.
fn send_all(mut input: PipeWriter, mut queued: mpsc::UnboundedReceiver<String>) {
    while let Some(message) = queued.blocking_recv() {
        let mut message = message.into_bytes();
        message.push(0);
        // A dying process reports through its exit.
        if input.write_all(&message).is_err() {
            return;
        }
    }
}

/// Reads messages until `each` finds nobody left to hear them.
fn read_all(mut output: PipeReader, each: impl Fn(&str) -> Option<()>) {
    let mut chunk = vec![0; 64 * 1024];
    let mut message = Vec::new();
    while let Ok(read @ 1..) = output.read(&mut chunk) {
        let mut parts = chunk[..read].split(|byte| *byte == 0);
        message.extend_from_slice(parts.next().unwrap_or_default());
        for next in parts {
            if each(&String::from_utf8_lossy(&message)).is_none() {
                return;
            }
            message.clear();
            message.extend_from_slice(next);
        }
    }
}

fn make_profile() -> io::Result<PathBuf> {
    let name = format!("coc-browser-{}", uuid::Uuid::new_v4().simple());
    let profile = std::env::temp_dir().join(name);
    #[cfg_attr(windows, allow(unused_mut))]
    let mut folder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut folder, 0o700);
    folder.create(&profile)?;
    Ok(profile)
}

/// Helper processes can still be writing the profile for a while after the
/// main process is gone.
async fn clean(profile: &Path) {
    for wait in 1..=CLEAN_TRIES {
        match tokio::fs::remove_dir_all(profile).await {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {}
            _ => return,
        }
        tokio::time::sleep(Duration::from_millis(200) * wait).await;
    }
}

/// Chromium with the end that writes its commands and the one that reads its answers.
fn spawn(executable: &str, profile: &Path) -> io::Result<(Child, PipeWriter, PipeReader)> {
    let (commands, input) = io::pipe()?;
    let (output, answers) = io::pipe()?;
    let mut command = Command::new(executable);
    let mut profile_switch = std::ffi::OsString::from("--user-data-dir=");
    profile_switch.push(profile);
    command.args(SWITCHES).arg(profile_switch).arg("--remote-debugging-pipe");
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    inherit(&mut command, &commands, &answers)?;
    let child = command.spawn()?;
    Ok((child, input, output))
}

/// Chromium reads its commands from descriptor 3 and answers on 4.
#[cfg(unix)]
fn inherit(command: &mut Command, commands: &PipeReader, answers: &PipeWriter) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let (commands, answers) = (commands.as_raw_fd(), answers.as_raw_fd());
    let place = move || {
        let ok = |result: libc::c_int| match result {
            -1 => Err(io::Error::last_os_error()),
            fd => Ok(fd),
        };
        // Out of the way first: either may already have the other's number.
        unsafe {
            let commands = ok(libc::fcntl(commands, libc::F_DUPFD_CLOEXEC, 10))?;
            let answers = ok(libc::fcntl(answers, libc::F_DUPFD_CLOEXEC, 10))?;
            ok(libc::dup2(commands, 3))?;
            ok(libc::dup2(answers, 4))?;
        }
        Ok(())
    };
    // SAFETY: only async-signal-safe calls, on descriptors that stay open until the spawn is done.
    unsafe { command.pre_exec(place) };
    Ok(())
}

/// Windows passes no numbered descriptors, so Chromium is told the handles.
#[cfg(windows)]
fn inherit(command: &mut Command, commands: &PipeReader, answers: &PipeWriter) -> io::Result<()> {
    use std::os::windows::io::{AsRawHandle, RawHandle};
    extern "system" {
        fn SetHandleInformation(object: RawHandle, mask: u32, flags: u32) -> i32;
    }
    const HANDLE_FLAG_INHERIT: u32 = 1;
    let handles = [commands.as_raw_handle(), answers.as_raw_handle()];
    for handle in handles {
        // SAFETY: a handle this process owns.
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let [commands, answers] = handles.map(|handle| handle as usize as u32);
    command.arg(format!("--remote-debugging-io-pipes={commands},{answers}"));
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_end_at_the_zero_byte_wherever_the_chunks_do() {
        let (output, mut input) = io::pipe().unwrap();
        let writer = std::thread::spawn(move || {
            for part in ["{\"a\":", "1}\0{\"b\":\"é", "\"}\0\0tail"] {
                input.write_all(part.as_bytes()).unwrap();
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let got = Mutex::new(Vec::new());
        read_all(output, |message| {
            got.lock().unwrap().push(message.to_owned());
            Some(())
        });
        writer.join().unwrap();
        assert_eq!(got.into_inner().unwrap(), ["{\"a\":1}", "{\"b\":\"é\"}", ""]);
    }

    #[test]
    fn the_sandbox_refusal_is_kept_when_more_is_printed() {
        let mut printed = Printed::default();
        printed.add(b"No usable ");
        printed.add(b"sandbox!");
        printed.add(&[b'x'; 10_000]);
        assert!(printed.sandbox_blocked);
        assert_eq!(printed.tail(), "x".repeat(STDERR_TAIL));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_browser_that_ends_says_why_and_leaves_no_profile() {
        use std::os::unix::fs::PermissionsExt;
        let dir = make_profile().unwrap();
        let (program, mark) = (dir.join("chromium"), dir.join("profile"));
        let script = "#!/bin/sh
for a in \"$@\"; do case $a in --user-data-dir=*) printf %s \"${a#*=}\" > 'MARK';; esac; done
echo broken >&2
exit 7
";
        std::fs::write(&program, script.replace("MARK", &mark.to_string_lossy())).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let program = program.to_string_lossy().into_owned();
        let (told, heard) = std::sync::mpsc::channel();
        let exited: Exited = Box::new(move |_, why| told.send(why.to_owned()).unwrap());
        let started = Chromium::start(program, Box::new(|_, _, _, _| {}), exited).await;
        assert_eq!(started.err().unwrap(), "Chromium stopped (exit code 7): broken");
        assert_eq!(heard.recv().unwrap(), "Chromium stopped (exit code 7): broken");
        let profile = PathBuf::from(std::fs::read_to_string(mark).unwrap());
        while profile.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
