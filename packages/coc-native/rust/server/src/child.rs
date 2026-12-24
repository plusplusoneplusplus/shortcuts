//! The Node server child: spawn, health wait, signal forwarding, exit code.

use std::ffi::OsString;
use std::io;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::Empty;
use hyper::Request;
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio::sync::watch;

use crate::serve_loop;

const HEALTH_POLL: Duration = Duration::from_millis(100);
const HEALTH_ATTEMPT: Duration = Duration::from_secs(2);

/// How to start the Node server.
#[derive(Clone, Debug)]
pub struct NodeCommand {
    pub node: OsString,
    pub entry: PathBuf,
    /// Passed after `serve -p 0 -H 127.0.0.1 --no-open`.
    pub extra: Vec<OsString>,
    /// Give the child a stdin pipe (for `--forward-stdin`), else an empty stdin.
    pub piped_stdin: bool,
}

/// What the child learns about this front (`packages/coc/src/server/front.ts`):
/// the secret that marks proxied requests, the public address, and the
/// loopback port of the internal channel (`internal.rs`).
#[derive(Clone, Debug)]
pub struct FrontEnv {
    pub secret: String,
    pub host: String,
    pub port: u16,
    pub internal_port: u16,
}

/// Start `node <entry> serve -p 0 -H 127.0.0.1 --no-open <extra...>` with
/// inherited stdio. The child binds a free port itself and names it on the
/// internal channel, so no other server can be mistaken for it. It gets `front` in `COC_FRONT_SECRET`, `COC_FRONT_HOST`,
/// `COC_FRONT_PORT` and `COC_FRONT_INTERNAL_PORT`, and the serve loop's pid. On Unix the child leads its own process group so a
/// terminal Ctrl+C reaches it once, through this process, and not twice (Node
/// treats a second SIGINT as "force shutdown"). On Linux it also gets SIGTERM
/// when this process dies, which also covers its start-up; on every system the
/// server stops once its `hold` call on the internal channel breaks. Call it from the thread that lives as long as the
/// process (the main thread): `PR_SET_PDEATHSIG` fires when the spawning
/// thread exits.
pub fn spawn(command: &NodeCommand, front: &FrontEnv) -> io::Result<Child> {
    let mut cmd = Command::new(&command.node);
    cmd.arg(&command.entry)
        .args(["serve", "-p", "0", "-H", "127.0.0.1", "--no-open"])
        .args(&command.extra)
        .env("COC_FRONT_SECRET", &front.secret)
        .env("COC_FRONT_HOST", &front.host)
        .env("COC_FRONT_PORT", front.port.to_string())
        .env("COC_FRONT_INTERNAL_PORT", front.internal_port.to_string())
        .stdin(if command.piped_stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    if let Some(pid) = serve_loop::pid() {
        cmd.env(serve_loop::PID_ENV, pid.to_string());
    }
    #[cfg(unix)]
    cmd.process_group(0);
    #[cfg(target_os = "linux")]
    {
        // SAFETY: only async-signal-safe libc calls between fork and exec.
        let parent = unsafe { libc::getpid() };
        unsafe {
            cmd.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(io::Error::last_os_error());
                }
                // The parent may have died before prctl took effect.
                if libc::getppid() != parent {
                    libc::_exit(1);
                }
                Ok(())
            });
        }
    }
    cmd.spawn()
}

/// Wait until the child names its port in `listening`, then poll
/// `GET /api/health` there until it answers 2xx. Answers its address, or None
/// when `timeout` passes first, not counting the time while `busy`.
pub async fn wait_healthy(
    mut listening: watch::Receiver<Option<u16>>,
    timeout: Duration,
    busy: impl Fn() -> bool,
) -> Option<SocketAddr> {
    let healthy = async {
        let port = (*listening.wait_for(Option::is_some).await.ok()?)?;
        let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
        loop {
            if let Ok(Ok(true)) = tokio::time::timeout(HEALTH_ATTEMPT, health_once(addr)).await {
                return Some(addr);
            }
            tokio::time::sleep(HEALTH_POLL).await;
        }
    };
    let too_late = async {
        let mut left = timeout;
        while !left.is_zero() {
            let step = left.min(HEALTH_POLL);
            tokio::time::sleep(step).await;
            if !busy() {
                left -= step;
            }
        }
    };
    tokio::select! {
        healthy = healthy => healthy,
        () = too_late => None,
    }
}

async fn health_once(addr: SocketAddr) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let stream = TcpStream::connect(addr).await?;
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream)).await?;
    tokio::spawn(conn);
    let req = Request::get("/api/health")
        .header(hyper::header::HOST, addr.to_string())
        .body(Empty::<Bytes>::new())?;
    Ok(sender.send_request(req).await?.status().is_success())
}

/// SIGTERM, sent when the child never became healthy.
#[cfg(unix)]
pub const SIGTERM: i32 = libc::SIGTERM;
#[cfg(not(unix))]
pub const SIGTERM: i32 = 15;

/// Forward a terminating signal to the child's process group (Unix). Windows
/// has no signals to forward: the child is killed.
pub fn forward_signal(child: &mut Child, #[allow(unused_variables)] signal: i32) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: kill(2) has no memory effects; the child is not yet reaped,
        // so its pid (and group id) is still ours.
        unsafe { libc::kill(-(pid as libc::pid_t), signal) };
        return;
    }
    let _ = child.start_kill();
}

/// This process's exit code for the child's status: its code, or 128 + the
/// signal that ended it, as a shell reports it.
pub fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}
