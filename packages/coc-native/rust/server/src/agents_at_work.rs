//! [`agent_work::at_work`] for the async code that runs turns.

use coc_native_core::agent_work::{self, AtWork};

/// The agent `pid` is about to begin a reply, which lasts until the answer is
/// dropped. An error is logged: the reply can run without it.
pub(crate) async fn at_work(pid: u32, keeps_earlier: bool) -> Option<AtWork> {
    let noted = tokio::task::spawn_blocking(move || agent_work::at_work(pid, keeps_earlier)).await;
    noted.map_err(|error| eprintln!("[coc-server] an agent is not watched: {error}")).ok()
}
