//! Another CoC server, as far as its health goes.

use std::sync::{Arc, Mutex};

use axum::http::header::CONNECTION;
use axum::http::{StatusCode, Uri};
use axum::{Json, Router};
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::workspace_directory::Directory;
use serde_json::json;

/// The remote servers of these chats, and no way to them.
pub fn remotes(chats: &ChatDatabase) -> Directory {
    let servers = RemoteServers::new(chats.clone(), Default::default());
    Directory::new(servers, PeerLinks::default(), Default::default())
}

/// A CoC on a local port with this identity, which a test can change.
pub struct Remote {
    pub port: u16,
    pub identity: Arc<Mutex<&'static str>>,
    pub asked: Arc<Mutex<Vec<String>>>,
}

impl Remote {
    pub async fn start(identity: &'static str) -> Self {
        let identity = Arc::new(Mutex::new(identity));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (shown, seen) = (identity.clone(), asked.clone());
        let app = Router::new().fallback(move |uri: Uri| async move {
            let path = uri.path().to_owned();
            let identity = *shown.lock().unwrap();
            seen.lock().unwrap().push(path);
            let server = json!({ "name": "box", "version": "1.2.3", "chatCount": "3", "identity": identity });
            let is_down = identity == "down";
            let status = if is_down { StatusCode::BAD_GATEWAY } else { StatusCode::OK };
            // One request a connection, so a change shows at once.
            (status, [(CONNECTION, "close")], Json(json!({ "server": server })))
        });
        let port = super::serve(app).await.port();
        Self { port, identity, asked }
    }
}
