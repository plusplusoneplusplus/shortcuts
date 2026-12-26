//! Service owners end to end through the proxy: a `server`-owned method is
//! answered by the front, every other call reaches the (fake) Node server,
//! and with the default owners everything does.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};

use axum::extract::{Path, Query, State};
use axum::Router;
use bytes::Bytes;
use coc_api::v1::{
    CheckClaudeProxyRequest, GetFileRequest, GetFileResponse, ListReposRequest, ListReposResponse,
    Repo, Root, RootKind,
};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_server::proxy::{self, Readiness};
use coc_server::rpc::Upstream;
use coc_server::services::{self, Registry};
use coc_server::stores::Stores;
use http_body_util::{BodyExt, Full};
use hyper::header::HeaderValue;
use hyper::{Method, Request, StatusCode, Uri};
use hyper_util::rt::TokioIo;
use tokio::net::{TcpListener, TcpSocket, TcpStream};
use tokio::sync::watch;

/// The (path, body) of each request the fake Node server got.
type Seen = Arc<Mutex<Vec<(String, Bytes)>>>;

const CHECK: &str = "/rpc/coc.v1.SettingService/CheckClaudeProxy";
const LIST_REPOS: &str = "/rpc/coc.v1.ProjectService/ListRepos";
const LIST_FILES: &str = "/rpc/coc.v1.FileService/ListFiles";
const GET_FILE: &str = "/rpc/coc.v1.FileService/GetFile";

/// A stand-in Node server: records each path and body it gets and answers
/// `node:<path>`, and `ListRepos` with `repos` when there are any.
async fn fake_node(repos: Vec<Repo>) -> (SocketAddr, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen);
    let app = Router::new().fallback(move |uri: Uri, body: Bytes| async move {
        let path = uri.path().to_owned();
        record.lock().unwrap().push((path.clone(), body.clone()));
        if path == LIST_REPOS && !repos.is_empty() {
            let ids = ListReposRequest::decode(body).unwrap().ids;
            let repos = repos.into_iter().filter(|repo| ids.contains(&repo.id)).collect();
            ListReposResponse { repos, ..Default::default() }.encode_to_vec()
        } else {
            format!("node:{path}").into_bytes()
        }
    });
    tokio::spawn(async move { axum::serve(listener, app).await });
    (addr, seen)
}

async fn front(owners: &[(&str, &str)]) -> (SocketAddr, Seen) {
    let (node, seen) = fake_node(Vec::new()).await;
    (front_of(node, owners).await, seen)
}

async fn front_of(node: SocketAddr, owners: &[(&str, &str)]) -> SocketAddr {
    let owners = ServiceOwners::from_vars(
        services::SERVED,
        owners.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (_tx, ready) = watch::channel(Readiness::Ready(node));
    // Keep the sender alive with the proxy.
    std::mem::forget(_tx);
    let secret = HeaderValue::from_static("s");
    let node = Upstream { addr: node, secret: secret.clone() };
    let registry = Registry::for_owners(&owners, &node, &Stores::default());
    let local = Arc::new(OnceLock::from(registry));
    tokio::spawn(proxy::serve_with(listener, secret, ready, local));
    addr
}

struct Answer {
    status: StatusCode,
    headers: hyper::HeaderMap,
    body: String,
}

async fn post(addr: SocketAddr, path: &str, headers: &[(&str, &str)], body: Vec<u8>) -> Answer {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(stream)).await.unwrap();
    tokio::spawn(conn);
    let mut req = Request::post(path).header("host", addr.to_string());
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let res = sender.send_request(req.body(Full::new(Bytes::from(body))).unwrap()).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let body = res.into_body().collect().await.unwrap().to_bytes();
    Answer { status, headers, body: String::from_utf8_lossy(&body).into_owned() }
}

const JSON: (&str, &str) = ("content-type", "application/json");
const SWITCH: (&str, &str) = ("COC_SERVICE_OWNER_SETTING_SERVICE", "server");

#[tokio::test]
async fn by_default_every_call_reaches_node() {
    let (addr, seen) = front(&[]).await;
    let res = post(addr, CHECK, &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.body, format!("node:{CHECK}"));
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_server_owned_method_is_answered_here() {
    let (addr, seen) = front(&[SWITCH]).await;
    let res = post(addr, CHECK, &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        res.body,
        r#"{"code":"invalid_argument","message":"Enter the proxy address first."}"#
    );
    assert_eq!(res.headers["content-type"], "application/json");
    assert!(res.headers.get("access-control-allow-origin").is_none());
    assert_eq!(
        res.headers["access-control-allow-methods"],
        "GET, POST, PUT, PATCH, DELETE, OPTIONS"
    );

    let origin = ("origin", "http://localhost:4000");
    let res = post(addr, CHECK, &[JSON, origin], br#"{"baseUrl":"ftp://x"}"#.to_vec()).await;
    assert_eq!(res.status, StatusCode::BAD_REQUEST);
    assert!(res.body.contains("Enter an https:// address"), "{}", res.body);
    assert_eq!(res.headers["access-control-allow-origin"], "http://localhost:4000");
    assert_eq!(res.headers["access-control-allow-credentials"], "true");

    // Binary proto: a port nothing listens on.
    let dead = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
    let base_url = format!("http://127.0.0.1:{}", dead.port());
    let body = CheckClaudeProxyRequest { base_url: base_url.clone() }.encode_to_vec();
    let res = post(addr, CHECK, &[("content-type", "application/proto")], body).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        res.body,
        format!(
            r#"{{"code":"unavailable","message":"Nothing answered at {base_url}. Check that the proxy is running."}}"#
        )
    );
    assert!(seen.lock().unwrap().is_empty(), "nothing reached Node");
}

#[tokio::test]
async fn checks_the_proxy_health_address() {
    let (addr, seen) = front(&[SWITCH]).await;
    // The fake Node server stands in for a proxy: it answers 200 on /health.
    let (proxy, proxy_seen) = fake_node(Vec::new()).await;
    let body = format!(r#"{{"baseUrl":"http://127.0.0.1:{}//"}}"#, proxy.port());
    let res = post(addr, CHECK, &[JSON], body.into_bytes()).await;
    assert_eq!((res.status, res.body.as_str()), (StatusCode::OK, "{}"));
    assert_eq!(proxy_seen.lock().unwrap()[0].0, "/health");
    let res = post(
        addr,
        CHECK,
        &[("content-type", "application/proto")],
        CheckClaudeProxyRequest { base_url: format!("http://localhost:{}", proxy.port()) }
            .encode_to_vec(),
    )
    .await;
    assert_eq!((res.status, res.body.as_str()), (StatusCode::OK, ""));
    assert_eq!(res.headers["content-type"], "application/proto");
    assert!(seen.lock().unwrap().is_empty());
}

/// The page's browser keeps the answer from it, as with Node's.
#[tokio::test]
async fn pages_of_other_machines_may_not_read_the_answer() {
    let (addr, seen) = front(&[SWITCH]).await;
    for origin in ["http://192.168.1.10:4000", "null"] {
        let res = post(addr, CHECK, &[JSON, ("origin", origin)], b"{}".to_vec()).await;
        assert!(res.body.contains("Enter the proxy address first"), "{}", res.body);
        assert!(!res.headers.contains_key("access-control-allow-origin"), "{origin}");
        assert!(!res.headers.contains_key("access-control-allow-credentials"), "{origin}");
    }
    assert!(seen.lock().unwrap().is_empty());
}

/// A request: path, headers, body.
type Case<'a> = (&'a str, Vec<(&'a str, &'a str)>, &'a [u8]);

#[tokio::test]
async fn other_calls_still_reach_node() {
    let (addr, seen) = front(&[SWITCH]).await;
    let cases: Vec<Case> = vec![
        // Another method of the same service, and another service.
        ("/rpc/coc.v1.SettingService/UpdateSettings", vec![JSON], b"{}"),
        ("/rpc/coc.v1.ServerService/GetServer", vec![JSON], b"{}"),
        // The moved method, in a form that only Node speaks.
        (CHECK, vec![("content-type", "application/grpc-web+proto")], b"{}"),
    ];
    for (i, (path, headers, body)) in cases.iter().enumerate() {
        let res = post(addr, path, headers, body.to_vec()).await;
        assert_eq!(res.body, format!("node:{path}"), "case {i}");
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), i + 1, "case {i}");
        assert_eq!(&seen[i].1[..], *body, "case {i}: the body reaches Node whole");
    }
    // The conformance tests ask Node this way.
    let res = post(addr, &format!("{CHECK}?node"), &[JSON], b"{}".to_vec()).await;
    assert_eq!(res.body, format!("node:{CHECK}"));
}

/// The answers are those of connect-node, which
/// `rust-front-services.conformance.test.ts` compares.
#[tokio::test]
async fn wrong_calls_are_refused_here() {
    let (addr, seen) = front(&[SWITCH]).await;
    let gzip = ("content-encoding", "gzip");
    type Case<'a> = (Vec<(&'a str, &'a str)>, &'a [u8], u16, &'a str);
    let cases: Vec<Case> = vec![
        (vec![("content-type", "application/connect+json")], b"{}", 415, ""),
        (vec![("content-type", "text/plain")], b"{}", 415, ""),
        (vec![JSON, gzip], b"{}", 400, "decompression failed"),
        (vec![JSON, ("content-encoding", "zstd")], b"{}", 501, "supported encodings are gzip,br"),
        (vec![JSON, ("connect-timeout-ms", "soon")], b"{}", 400, "invalid connect timeout"),
        (vec![JSON], br#"{"baseUrl":5}"#, 400, "cannot decode field"),
        (vec![JSON], b"[]", 400, "cannot decode message"),
        (vec![JSON], b"not json", 400, "cannot decode message"),
        (
            vec![("content-type", "application/proto")],
            b"\x0a\x05\xff\xfe\xfd\xfc\xfb",
            500,
            "parse binary",
        ),
    ];
    for (headers, body, status, message) in cases {
        let res = post(addr, CHECK, &headers, body.to_vec()).await;
        assert_eq!(res.status, status, "{headers:?}");
        assert!(res.body.contains(message), "{headers:?}: {}", res.body);
    }
    let big = vec![b' '; services::MAX_BODY as usize + 1];
    let res = post(addr, CHECK, &[JSON], big).await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(seen.lock().unwrap().is_empty());
}

const FILES: (&str, &str) = ("COC_SERVICE_OWNER_FILE_SERVICE", "server");

/// A repo folder removed when dropped.
struct Folder(std::path::PathBuf);

impl Folder {
    fn new(name: &str) -> Folder {
        let path = std::env::temp_dir().join(format!("coc-server-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(path.join("src")).unwrap();
        std::fs::write(path.join("src/a.txt"), "héllo").unwrap();
        Folder(path)
    }

    fn repo(&self, id: &str) -> Repo {
        let root_path = self.0.to_str().unwrap().to_owned();
        Repo { id: id.to_owned(), root_path, ..Default::default() }
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn paths(seen: &Seen) -> Vec<String> {
    seen.lock().unwrap().drain(..).map(|(path, _)| path).collect()
}

#[tokio::test]
async fn reads_repo_files_in_the_folder_node_names() {
    let folder = Folder::new("reads");
    let (node, seen) = fake_node(vec![folder.repo("r")]).await;
    let addr = front_of(node, &[FILES]).await;
    let list = |body: &'static str| post(addr, LIST_FILES, &[JSON], body.as_bytes().to_vec());

    let res = list(r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"depth":2}"#).await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(
        res.body,
        r#"{"files":[{"path":"src","name":"src","isDir":true},{"path":"src/a.txt","name":"a.txt","size":"6"}]}"#
    );
    // The folder is asked for on every call.
    let res =
        list(r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"path":"/src/","recursive":true}"#)
            .await;
    assert_eq!(res.body, r#"{"files":[{"path":"src/a.txt","name":"a.txt"}]}"#);
    assert_eq!(paths(&seen), [LIST_REPOS, LIST_REPOS]);

    let root = Root { kind: RootKind::Repo as i32, id: "r".into(), name: String::new() };
    let req = GetFileRequest { root: Some(root), path: "src/a.txt".into(), ..Default::default() };
    let proto = [("content-type", "application/proto")];
    let res = post(addr, GET_FILE, &proto, req.encode_to_vec()).await;
    let res = GetFileResponse::decode(res.body.as_bytes()).unwrap();
    assert_eq!((res.content.as_str(), res.mime_type.as_str()), ("héllo", "text/plain"));
    assert_eq!(res.file.unwrap().size, 6);

    let res = list(r#"{"root":{"kind":"ROOT_KIND_REPO","id":"other"}}"#).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
    assert_eq!(res.body, r#"{"code":"not_found","message":"Unknown repo: other"}"#);
    assert_eq!(paths(&seen), [LIST_REPOS, LIST_REPOS]);
}

#[tokio::test]
async fn refuses_paths_that_leave_the_repo() {
    let folder = Folder::new("refuses");
    let (node, seen) = fake_node(vec![folder.repo("r")]).await;
    let addr = front_of(node, &[FILES]).await;
    for path in ["..", "../x", "src/../../x", r"src\\..\\a", "/.."] {
        for method in [LIST_FILES, GET_FILE] {
            let body =
                format!(r#"{{"root":{{"kind":"ROOT_KIND_REPO","id":"r"}},"path":"{path}"}}"#);
            let res = post(addr, method, &[JSON], body.into_bytes()).await;
            assert_eq!(res.status, StatusCode::BAD_REQUEST, "{method} {path}: {}", res.body);
            assert!(res.body.contains("directory traversal not allowed"), "{}", res.body);
        }
    }
    assert!(paths(&seen).is_empty(), "refused before the repo is looked up");
}

#[tokio::test]
async fn other_file_requests_go_to_node() {
    let folder = Folder::new("others");
    let (node, seen) = fake_node(vec![folder.repo("r")]).await;
    let addr = front_of(node, &[FILES]).await;
    let method = "/rpc/coc.v1.FileService/RunCanvas";
    let body = r#"{"root":{"kind":"ROOT_KIND_ARTIFACTS"},"openExtension":{}}"#;
    let res = post(addr, method, &[JSON], body.as_bytes().to_vec()).await;
    assert_eq!(res.body, format!("node:{method}"));
    assert_eq!(paths(&seen), [method]);
}

#[tokio::test]
async fn answered_file_requests_do_not_go_to_node() {
    let folder = Folder::new("answered");
    let (node, seen) = fake_node(vec![folder.repo("r")]).await;
    let addr = front_of(node, &[FILES]).await;
    for (method, body) in [
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_NOTES","id":"r"}}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_PROJECT_FILES","id":"r"}}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_TASKS","id":"r"}}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_ARTIFACTS","id":"r"}}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"noteChats":true}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"recursive":true}"#),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"path":"/.","recursive":true}"#),
        (LIST_FILES, "{}"),
        (LIST_FILES, r#"{"root":{"kind":"ROOT_KIND_REPO"}}"#),
        // A kind this version of the messages does not have.
        (LIST_FILES, r#"{"root":{"kind":99,"id":"r"}}"#),
        (GET_FILE, r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"path":"/"}"#),
        (
            GET_FILE,
            r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"},"path":"a","view":"FILE_VIEW_PREVIEW"}"#,
        ),
        (GET_FILE, r#"{"root":{"kind":"ROOT_KIND_SERVER"},"path":"/etc/hosts"}"#),
        ("/rpc/coc.v1.FileService/UpdateFile", r#"{"root":{"kind":"ROOT_KIND_NOTES","id":"r"}}"#),
        ("/rpc/coc.v1.FileService/RevealFile", r#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"}}"#),
    ] {
        let res = post(addr, method, &[JSON], body.as_bytes().to_vec()).await;
        assert_ne!(res.body, format!("node:{method}"), "{body}");
        // It may ask Node where the files are, never for the call itself.
        assert!(!paths(&seen).iter().any(|path| path == method), "{body}");
    }
}

#[tokio::test]
async fn a_repo_folder_needs_the_node_server() {
    let body = br#"{"root":{"kind":"ROOT_KIND_REPO","id":"r"}}"#.to_vec();
    // Bound and never listening: refuses, and no other test can get the port.
    let gone = TcpSocket::new_v4().unwrap();
    gone.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = front_of(gone.local_addr().unwrap(), &[FILES]).await;
    let res = post(addr, LIST_FILES, &[JSON], body.clone()).await;
    assert_eq!(res.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(res.body, r#"{"code":"unavailable","message":"the CoC server is not reachable"}"#);
    // An answer to ListRepos this front cannot read is an error, not Node's turn.
    let (addr, seen) = front(&[FILES]).await;
    let res = post(addr, LIST_FILES, &[JSON], body).await;
    assert_eq!(res.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(res.body.contains("asking Node for the repo folder failed"), "{}", res.body);
    assert_eq!(paths(&seen), [LIST_REPOS]);
}

/// A front with the routes of `registry` before a fake Node server.
async fn front_with(registry: Registry) -> (SocketAddr, Seen) {
    let (node, seen) = fake_node(Vec::new()).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, ready) = watch::channel(Readiness::Ready(node));
    std::mem::forget(tx);
    let local = Arc::new(OnceLock::from(registry));
    tokio::spawn(proxy::serve_with(listener, HeaderValue::from_static("s"), ready, local));
    (addr, seen)
}

#[tokio::test]
async fn a_plain_route_takes_only_its_own_requests() {
    let mut registry = Registry::default();
    let handler = |State(greeting): State<&'static str>,
                   Path((a, b)): Path<(String, String)>,
                   Query(query): Query<Vec<(String, String)>>,
                   proxy::Whole(body): proxy::Whole| async move {
        format!("{greeting} {a} {b} {query:?} {}", body.len())
    };
    registry.serve(Method::POST, "/api/x/{a}/y/{b}", handler, "hello");
    assert_eq!(registry.methods(), ["POST /api/x/{a}/y/{b}"]);
    let tally = registry.tally();
    let (addr, seen) = front_with(registry).await;

    let origin = ("origin", "http://localhost:4000");
    let res = post(addr, "/api/x/a%2Fb/y/c?q=1&q=2", &[origin], b"four".to_vec()).await;
    assert_eq!(res.body, r#"hello a/b c [("q", "1"), ("q", "2")] 4"#);
    assert_eq!(res.headers["access-control-allow-origin"], "http://localhost:4000");
    assert_eq!(res.headers["access-control-allow-headers"], "Authorization, Content-Type");
    // More than axum takes unless told otherwise.
    let res = post(addr, "/api/x/a/y/c", &[], vec![b' '; 3 << 20]).await;
    assert_eq!(res.body, "hello a c [] 3145728");
    let big = vec![b' '; services::MAX_BODY as usize + 1];
    let res = post(addr, "/api/x/a/y/c", &[], big).await;
    assert_eq!(res.status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(paths(&seen).is_empty());
    assert_eq!(tally.take()["POST /api/x/{a}/y/{b}"].answered, 3);

    // Another address, a phone, and an upgrade.
    for path in ["/api/x/a/y/c/", "/api/x/a/y", "/api/x/a/z/c"] {
        assert_eq!(post(addr, path, &[], Vec::new()).await.body, format!("node:{path}"));
    }
    let path = "/api/x/a/y/c";
    let phone = ("x-coc-phone", "1");
    assert_eq!(post(addr, path, &[phone], Vec::new()).await.body, format!("node:{path}"));
    let upgrade = [("connection", "upgrade"), ("upgrade", "other")];
    assert_eq!(post(addr, path, &upgrade, Vec::new()).await.status, StatusCode::NOT_FOUND);
    let to_node = paths(&seen);
    assert_eq!(to_node.len(), 4);
    assert!(tally.take().is_empty());
}

/// `/mcp` has every method, also `HEAD`, and no page may read it. The
/// dashboard is at each address that no API has.
#[tokio::test]
async fn programs_and_pages_are_answered_in_their_own_way() {
    let mut registry = Registry::default();
    for method in [Method::GET, Method::HEAD] {
        registry.serve_programs(
            method,
            "/mcp",
            |method: Method| async move { method.to_string() },
            (),
        );
    }
    registry.serve_pages(|uri: hyper::Uri| async move { format!("page {}", uri.path()) }, ());
    assert_eq!(registry.methods(), ["GET /*", "GET /mcp", "HEAD /mcp"]);
    let (addr, seen) = front_with(registry).await;
    let ask = |method: reqwest::Method, path: &'static str| async move {
        let asked = reqwest::Client::new().request(method, format!("http://{addr}{path}"));
        let res = asked.header("origin", "http://localhost:4000").send().await.unwrap();
        let headers = res.headers().clone();
        let length = headers["content-length"].to_str().unwrap().to_owned();
        let for_pages = headers.contains_key("access-control-allow-origin");
        (length, for_pages, res.text().await.unwrap())
    };
    let answer = |length: &str, for_pages, body: &str| (length.into(), for_pages, body.into());
    assert_eq!(ask(reqwest::Method::GET, "/mcp").await, answer("3", false, "GET"));
    assert_eq!(ask(reqwest::Method::HEAD, "/mcp").await, answer("4", false, ""));
    assert_eq!(ask(reqwest::Method::GET, "/a/b").await, answer("9", true, "page /a/b"));
    assert_eq!(ask(reqwest::Method::HEAD, "/a/b").await, answer("9", true, ""));
    assert!(paths(&seen).is_empty());
    ask(reqwest::Method::GET, "/api/other").await;
    ask(reqwest::Method::POST, "/a/b").await;
    assert_eq!(paths(&seen), ["/api/other", "/a/b"]);
}

#[test]
fn the_registry_knows_its_plain_routes() {
    let mut registry = Registry::default();
    registry.serve(Method::GET, "/api/x/{id}/y", || async { "here" }, ());
    let has = |method: Method, uri: &str| registry.has_route(&method, &uri.parse().unwrap());
    assert!(has(Method::GET, "/api/x/1/y?z=/"));
    for (method, uri) in [
        (Method::POST, "/api/x/1/y"),
        (Method::GET, "/api/x/1"),
        (Method::GET, "/api/x/1/y/"),
        (Method::GET, "/api/x/1/z"),
    ] {
        assert!(!has(method, uri), "{uri}");
    }
}

#[tokio::test]
async fn other_methods_of_a_plain_route_reach_node() {
    let mut registry = Registry::default();
    registry.serve(Method::GET, "/api/x", || async { "here" }, ());
    let (addr, seen) = front_with(registry).await;
    for (method, here) in
        [("GET", true), ("HEAD", false), ("POST", false), ("OPTIONS", false), ("DELETE", false)]
    {
        let url = format!("http://{addr}/api/x");
        let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
        let asked = reqwest::Client::new().request(method.clone(), url).send().await.unwrap();
        assert_eq!(asked.status(), 200);
        assert_eq!(paths(&seen).is_empty(), here, "{method}");
        assert_eq!(asked.headers().get("allow"), None, "{method}");
    }
}
