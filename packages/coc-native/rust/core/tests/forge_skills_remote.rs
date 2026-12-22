//! The real [`NodeRemote`] against a local HTTP server and the shell: the
//! headers it sends, redirects (downloads only), the `HTTP <status>: <body>`
//! errors forge's `http-utils` threw, and Node `exec`'s failure text.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread;

use coc_native_core::forge_skills::remote::{NodeRemote, Remote};
use serde_json::json;

/// Serves `routes` (path -> raw response head and body) and records request heads.
fn serve(
    routes: impl FnOnce(&str) -> Vec<(&'static str, String)>,
) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let routes = routes(&base);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let path = head.split_whitespace().nth(1).unwrap_or("").to_owned();
            log.lock().unwrap().push(head.to_lowercase());
            let reply = routes
                .iter()
                .find(|(p, _)| *p == path)
                .map(|(_, r)| r.clone())
                .unwrap_or_else(|| response(404, "", "not here"));
            stream.write_all(reply.as_bytes()).unwrap();
        }
    });
    (base, seen)
}

fn response(status: u16, extra: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n{extra}\r\n{body}",
        body.len()
    )
}

#[test]
fn get_json_sends_the_old_headers_and_reports_status_errors() {
    let long = "x".repeat(300);
    let (base, seen) = serve(|base| {
        vec![
            ("/ok", response(200, "", r#"{"name":"SKILL.md"}"#)),
            ("/denied", response(403, "", r#"{"message":"rate limited"}"#)),
            ("/long", response(500, "", &long)),
            ("/moved", response(302, &format!("Location: {base}/ok\r\n"), "")),
        ]
    });
    let remote = NodeRemote;
    assert_eq!(remote.get_json(&format!("{base}/ok")).unwrap(), json!({ "name": "SKILL.md" }));
    // httpGetJson swallowed its own `message` throw, so the body is the message.
    assert_eq!(
        remote.get_json(&format!("{base}/denied")).unwrap_err(),
        r#"HTTP 403: {"message":"rate limited"}"#
    );
    assert_eq!(
        remote.get_json(&format!("{base}/long")).unwrap_err(),
        format!("HTTP 500: {}", "x".repeat(200))
    );
    // No redirects for JSON.
    assert_eq!(remote.get_json(&format!("{base}/moved")).unwrap_err(), "HTTP 302: ");
    let head = seen.lock().unwrap()[0].clone();
    assert!(head.contains("user-agent: pipeline-core"), "{head}");
    assert!(head.contains("accept: application/json"), "{head}");
}

#[test]
fn download_follows_redirects_up_to_five() {
    let (base, _) = serve(|base| {
        let hop = |to: &str| response(302, &format!("Location: {base}{to}\r\n"), "");
        vec![
            ("/file", response(200, "", "content é")),
            ("/hop", hop("/file")),
            ("/gone", response(410, "", "gone")),
            ("/l1", hop("/l2")),
            ("/l2", hop("/l3")),
            ("/l3", hop("/l4")),
            ("/l4", hop("/l5")),
            ("/l5", hop("/l6")),
            ("/l6", response(200, "", "too far")),
        ]
    });
    let remote = NodeRemote;
    assert_eq!(remote.download(&format!("{base}/file")).unwrap(), "content é");
    assert_eq!(remote.download(&format!("{base}/hop")).unwrap(), "content é");
    assert_eq!(remote.download(&format!("{base}/gone")).unwrap_err(), "HTTP 410: gone");
    assert_eq!(remote.download(&format!("{base}/l1")).unwrap_err(), "Too many redirects (max: 5)");
}

#[cfg(unix)]
#[test]
fn exec_reads_like_node_exec() {
    let remote = NodeRemote;
    assert_eq!(remote.exec("echo '[1]'").unwrap(), "[1]\n");
    assert_eq!(
        remote.exec("echo nope 1>&2; exit 2").unwrap_err(),
        "Command failed: echo nope 1>&2; exit 2\nnope\n"
    );
}
