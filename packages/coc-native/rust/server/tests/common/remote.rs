//! Another CoC server, as far as its health goes.

use std::convert::Infallible;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_server::chat_database::ChatDatabase;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::workspace_directory::Directory;
use http_body_util::Full;
use hyper::{Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::net::TcpListener;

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
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let identity = Arc::new(Mutex::new(identity));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (shown, seen) = (identity.clone(), asked.clone());
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (shown, seen) = (shown.clone(), seen.clone());
                let service = hyper::service::service_fn(
                    move |req: hyper::Request<hyper::body::Incoming>| {
                        let path = req.uri().path().to_owned();
                        let identity = *shown.lock().unwrap();
                        seen.lock().unwrap().push(path.clone());
                        async move {
                            let server = json!({ "name": "box", "version": "1.2.3", "chatCount": "3", "identity": identity });
                            let answer = json!({ "server": server }).to_string();
                            let mut answer = Response::new(Full::new(Bytes::from(answer)));
                            if identity == "down" {
                                *answer.status_mut() = StatusCode::BAD_GATEWAY;
                            }
                            Ok::<_, Infallible>(answer)
                        }
                    },
                );
                tokio::spawn(async move {
                    // One request a connection, so a change shows at once.
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(false)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self { port, identity, asked }
    }
}
