//! `list remotes` and `list topics <n.m|name@server>`: coc's
//! `server/messaging/remote-browse.ts`. Repos of other servers are only
//! looked at, never selected. A reply holds names, no addresses; why a read
//! failed goes to the log.

use coc_native_core::messaging::topics::{
    is_numbered_reference, named_remote, numbered_remote, remote_list, remote_topic_list,
};

use super::{Commands, Style};

const NOT_LISTED: &str = "Could not list remote servers. Please try again later.";

/// Why a remote server's chats were not read.
#[derive(Clone, Debug, PartialEq)]
pub enum RemoteFailure {
    Offline,
    Failed(String),
}

impl Commands {
    pub(super) async fn list_remotes(&self, chat_key: &str, style: Style) -> String {
        let (servers, repos) = match self.sources.remotes().await {
            Ok(remotes) => remotes,
            Err(error) => return not_listed(&error),
        };
        let (reply, listed) = remote_list(&servers, &repos);
        if !servers.is_empty() {
            self.remotes.set(chat_key, listed);
        }
        style.list(&reply)
    }

    pub(super) async fn remote_topics(
        &self,
        chat_key: &str,
        reference: &str,
        style: Style,
        verbose: bool,
        now: f64,
    ) -> String {
        let repo = if is_numbered_reference(reference) {
            numbered_remote(reference, self.remotes.get(chat_key).as_deref())
        } else {
            match self.sources.remotes().await {
                Ok((servers, repos)) => named_remote(reference, &servers, &repos),
                Err(error) => return not_listed(&error),
            }
        };
        let repo = match repo {
            Ok(repo) => repo,
            Err(reply) => return reply,
        };
        match self.sources.remote_topics(&repo.server_id, &repo.workspace_id).await {
            Ok(topics) => style.list(&remote_topic_list(&repo, reference, topics, verbose, now)),
            Err(RemoteFailure::Offline) => format!("{} is offline.", repo.server),
            Err(RemoteFailure::Failed(error)) => {
                eprintln!("[coc-server] a remote server's topics were not read: {error}");
                format!("Could not load topics from {}. Please try again later.", repo.server)
            }
        }
    }
}

fn not_listed(error: &str) -> String {
    eprintln!("[coc-server] the remote servers were not listed for a chat: {error}");
    NOT_LISTED.into()
}
