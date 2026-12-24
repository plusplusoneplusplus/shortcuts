//! Ends the windows that hold a shared sign-in: when the user stops, some time
//! after their last viewer left, and after eight hours at the latest. A
//! window's cookies live only in Chromium's memory.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::ralph::json::Js;
use futures_util::future::join_all;
use tokio::task::AbortHandle;

use super::browser::Browser;

const LONGEST: Duration = Duration::from_secs(8 * 60 * 60);
const UNWATCHED: Duration = Duration::from_secs(15 * 60);

struct Window {
    longest: AbortHandle,
    unwatched: Option<AbortHandle>,
}

pub struct SignedIn {
    browser: Arc<Browser>,
    open: Mutex<HashMap<String, Window>>,
}

impl SignedIn {
    pub fn new(browser: Arc<Browser>) -> Arc<Self> {
        Arc::new(Self { browser, open: Mutex::default() })
    }

    fn open(&self) -> MutexGuard<'_, HashMap<String, Window>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn has(&self, key: &str) -> bool {
        self.open().contains_key(key)
    }

    pub async fn share(self: &Arc<Self>, key: &str, url: &str, cookies: &Js) -> Result<(), String> {
        self.open()
            .entry(key.to_owned())
            .or_insert_with(|| Window { longest: self.end_after(key, LONGEST), unwatched: None });
        if let Err(error) = self.browser.open_signed_in(key, url, cookies).await {
            // A first share that failed leaves nothing worth keeping.
            if self.browser.tabs(key).is_empty() {
                self.end(key).await;
            }
            return Err(error);
        }
        if self.has(key) {
            return Ok(());
        }
        // Stopped while the page opened, so nothing would end this window any more.
        let _ = self.browser.close_chat(key).await;
        Err("Sign-in sharing was stopped".into())
    }

    /// Tells whether any viewer of the window is connected.
    pub fn watched(self: &Arc<Self>, key: &str, watched: bool) {
        if let Some(window) = self.open().get_mut(key) {
            let wait = (!watched).then(|| self.end_after(key, UNWATCHED));
            if let Some(before) = std::mem::replace(&mut window.unwatched, wait) {
                before.abort();
            }
        }
    }

    pub async fn end(self: &Arc<Self>, key: &str) {
        let Some(window) = self.open().remove(key) else { return };
        // Its own task, since this may run in one of the two that end here.
        let (browser, key) = (Arc::clone(&self.browser), key.to_owned());
        let closed = tokio::spawn(async move { browser.close_chat(&key).await });
        window.longest.abort();
        if let Some(unwatched) = window.unwatched {
            unwatched.abort();
        }
        let _ = closed.await;
    }

    pub async fn end_all(self: &Arc<Self>) {
        let keys: Vec<String> = self.open().keys().cloned().collect();
        join_all(keys.iter().map(|key| self.end(key))).await;
    }

    fn end_after(self: &Arc<Self>, key: &str, wait: Duration) -> AbortHandle {
        let (this, key) = (Arc::clone(self), key.to_owned());
        let ending = tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            this.end(&key).await;
        });
        ending.abort_handle()
    }
}
