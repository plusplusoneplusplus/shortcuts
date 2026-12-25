//! Which chats have an agent process waiting for their next message, for the
//! dot that says so: a chat's own Copilot or Codex process. Claude keeps none.

use std::collections::HashMap;
use std::sync::Arc;

use coc_native_core::warm_scopes::{StatusChange, WarmStatus};
use tokio::sync::watch;

/// By provider and chat; a chat without a process is not in it.
type Known = HashMap<(&'static str, String), WarmStatus>;

#[derive(Clone, Default)]
pub struct Warmth(Arc<watch::Sender<Known>>);

impl Warmth {
    /// `provider`'s chats changed.
    pub fn tell(&self, provider: &'static str, changes: Vec<StatusChange>) {
        self.0.send_if_modified(|known| {
            for StatusChange { key, status } in &changes {
                match status {
                    WarmStatus::Cold => known.remove(&(provider, key.clone())),
                    _ => known.insert((provider, key.clone()), *status),
                };
            }
            !changes.is_empty()
        });
    }

    /// One chat's status from now on.
    pub fn follow(&self, provider: &str, chat: &str) -> ChatWarmth {
        let mut known = self.0.subscribe();
        let chat = (provider.to_owned(), chat.to_owned());
        let now = status(&known.borrow_and_update(), &chat);
        ChatWarmth { known, chat, now }
    }
}

fn status(known: &Known, (provider, chat): &(String, String)) -> WarmStatus {
    let found = known.iter().find(|((of, key), _)| of == provider && key == chat);
    found.map_or(WarmStatus::Cold, |(_, status)| *status)
}

pub struct ChatWarmth {
    known: watch::Receiver<Known>,
    chat: (String, String),
    pub now: WarmStatus,
}

impl ChatWarmth {
    /// Its next status, once it is another one.
    pub async fn changed(&mut self) -> WarmStatus {
        loop {
            if self.known.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
            let now = status(&self.known.borrow_and_update(), &self.chat);
            if now != self.now {
                self.now = now;
                return now;
            }
        }
    }
}
