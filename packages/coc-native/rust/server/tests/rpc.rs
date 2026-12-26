//! The front's calls (`rpc`) against a stand-in Node server: `coc.v1` messages
//! on the Connect path in, the matching response out.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use crate::common;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::Router;
use bytes::Bytes;
use coc_api::v1::{GetServerRequest, GetServerResponse, Server};
use coc_api::Message;
use coc_server::rpc::{get_server, RpcError};
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;

#[derive(Default)]
struct Seen {
    path: String,
    content_type: String,
    request: Bytes,
}

async fn fake_node(status: StatusCode, body: Vec<u8>) -> (SocketAddr, Arc<Mutex<Seen>>) {
    let seen = Arc::new(Mutex::new(Seen::default()));
    let record = seen.clone();
    let app =
        Router::new().fallback(move |uri: Uri, headers: HeaderMap, request: Bytes| async move {
            let path = uri.path().to_owned();
            let content_type = headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
                .to_owned();
            *record.lock().unwrap() = Seen { path, content_type, request };
            (status, body)
        });
    let addr = common::serve(app).await;
    (addr, seen)
}

#[tokio::test]
async fn reads_the_server_from_a_typed_get_server_call() {
    let reply = GetServerResponse {
        server: Some(Server {
            name: "dev-box".into(),
            version: "3.5.2".into(),
            identity: "0f2a9c1e-0000-4000-8000-000000000001".into(),
            api_version: 50,
            ..Default::default()
        }),
    };
    let (addr, seen) = fake_node(StatusCode::OK, reply.encode_to_vec()).await;

    let server = get_server(addr).await.unwrap();

    assert_eq!(server.name, "dev-box");
    assert_eq!(server.version, "3.5.2");
    assert_eq!(server.api_version, 50);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.path, "/rpc/coc.v1.ServerService/GetServer");
    assert_eq!(seen.content_type, "application/proto");
    assert_eq!(GetServerRequest::decode(seen.request.clone()), Ok(GetServerRequest::default()));
}

#[tokio::test]
async fn a_connect_error_comes_back_as_a_status() {
    let (addr, _) = fake_node(StatusCode::NOT_FOUND, br#"{"code":"not_found"}"#.to_vec()).await;
    match get_server(addr).await {
        Err(RpcError::Status(status, body)) => {
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert!(body.contains("not_found"));
        }
        other => panic!("expected a status error, got {other:?}"),
    }
}

#[tokio::test]
async fn an_answer_without_a_server_is_rejected() {
    let (addr, _) = fake_node(StatusCode::OK, GetServerResponse::default().encode_to_vec()).await;
    assert!(matches!(get_server(addr).await, Err(RpcError::Decode(_))));
}

#[tokio::test]
async fn garbage_is_a_decode_error() {
    let (addr, _) = fake_node(StatusCode::OK, vec![0xff, 0xff, 0xff]).await;
    assert!(matches!(get_server(addr).await, Err(RpcError::Decode(_))));
}

#[tokio::test]
async fn a_dropped_call_says_what_went_wrong() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _ = stream.read(&mut [0; 4096]).await;
    });
    match get_server(addr).await {
        Err(RpcError::Transport(error)) => assert!(error.contains(" -> "), "{error}"),
        other => panic!("expected Transport, got {other:?}"),
    }
}
