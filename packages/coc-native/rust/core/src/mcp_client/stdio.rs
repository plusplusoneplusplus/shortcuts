//! A server run as a child process, one JSON message per line.

use std::io;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use tokio::sync::watch;

use super::session::{Delivered, Inbox, McpError};
use crate::child_process::{inherited_env, spawn_error_message, SIGKILL, SIGTERM};
use crate::jsonrpc_stdio::{
    Classified, Connection, Event, Framing, Protocol, SpawnOptions, StderrCapture,
};
use crate::transcripts::json::Json;

/// How long a server gets to end by itself, and then after `SIGTERM`.
const END_GRACE: Duration = Duration::from_secs(2);

/// Every line reaches the [`Inbox`], which matches requests and answers for
/// all transports, so the connection only moves lines.
struct Lines;

impl Protocol for Lines {
    type Params = Json;
    type Outcome = ();
    const NAME: &'static str = "mcp";
    const FRAMING: Framing = Framing::Trimmed;
    const STDERR: StderrCapture = StderrCapture::Tail(0);
    const DISPOSED_REASON: &'static str = "Connection closed";

    fn classify(line: &str) -> Option<Classified<Json, ()>> {
        Json::parse(line).map(|params| Classified::Notification { method: String::new(), params })
    }

    fn spawn_failure(command: &str, error: &io::Error) -> String {
        spawn_error_message(command, error)
    }

    fn exit_reason(_: Option<i32>, _: Option<&str>, _: &str) -> String {
        Self::DISPOSED_REASON.to_owned()
    }
}

pub struct Stdio {
    connection: Arc<Connection<Lines>>,
    ended: watch::Receiver<bool>,
}

impl Stdio {
    pub fn start(
        command: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
        cwd: Option<String>,
        inbox: Arc<Inbox>,
    ) -> Result<Self, McpError> {
        let mut all = inherited_env();
        all.retain(|(key, _)| !env.iter().any(|(name, _)| name == key));
        all.extend(env);
        let options = SpawnOptions { command, args, cwd, env: Some(all) };
        let (end, ended) = watch::channel(false);
        let connection = Arc::new(OnceLock::<Weak<Connection<Lines>>>::new());
        let held = Arc::clone(&connection);
        let started = Connection::<Lines>::spawn(&options, move |events| {
            for event in events {
                match event {
                    Event::Notification { params, .. } => {
                        if let Delivered::Reply(line) = inbox.deliver(&params) {
                            let connection = held.get().and_then(Weak::upgrade);
                            let _ = connection.map(|connection| connection.write_line(line));
                        }
                    }
                    Event::Closed { .. } => {
                        inbox.close();
                        let _ = end.send(true);
                    }
                    Event::Request { .. } | Event::Response { .. } => {}
                }
            }
        })
        .map_err(McpError::new)?;
        let started = Arc::new(started);
        let _ = connection.set(Arc::downgrade(&started));
        Ok(Self { connection: started, ended })
    }

    pub fn send(&self, line: String) {
        self.connection.write_line(line);
    }

    /// Closes its input, then asks it to end, then kills it.
    pub async fn close(&self) {
        self.connection.end_input();
        for signal in [SIGTERM, SIGKILL] {
            let mut ended = self.ended.clone();
            if tokio::time::timeout(END_GRACE, ended.wait_for(|ended| *ended)).await.is_ok() {
                return;
            }
            self.connection.kill(signal);
        }
    }

    pub fn kill(&self) {
        self.connection.dispose();
    }
}
