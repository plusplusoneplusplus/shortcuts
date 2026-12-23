//! One extension's own folder on a private loopback port, so a canvas page
//! that an extension gives as a `file://` URL opens like any other loopback
//! canvas: with its own origin, and with no way to read files outside the
//! extension folder.

use std::convert::Infallible;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;

use bytes::Bytes;
use http_body_util::Full;
use hyper::header::{
    HeaderValue, CACHE_CONTROL, CONTENT_LENGTH, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS,
};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::sync::oneshot;

use crate::language_servers::runtimes::native_realpath;
use crate::language_servers::uri_mapping::{
    decode_uri_component, encode_uri_component, file_url_to_path, PathFlavor,
};

/// The folder's server; it starts with the first page and stops when dropped.
pub struct FilePages {
    extension_dir: String,
    running: Option<Running>,
}

struct Running {
    root: PathBuf,
    port: u16,
    stop: Option<oneshot::Sender<()>>,
    thread: Option<thread::JoinHandle<()>>,
}

/// Nothing is served any more once this returns.
impl Drop for Running {
    fn drop(&mut self) {
        self.stop.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl FilePages {
    pub fn new(extension_dir: String) -> Self {
        Self { extension_dir, running: None }
    }

    /// Maps a `file://` URL inside the extension folder to its loopback HTTP
    /// URL. Other URLs pass through unchanged; a `file://` URL anywhere else
    /// is refused.
    pub fn resolve(&mut self, url: &str) -> Result<String, String> {
        if !url.get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:")) {
            return Ok(url.to_owned());
        }
        let flavor = PathFlavor { win32: cfg!(windows), cwd: "" };
        let parsed = url::Url::parse(url).ok();
        let file = file_url_to_path(flavor, url).and_then(|path| native_realpath(&path));
        let (Some(parsed), Some(file)) = (parsed, file) else {
            return Err(format!("Canvas page is not a readable file: {url}"));
        };
        let running = self.start().map_err(|error| error.to_string())?;
        let relative = Path::new(&file)
            .strip_prefix(&running.root)
            .map_err(|_| "Canvas file pages must be inside the extension folder.".to_owned())?;
        let relative: Vec<String> = relative
            .components()
            .map(|part| encode_uri_component(&part.as_os_str().to_string_lossy()))
            .collect();
        let mut page = format!("http://127.0.0.1:{}/{}", running.port, relative.join("/"));
        if let Some(query) = parsed.query().filter(|query| !query.is_empty()) {
            page.push_str(&format!("?{query}"));
        }
        if let Some(fragment) = parsed.fragment().filter(|fragment| !fragment.is_empty()) {
            page.push_str(&format!("#{fragment}"));
        }
        Ok(page)
    }

    /// Stop serving and close every connection.
    pub fn stop(&mut self) {
        self.running = None;
    }

    fn start(&mut self) -> io::Result<&Running> {
        let running = match self.running.take() {
            Some(running) => running,
            None => {
                let root = native_realpath(&self.extension_dir)
                    .ok_or_else(|| io::Error::other("The extension folder is gone."))?;
                serve(PathBuf::from(root))?
            }
        };
        Ok(self.running.insert(running))
    }
}

fn serve(root: PathBuf) -> io::Result<Running> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let runtime = tokio::runtime::Builder::new_current_thread().enable_io().build()?;
    let (stop, mut stopped) = oneshot::channel::<()>();
    let folder: Arc<Path> = Arc::from(root.as_path());
    let thread = thread::Builder::new().name("canvas-pages".into()).spawn(move || {
        // Dropping the runtime with this closure closes its connections.
        runtime.block_on(async move {
            let Ok(listener) = tokio::net::TcpListener::from_std(listener) else { return };
            loop {
                let stream = tokio::select! {
                    _ = &mut stopped => return,
                    accepted = listener.accept() => match accepted {
                        Ok((stream, _)) => stream,
                        Err(_) => {
                            tokio::task::yield_now().await;
                            continue;
                        }
                    },
                };
                let folder = Arc::clone(&folder);
                tokio::spawn(async move {
                    let service = service_fn(move |request: hyper::Request<_>| {
                        let response = page(&folder, request.method(), request.uri().path());
                        async move { Ok::<_, Infallible>(response) }
                    });
                    let _ =
                        http1::Builder::new().serve_connection(TokioIo::new(stream), service).await;
                });
            }
        });
    })?;
    Ok(Running { root, port, stop: Some(stop), thread: Some(thread) })
}

fn deny(status: StatusCode) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::default());
    *response.status_mut() = status;
    response.headers_mut().insert(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    response
}

fn page(root: &Path, method: &Method, path: &str) -> Response<Full<Bytes>> {
    if method != Method::GET && method != Method::HEAD {
        return deny(StatusCode::METHOD_NOT_ALLOWED);
    }
    let pathname = url::Url::parse(&format!("http://127.0.0.1{path}"))
        .ok()
        .and_then(|url| decode_uri_component(url.path()));
    let Some(pathname) = pathname else { return deny(StatusCode::NOT_FOUND) };
    if pathname.contains('\0') {
        return deny(StatusCode::BAD_REQUEST);
    }
    let Some(file) = file_in(root, &pathname) else { return deny(StatusCode::NOT_FOUND) };
    let Ok(content) = std::fs::read(&file) else { return deny(StatusCode::NOT_FOUND) };
    let length = content.len();
    let body = if method == Method::HEAD { Bytes::new() } else { Bytes::from(content) };
    let mut response = Response::new(Full::new(body));
    let headers = response.headers_mut();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(mime_type(&file)));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(length));
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

/// The regular file `pathname` names below `root` (a folder's
/// `index.html`), with every link resolved.
fn file_in(root: &Path, pathname: &str) -> Option<PathBuf> {
    let inside = |path: &str| {
        let real = PathBuf::from(native_realpath(path)?);
        real.starts_with(root).then_some(real)
    };
    let mut target = inside(&format!("{}/{pathname}", root.display()))?;
    if target.is_dir() {
        target = inside(&target.join("index.html").to_string_lossy())?;
    }
    target.is_file().then_some(target)
}

fn mime_type(file: &Path) -> &'static str {
    let extension = file.extension().map(|e| e.to_string_lossy().to_ascii_lowercase());
    match extension.as_deref() {
        Some("html" | "htm") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        Some("md") => "text/markdown; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("wasm") => "application/wasm",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpStream;

    use super::*;
    use crate::language_servers::uri_mapping::path_to_file_url;

    fn request(port: u16, method: &str, path: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        let head =
            format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
        stream.write_all(head.as_bytes()).unwrap();
        let mut answer = String::new();
        stream.read_to_string(&mut answer).unwrap();
        answer
    }

    fn file_url(path: &Path) -> String {
        let flavor = PathFlavor { win32: cfg!(windows), cwd: "" };
        path_to_file_url(flavor, &path.to_string_lossy()).unwrap()
    }

    #[test]
    fn serves_the_extension_folder_only() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("my-extension");
        fs::create_dir_all(folder.join("dist/assets")).unwrap();
        fs::write(folder.join("dist/index.html"), "index page").unwrap();
        fs::write(folder.join("dist/my page.html"), "spaced").unwrap();
        fs::write(folder.join("dist/assets/app.js"), "console.log(1)").unwrap();
        fs::write(tmp.path().join("secret.txt"), "secret").unwrap();
        let mut pages = FilePages::new(folder.to_string_lossy().into_owned());

        assert_eq!(pages.resolve("http://localhost:3000/x").unwrap(), "http://localhost:3000/x");
        assert!(pages.running.is_none());

        let index = file_url(&folder.join("dist").join("index.html"));
        let url = pages.resolve(&format!("{index}?a=1#top")).unwrap();
        let port = pages.running.as_ref().unwrap().port;
        assert_eq!(url, format!("http://127.0.0.1:{port}/dist/index.html?a=1#top"));
        let answer = request(port, "GET", "/dist/index.html?a=1");
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        assert!(answer.ends_with("index page"));
        let lower = answer.to_ascii_lowercase();
        assert!(lower.contains("content-type: text/html; charset=utf-8"));
        assert!(lower.contains("cache-control: no-store"));
        assert!(lower.contains("x-content-type-options: nosniff"));
        assert!(request(port, "GET", "/dist/").ends_with("index page"));
        assert!(request(port, "GET", "/dist/assets/app.js").contains("text/javascript"));
        let spaced = pages.resolve(&file_url(&folder.join("dist").join("my page.html"))).unwrap();
        assert!(spaced.ends_with("/dist/my%20page.html"));
        assert!(request(port, "GET", "/dist/my%20page.html").ends_with("spaced"));
        let head = request(port, "HEAD", "/dist/index.html");
        assert!(head.to_ascii_lowercase().contains("content-length: 10"));
        assert!(head.ends_with("\r\n\r\n"));

        for path in ["/..%2fsecret.txt", "/dist/%2e%2e/%2e%2e/secret.txt", "/missing.html", "/%ff"]
        {
            assert!(request(port, "GET", path).starts_with("HTTP/1.1 404"), "{path}");
        }
        assert!(request(port, "GET", "/a%00b").starts_with("HTTP/1.1 400"));
        assert!(request(port, "POST", "/dist/index.html").starts_with("HTTP/1.1 405"));

        let outside = pages.resolve(&file_url(&tmp.path().join("secret.txt"))).unwrap_err();
        assert!(outside.contains("inside the extension folder"));
        let missing = pages.resolve(&file_url(&folder.join("nope.html"))).unwrap_err();
        assert!(missing.contains("not a readable file"));

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(tmp.path().join("secret.txt"), folder.join("link.txt"))
                .unwrap();
            assert!(request(port, "GET", "/link.txt").starts_with("HTTP/1.1 404"));
            assert!(pages.resolve(&file_url(&folder.join("link.txt"))).is_err());
        }
    }

    #[test]
    fn stops_serving() {
        let tmp = tempfile::tempdir().unwrap();
        // A body no other server can hold: once stopped, the port is free and
        // a test running at the same time may be given it, so "nothing
        // listens" is not something this test can promise. What it can
        // promise is that this folder is no longer served there.
        let marker = format!("served from {}", tmp.path().display());
        fs::write(tmp.path().join("a.html"), &marker).unwrap();
        let mut pages = FilePages::new(tmp.path().to_string_lossy().into_owned());
        pages.resolve(&file_url(&tmp.path().join("a.html"))).unwrap();
        let port = pages.running.as_ref().unwrap().port;
        assert!(request(port, "GET", "/a.html").ends_with(&marker));
        pages.stop();
        assert!(pages.running.is_none());
        let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) else { return };
        // Something else owns the port now: it must not be our server.
        stream.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
        let _ = stream.write_all(b"GET /a.html HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        assert!(!answer.contains(&marker), "port {port} still serves the stopped folder");
    }
}
