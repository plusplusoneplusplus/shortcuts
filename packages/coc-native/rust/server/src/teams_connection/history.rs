//! The connection attempts, for the diagnostics in Admin > Teams. Every change
//! runs on one thread, in order, so nothing here waits for the database.

use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use coc_native_core::messaging::attempts::TeamsAttempts;
use coc_native_core::sqlite::{self, Database};
use tokio::sync::oneshot;

use crate::chat_database::ChatDatabase;

type Work = Box<dyn FnOnce(&mut TeamsAttempts) + Send>;

pub struct History {
    chats: ChatDatabase,
    worker: Mutex<Option<Sender<Work>>>,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

impl History {
    pub fn new(chats: ChatDatabase) -> Self {
        Self { chats, worker: Mutex::default() }
    }

    /// Runs `work` after what was asked for before; dropped without a database.
    fn run(&self, work: impl FnOnce(&mut TeamsAttempts) + Send + 'static) {
        let mut worker = self.worker.lock().unwrap_or_else(PoisonError::into_inner);
        if worker.is_none() {
            *worker = self.chats.get().map(open);
        }
        if let Some(worker) = &*worker {
            let _ = worker.send(Box::new(work));
        }
    }

    fn change(&self, work: impl FnOnce(&mut TeamsAttempts) -> sqlite::Result<()> + Send + 'static) {
        self.run(|attempts| {
            if let Err(error) = work(attempts) {
                eprintln!("[coc-server] a Teams connection attempt was not recorded: {error}");
            }
        });
    }

    async fn ask<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut TeamsAttempts) -> sqlite::Result<T> + Send + 'static,
    ) -> Option<T> {
        let (answer, answered) = oneshot::channel();
        self.run(|attempts| {
            let _ = answer.send(work(attempts));
        });
        answered.await.ok()?.ok()
    }

    /// The attempts as JSON text, newest first; `None` when they can't be read.
    pub async fn list(&self) -> Option<String> {
        self.ask(|attempts| attempts.list(now_ms())).await
    }

    /// Opens an attempt and answers its id.
    pub async fn start(&self) -> Option<String> {
        self.ask(|attempts| attempts.start(now_ms())).await
    }

    pub fn phase(&self, id: &str, stage: &'static str) {
        let id = id.to_owned();
        self.change(move |attempts| attempts.phase(&id, stage, now_ms()));
    }

    pub fn finish(&self, id: &str, result: &str, category: Option<&'static str>) {
        let (id, result) = (id.to_owned(), result.to_owned());
        self.change(move |attempts| attempts.finish(&id, &result, category, now_ms()));
    }

    pub fn poll(&self, id: &str, succeeded: bool) {
        let id = id.to_owned();
        self.change(move |attempts| attempts.poll(&id, succeeded, now_ms()));
    }

    pub fn send(&self, id: &str, accepted: bool) {
        let id = id.to_owned();
        self.change(move |attempts| attempts.send(&id, accepted, now_ms()));
    }

    pub fn event(&self, id: &str, event: &str, reason: Option<&str>) {
        let (id, event, reason) = (id.to_owned(), event.to_owned(), reason.map(str::to_owned));
        self.change(move |attempts| attempts.event(&id, &event, reason.as_deref(), now_ms()));
    }
}

/// Starts the thread; it ends with the [`History`].
fn open(database: Database) -> Sender<Work> {
    let (sender, work) = channel::<Work>();
    std::thread::spawn(move || match TeamsAttempts::open(database, now_ms()) {
        Ok(mut attempts) => work.iter().for_each(|work| work(&mut attempts)),
        Err(error) => eprintln!("[coc-server] no Teams connection history: {error}"),
    });
    sender
}
