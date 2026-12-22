//! A warm whisper.cpp `whisper-server` for live dictation.
//!
//! `whisper-cli` loads the model on every run, which takes seconds for the
//! larger models; live dictation re-transcribes the phrase being spoken about
//! once a second, so CoC keeps one `whisper-server` process running with the
//! model loaded. It listens on loopback only, is restarted when the model or
//! language changes, and exits after a few idle minutes or with CoC.

use std::net::TcpListener;
use std::process::{Child, Stdio};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use super::proc::{self, Multipart, Tail};
use super::whisper::clean_whisper_output;
use crate::child_process::{self, kill_tree, SIGTERM};

/// Stop the warm server after this long without a request.
pub const WHISPER_SERVER_IDLE_MS: u64 = 3 * 60 * 1000;
/// Loading a large model from disk can take a while on a slow machine.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const INFER_TIMEOUT: Duration = Duration::from_secs(120);
const POLL: Duration = Duration::from_millis(200);

/// Which server: the binary, the model and the language it was started with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerKey {
    pub binary: String,
    pub model_path: String,
    pub language: String,
}

/// Start-up result shared by every caller waiting on the same server.
#[derive(Default)]
struct Ready {
    outcome: Mutex<Option<Result<(), String>>>,
    cv: Condvar,
}

impl Ready {
    fn set(&self, outcome: Result<(), String>) {
        let mut slot = self.outcome.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(outcome);
            self.cv.notify_all();
        }
    }

    fn wait(&self) -> Result<(), String> {
        let mut slot = self.outcome.lock().unwrap_or_else(|e| e.into_inner());
        while slot.is_none() {
            slot = self.cv.wait(slot).unwrap_or_else(|e| e.into_inner());
        }
        slot.clone().expect("set")
    }
}

struct Running {
    id: u64,
    key: ServerKey,
    child: Arc<Mutex<Option<Child>>>,
    base_url: String,
    ready: Arc<Ready>,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    next_id: u64,
    deadline: Option<Instant>,
    timer_started: bool,
}

/// One warm whisper-server at a time, keyed by binary + model + language.
pub struct WhisperServerPool {
    inner: Mutex<Inner>,
    timer: Condvar,
    idle: Duration,
    me: Weak<WhisperServerPool>,
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    listener.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

impl WhisperServerPool {
    pub fn new(idle: Duration) -> Arc<Self> {
        Arc::new_cyclic(|me| Self {
            inner: Mutex::default(),
            timer: Condvar::new(),
            idle,
            me: me.clone(),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// True while a server process is alive.
    pub fn is_running(&self) -> bool {
        self.lock().running.is_some()
    }

    /// Stop the server process, if any.
    pub fn stop(&self) {
        let mut inner = self.lock();
        inner.deadline = None;
        let running = inner.running.take();
        drop(inner);
        if let Some(r) = running {
            if let Some(child) = r.child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                if matches!(child.try_wait(), Ok(None)) {
                    kill_tree(child, SIGTERM);
                }
            }
        }
    }

    fn stop_if(&self, id: u64) {
        if self.lock().running.as_ref().is_some_and(|r| r.id == id) {
            self.stop();
        }
    }

    /// Push the idle deadline out; one timer thread per pool stops the
    /// server once it passes.
    fn touch(&self) {
        let mut inner = self.lock();
        inner.deadline = Some(Instant::now() + self.idle);
        if !inner.timer_started {
            inner.timer_started = true;
            let me = self.me.clone();
            let _ = thread::Builder::new()
                .name("whisper-server-idle".into())
                .spawn(move || idle_loop(&me));
        }
        drop(inner);
        self.timer.notify_all();
    }

    /// Transcribe a WAV clip on the warm server, starting it first when needed.
    pub fn transcribe(
        &self,
        key: &ServerKey,
        wav: &[u8],
        prompt: Option<&str>,
    ) -> Result<String, String> {
        let base_url = self.ensure(key)?;
        self.touch();
        let result = infer(&base_url, wav, prompt);
        self.touch();
        result
    }

    fn ensure(&self, key: &ServerKey) -> Result<String, String> {
        let inner = self.lock();
        if let Some(r) = inner.running.as_ref().filter(|r| r.key == *key) {
            let (ready, base_url) = (Arc::clone(&r.ready), r.base_url.clone());
            drop(inner);
            ready.wait()?;
            return Ok(base_url);
        }
        drop(inner);
        self.stop();
        let port = free_port()?;
        let base_url = format!("http://127.0.0.1:{port}");
        let args: Vec<String> = [
            "-m",
            &key.model_path,
            "-l",
            &key.language,
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "-nt",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        let mut command = child_process::command(&key.binary, &args, Stdio::null());
        command.stdout(Stdio::null());
        let mut child =
            command.spawn().map_err(|e| child_process::spawn_error_message(&key.binary, &e))?;
        let stderr = Tail::new(2000);
        let reader = child.stderr.take().map(|p| proc::pump(p, stderr.clone()));
        let child = Arc::new(Mutex::new(Some(child)));
        let ready = Arc::new(Ready::default());
        let exited = Arc::new(Mutex::new(None));
        let mut inner = self.lock();
        inner.next_id += 1;
        let id = inner.next_id;
        inner.running = Some(Running {
            id,
            key: key.clone(),
            child: Arc::clone(&child),
            base_url: base_url.clone(),
            ready: Arc::clone(&ready),
        });
        drop(inner);
        self.watch(id, child, reader, stderr, Arc::clone(&ready), exited.clone());
        let outcome = wait_for_port(&base_url, &exited);
        ready.set(outcome.clone());
        if outcome.is_err() {
            self.stop_if(id);
        }
        outcome.map(|()| base_url)
    }

    /// Reap the child on a thread; once it exits the pool forgets it and any
    /// start-up wait fails with its message.
    fn watch(
        &self,
        id: u64,
        child: Arc<Mutex<Option<Child>>>,
        reader: Option<thread::JoinHandle<()>>,
        stderr: Tail,
        ready: Arc<Ready>,
        exited: Arc<Mutex<Option<String>>>,
    ) {
        let me = self.me.clone();
        let _ = thread::Builder::new().name("whisper-server-wait".into()).spawn(move || {
            let code = loop {
                {
                    let mut guard = child.lock().unwrap_or_else(|e| e.into_inner());
                    match guard.as_mut().map(Child::try_wait) {
                        Some(Ok(Some(status))) => {
                            guard.take();
                            break status.code();
                        }
                        Some(Ok(None)) => {}
                        _ => {
                            guard.take();
                            break None;
                        }
                    }
                }
                thread::sleep(Duration::from_millis(25));
            };
            if let Some(reader) = reader {
                let _ = reader.join();
            }
            let message = format!(
                "whisper-server exited with code {}: {}",
                proc::code_text(code),
                proc::last_lines(&stderr.text(), 2)
            );
            *exited.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.clone());
            ready.set(Err(message));
            if let Some(pool) = me.upgrade() {
                let mut inner = pool.lock();
                if inner.running.as_ref().is_some_and(|r| r.id == id) {
                    inner.running = None;
                }
            }
        });
    }
}

fn idle_loop(pool: &Weak<WhisperServerPool>) {
    loop {
        let Some(p) = pool.upgrade() else { return };
        let inner = p.lock();
        match inner.deadline {
            Some(deadline) if Instant::now() >= deadline => {
                drop(inner);
                p.stop();
            }
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                drop(p.timer.wait_timeout(inner, wait.min(Duration::from_secs(5))));
            }
            None => drop(p.timer.wait_timeout(inner, Duration::from_secs(5))),
        }
    }
}

/// Poll until the server answers any HTTP request (the model is loaded), it
/// exits, or the start-up time runs out.
fn wait_for_port(base_url: &str, exited: &Mutex<Option<String>>) -> Result<(), String> {
    let rt = proc::runtime()?;
    let _enter = rt.enter();
    let client = proc::http_client(true, Some(Duration::from_secs(5)))?;
    let deadline = Instant::now() + START_TIMEOUT;
    while Instant::now() < deadline {
        if let Some(message) = exited.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Err(message);
        }
        if rt.block_on(client.get(format!("{base_url}/")).send()).is_ok() {
            return Ok(());
        }
        thread::sleep(POLL);
    }
    Err("whisper-server did not start in time".into())
}

fn infer(base_url: &str, wav: &[u8], prompt: Option<&str>) -> Result<String, String> {
    let mut form = Multipart::new()
        .file("file", "clip.wav", "audio/wav", wav)
        .text("response_format", "json")
        .text("temperature", "0.0");
    if let Some(prompt) = prompt.filter(|p| !p.is_empty()) {
        form = form.text("prompt", prompt);
    }
    let (content_type, body) = form.finish();
    let rt = proc::runtime()?;
    let _enter = rt.enter();
    let client = proc::http_client(true, Some(INFER_TIMEOUT))?;
    rt.block_on(async {
        let res = client
            .post(format!("{base_url}/inference"))
            .header(reqwest::header::CONTENT_TYPE, content_type)
            .body(body)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "This operation was aborted".to_owned()
                } else {
                    proc::FETCH_FAILED.to_owned()
                }
            })?;
        if !res.status().is_success() {
            return Err(format!("whisper-server returned HTTP {}", res.status().as_u16()));
        }
        let text = res.text().await.map_err(|e| e.to_string())?;
        let body: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        if let Some(error) = body.get("error").and_then(|e| e.as_str()) {
            return Err(error.to_owned());
        }
        Ok(clean_whisper_output(body.get("text").and_then(|t| t.as_str()).unwrap_or("")))
    })
}
