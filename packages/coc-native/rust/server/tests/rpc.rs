//! The front's calls (`rpc`) against a stand-in Node server: `coc.v1` messages
//! on the Connect path in, the matching response out.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_api::v1::{
    GetServerRequest, GetServerResponse, GetStatusRequest, GetStatusResponse, Server,
};
use coc_api::Message;
use coc_server::rpc::{get_server, repo_root, RpcError};
use coc_server::services::{Answer, Code, ConnectError};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::io::AsyncReadExt;
use tokio::net::TcpListener;

#[derive(Default)]
struct Seen {
    path: String,
    content_type: String,
    request: Bytes,
}

async fn fake_node(status: StatusCode, body: Vec<u8>) -> (SocketAddr, Arc<Mutex<Seen>>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Seen::default()));
    let record = seen.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let record = record.clone();
            let body = body.clone();
            let service = service_fn(move |req: Request<Incoming>| {
                let record = record.clone();
                let body = body.clone();
                async move {
                    let path = req.uri().path().to_owned();
                    let content_type = req
                        .headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    let bytes = req.into_body().collect().await.unwrap().to_bytes();
                    *record.lock().unwrap() = Seen { path, content_type, request: bytes };
                    Ok::<_, Infallible>(
                        Response::builder()
                            .status(status)
                            .body(Full::new(Bytes::from(body)))
                            .unwrap(),
                    )
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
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
async fn asks_node_for_a_repo_root_without_reading_its_changes() {
    let reply = GetStatusResponse { root_path: "/work/repo".into(), ..Default::default() };
    let (addr, seen) = fake_node(StatusCode::OK, reply.encode_to_vec()).await;

    assert_eq!(repo_root(addr, "ws-1").await, Ok("/work/repo".to_owned()));

    let seen = seen.lock().unwrap();
    assert_eq!(seen.path, "/rpc/coc.v1.GitService/GetStatus");
    assert_eq!(
        GetStatusRequest::decode(seen.request.clone()),
        Ok(GetStatusRequest {
            repo_id: "ws-1".into(),
            skip_branch: true,
            skip_changes: true,
            ..Default::default()
        })
    );
}

#[tokio::test]
async fn a_repo_node_refuses_is_refused_in_its_words() {
    let refusal = br#"{"code":"not_found","message":"no such repo"}"#.to_vec();
    let (addr, _) = fake_node(StatusCode::NOT_FOUND, refusal).await;
    let error = ConnectError::new(Code::NotFound, "no such repo");
    assert_eq!(repo_root(addr, "gone").await, Err(Answer::Error(error)));
    let (addr, _) = fake_node(StatusCode::OK, Vec::new()).await;
    assert_eq!(repo_root(addr, "no-folder").await, Err(Answer::Decline));
}

#[tokio::test]
async fn a_failed_repo_lookup_is_an_error_and_not_left_to_node() {
    for (status, body) in [
        (StatusCode::OK, vec![0xff, 0xff, 0xff]),
        (StatusCode::INTERNAL_SERVER_ERROR, br#"{"code":"internal"}"#.to_vec()),
    ] {
        let (addr, _) = fake_node(status, body).await;
        match repo_root(addr, "ws-1").await {
            Err(Answer::Error(error)) => assert_eq!(error.code, Code::Internal),
            other => panic!("expected Internal, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn a_repo_root_is_unavailable_when_node_is_down() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    match repo_root(addr, "ws-1").await {
        Err(Answer::Error(error)) => assert_eq!(error.code, Code::Unavailable),
        other => panic!("expected Unavailable, got {other:?}"),
    }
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
