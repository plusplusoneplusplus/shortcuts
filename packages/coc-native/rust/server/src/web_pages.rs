//! The dashboard (`COC_STORE_OWNER_WEB_PAGES=server`): its page, its scripts
//! and other files, and the icon; for `node` it is coc's `server/router.ts`
//! with `server/spa/`. Every address that is not an API's gets the page, which
//! reads the address itself.
//!
//! The script and the style are at `/assets/bundle.<hash>.<ext>` and kept by
//! browsers for good, since another build has another address. Files of text
//! go out compressed, each compressed once. Node names the folder of the built
//! dashboard with `open` before it takes requests.
//!
//! What browsers may send to this server (preflights) is answered here too.
//!
//! `/api/health` stays Node's while there is a Node server: it says that both
//! are up.

use std::collections::HashMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use coc_base::logging::hostname;
use coc_base::store_owner::StoreId;
use coc_native_core::preferences::read_global_preferences;
use http_body_util::{BodyExt, Full};
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Response, StatusCode, Uri};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::OnceCell;

use crate::calls::Compression;
use crate::internal::{self, ChannelError, ErrorCode};
use crate::live_config::{LiveConfig, NOT_OPEN};
use crate::phone_ports::{decoded_path, invalid_address};
use crate::proxy::{self, ProxyBody};
use crate::services::{server_info, HttpCall, Registry};

/// The route of every address that [`is_page`].
pub const EVERY_PAGE: &str = "/*";
const ICON: &str = "/icon.svg";
/// What other parts of the server answer.
const APIS: [&str; 4] = ["/api/", "/rpc/", "/remote/", "/__coc_internal/"];
pub const MCP: &str = "/mcp";

const FOR_GOOD: &str = "public, max-age=31536000, immutable";
/// Smaller bodies go out as they are.
const COMPRESS_MIN_BYTES: usize = 1024;
/// Much smaller output takes brotli half a minute for the dashboard's script.
const BROTLI_QUALITY: i32 = 5;

/// Text that is compressed.
const TEXT_TYPES: [(&str, &str); 6] = [
    ("js", "application/javascript; charset=utf-8"),
    ("mjs", "application/javascript; charset=utf-8"),
    ("css", "text/css; charset=utf-8"),
    ("json", "application/json; charset=utf-8"),
    ("svg", "image/svg+xml"),
    ("map", "application/json; charset=utf-8"),
];
const OTHER_TYPES: [(&str, &str); 12] = [
    ("html", "text/html; charset=utf-8"),
    ("png", "image/png"),
    ("ico", "image/x-icon"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("pdf", "application/pdf"),
    ("woff", "font/woff"),
    ("woff2", "font/woff2"),
    ("ttf", "font/ttf"),
    ("md", "text/markdown; charset=utf-8"),
];

/// Whether a request is for the dashboard: a read of an address that no API
/// has, however the address is written.
pub fn is_page(method: &Method, uri: &Uri) -> bool {
    let path = uri.path().replace('\\', "/");
    let of_an_api = |path: &str| path == MCP || APIS.iter().any(|api| path.starts_with(api));
    matches!(*method, Method::GET | Method::HEAD)
        && !of_an_api(&path)
        && !decoded_path(&path).is_some_and(|path| of_an_api(&path))
}

/// Node's `open`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Options {
    /// Where the language is saved.
    data_dir: PathBuf,
    /// The built dashboard.
    dist: PathBuf,
    /// The address that the server listens on.
    host: String,
}

/// A file of text as it was read last.
struct TextFile {
    modified: SystemTime,
    body: Bytes,
    hash: OnceLock<String>,
    gzip: OnceCell<Bytes>,
    brotli: OnceCell<Bytes>,
}

impl TextFile {
    /// Part of the address of the script and the style.
    fn hash(&self) -> &str {
        self.hash.get_or_init(|| short_hash(&[&self.body]))
    }
}

#[derive(Clone)]
pub struct WebPages {
    live: LiveConfig,
    options: Arc<OnceLock<Options>>,
    files: Arc<Mutex<HashMap<PathBuf, Arc<TextFile>>>>,
    /// Pages that a browser kept from an earlier start are stale.
    start: Arc<str>,
}

impl WebPages {
    pub fn new(live: LiveConfig) -> Self {
        let start = uuid::Uuid::new_v4().to_string().into();
        Self { live, options: Arc::default(), files: Arc::default(), start }
    }

    /// `dist` is the built dashboard, `host` the address that the server
    /// listens on; the language is saved in `data_dir`.
    pub fn open(&self, data_dir: PathBuf, dist: PathBuf, host: &str) -> Result<(), String> {
        let options = Options { data_dir, dist, host: host.to_owned() };
        match *self.options.get_or_init(|| options.clone()) == options {
            true => Ok(()),
            false => Err("the dashboard is open with other settings".into()),
        }
    }

    /// Serve `open`.
    pub fn register(&self, registry: &mut internal::Registry) {
        let pages = self.clone();
        registry.register(StoreId::WebPages.as_str(), "open", move |body| {
            let pages = pages.clone();
            async move {
                let Options { data_dir, dist, host } = internal::argument(body)?;
                let opened = pages.open(data_dir, dist, &host);
                let failed = |message| ChannelError::new(ErrorCode::Internal, message);
                opened.map(|()| Value::Null).map_err(failed)
            }
        });
    }

    /// Answer the requests for the dashboard, and the preflights.
    pub fn serve(&self, registry: &mut Registry) {
        registry.answer_preflights();
        let pages = self.clone();
        registry.register_http(Method::GET, EVERY_PAGE, move |call| {
            let pages = pages.clone();
            async move {
                pages.answer(&call).await.unwrap_or_else(|error| {
                    eprintln!("[coc-server] serving {} failed: {error}", call.path);
                    let body = json!({ "error": format!("The dashboard can't be shown: {error}") });
                    let mut res = Response::new(full(body.to_string().into()));
                    *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                    set(&mut res, header::CONTENT_TYPE, "application/json; charset=utf-8");
                    res
                })
            }
        });
    }

    async fn answer(&self, call: &HttpCall) -> Result<Response<ProxyBody>, String> {
        let Some(path) = decoded_path(&call.path.replace('\\', "/")) else {
            return Ok(invalid_address(false));
        };
        let options = self.options.get().ok_or("the Node server has not opened it yet")?;
        if path == ICON {
            let mut res = Response::new(full(icon(&hostname()).into()));
            set(&mut res, header::CONTENT_TYPE, "image/svg+xml");
            set(&mut res, header::CACHE_CONTROL, "public, max-age=86400");
            return Ok(res);
        }
        if let Some((hash, kind)) = bundle_address(&path) {
            let file = self.bundle(options, kind).await?;
            // Another build's address gets this one's file, not to be kept.
            let cache = if hash == file.hash() { FOR_GOOD } else { "no-cache" };
            let etag = format!("\"{}\"", file.hash());
            return text_answer(&file, type_of(kind, &TEXT_TYPES), cache, &etag, &call.headers)
                .await;
        }
        if let Some(file) = inside(&options.dist, &path) {
            if let Some(answer) = self.file(file, &call.headers).await? {
                return Ok(answer);
            }
        }
        self.page(options, &call.headers).await
    }

    /// A file of the dashboard; `None` when there is none.
    async fn file(
        &self,
        path: PathBuf,
        request: &HeaderMap,
    ) -> Result<Option<Response<ProxyBody>>, String> {
        let end = path.extension().map(|end| end.to_string_lossy().to_ascii_lowercase());
        let end = end.unwrap_or_default();
        let is_text = TEXT_TYPES.iter().any(|(text, _)| *text == end);
        if is_text {
            let Some(file) = self.read(path).await? else { return Ok(None) };
            let modified = file.modified.duration_since(UNIX_EPOCH).unwrap_or_default();
            let etag = format!("\"{:x}-{:x}\"", file.body.len(), modified.as_millis());
            let kind = type_of(&end, &TEXT_TYPES);
            return text_answer(&file, kind, "public, max-age=3600", &etag, request)
                .await
                .map(Some);
        }
        let body = blocking(move || {
            let is_file = std::fs::metadata(&path).is_ok_and(|found| found.is_file());
            is_file.then(|| std::fs::read(&path)).transpose()
        });
        let Some(body) = body.await? else { return Ok(None) };
        let mut res = Response::new(full(body.into()));
        set(&mut res, header::CONTENT_TYPE, type_of(&end, &OTHER_TYPES));
        set(&mut res, header::CACHE_CONTROL, "public, max-age=3600");
        set(&mut res, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
        Ok(Some(res))
    }

    async fn page(
        &self,
        options: &Options,
        request: &HeaderMap,
    ) -> Result<Response<ProxyBody>, String> {
        let css = self.bundle(options, "css").await?;
        let js = self.bundle(options, "js").await?;
        let snapshot = self.live.snapshot().ok_or(NOT_OPEN)?;
        let preferences = options.data_dir.join("preferences.json");
        let language = blocking(move || {
            let saved = read_global_preferences(&preferences.to_string_lossy());
            Ok(saved.get("language").and_then(|value| value.as_str()).unwrap_or("auto").to_owned())
        })
        .await?;
        let version = |shown: &str| {
            let parts = [css.hash(), js.hash(), &*self.start, shown];
            format!("\"{}\"", short_hash(&parts.map(str::as_bytes)))
        };
        let etag = version(&format!("{}:{language}", snapshot.revision));
        let mut res = if has_seen(request, &etag) {
            not_modified()
        } else {
            let features = server_info::features(&snapshot.config).stringify().unwrap_or_default();
            let html = Page {
                name: &server_info::server_name(&snapshot.config, &hostname()),
                host: &options.host,
                language: &language,
                features: &features,
                css: css.hash(),
                js: js.hash(),
                version: &version(""),
                // `/api/health` tells an open page the same id.
                build: &build_of(&css, &js),
            };
            let mut res = Response::new(full(html.html().into()));
            set(&mut res, header::CONTENT_TYPE, "text/html; charset=utf-8");
            res
        };
        set(&mut res, header::ETAG, &etag);
        set(&mut res, header::CACHE_CONTROL, "no-cache");
        // Only CoC's own pages may show the dashboard in a frame.
        set(&mut res, header::CONTENT_SECURITY_POLICY, "frame-ancestors 'self'");
        set(&mut res, header::X_FRAME_OPTIONS, "SAMEORIGIN");
        Ok(res)
    }

    /// The id of the built dashboard, which an open page compares with its own.
    pub async fn build_id(&self) -> Result<String, String> {
        let options = self.options.get().ok_or("the dashboard is not open yet")?;
        let css = self.bundle(options, "css").await?;
        let js = self.bundle(options, "js").await?;
        Ok(build_of(&css, &js))
    }

    /// The dashboard's script (`js`) or style (`css`).
    async fn bundle(&self, options: &Options, kind: &str) -> Result<Arc<TextFile>, String> {
        let path = options.dist.join(format!("bundle.{kind}"));
        let missing = format!("it is not built, {} is missing", path.display());
        self.read(path).await?.ok_or(missing)
    }

    /// The file as it is now; `None` when there is none.
    async fn read(&self, path: PathBuf) -> Result<Option<Arc<TextFile>>, String> {
        let files = self.files.clone();
        blocking(move || {
            let found = match std::fs::metadata(&path) {
                Ok(found) if found.is_file() => found,
                _ => return Ok(None),
            };
            let modified = found.modified()?;
            let lock = || files.lock().unwrap_or_else(PoisonError::into_inner);
            let known = lock().get(&path).filter(|known| known.modified == modified).cloned();
            if known.is_some() {
                return Ok(known);
            }
            let file = Arc::new(TextFile {
                modified,
                body: std::fs::read(&path)?.into(),
                hash: OnceLock::new(),
                gzip: OnceCell::new(),
                brotli: OnceCell::new(),
            });
            lock().insert(path, file.clone());
            Ok(Some(file))
        })
        .await
    }
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, String> {
    let done = tokio::task::spawn_blocking(work).await.map_err(|error| error.to_string())?;
    done.map_err(|error| error.to_string())
}

fn full(body: Bytes) -> ProxyBody {
    Full::new(body).map_err(|never| match never {}).boxed()
}

fn not_modified() -> Response<ProxyBody> {
    let mut res = Response::new(proxy::empty());
    *res.status_mut() = StatusCode::NOT_MODIFIED;
    res
}

fn set(res: &mut Response<ProxyBody>, name: HeaderName, value: &str) {
    let value = HeaderValue::from_str(value).expect("the dashboard's headers are plain text");
    res.headers_mut().insert(name, value);
}

/// The type a file is served with, by its extension in lower case.
pub fn content_type(end: &str) -> &'static str {
    let is_text = TEXT_TYPES.iter().any(|(text, _)| *text == end);
    type_of(end, if is_text { &TEXT_TYPES } else { &OTHER_TYPES })
}

fn type_of(end: &str, types: &[(&str, &'static str)]) -> &'static str {
    let known = types.iter().find(|(name, _)| *name == end);
    known.map_or("application/octet-stream", |(_, content_type)| content_type)
}

/// The first 16 digits of the SHA-256 of `parts`.
fn short_hash(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    parts.iter().for_each(|part| hash.update(part));
    hash.finalize()[..8].iter().map(|byte| format!("{byte:02x}")).collect()
}

fn has_seen(request: &HeaderMap, etag: &str) -> bool {
    request.get(header::IF_NONE_MATCH).is_some_and(|seen| seen.as_bytes() == etag.as_bytes())
}

fn build_of(css: &TextFile, js: &TextFile) -> String {
    short_hash(&[css.hash().as_bytes(), js.hash().as_bytes()])
}

/// The hash and the kind in `/assets/bundle.<hash>.css|js`.
fn bundle_address(path: &str) -> Option<(&str, &str)> {
    let (hash, kind) = path.strip_prefix("/assets/bundle.")?.split_once('.')?;
    let is_hash =
        hash.len() == 16 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    (is_hash && matches!(kind, "css" | "js")).then_some((hash, kind))
}

/// The file of `root` that `path` names; `None` for the page itself and for
/// anything outside.
fn inside(root: &Path, path: &str) -> Option<PathBuf> {
    if matches!(path, "/" | "/index.html") {
        return None;
    }
    let mut names = Vec::new();
    for name in path.split(|c| c == '/' || (cfg!(windows) && c == '\\')) {
        match name {
            "" | "." => {}
            ".." => {
                names.pop()?;
            }
            // A drive, or a stream of a file.
            name if cfg!(windows) && name.contains(':') => return None,
            name => names.push(name),
        }
    }
    (!names.is_empty()).then(|| root.join(names.iter().collect::<PathBuf>()))
}

/// How a client that sent `request` wants text compressed.
fn encoding_for(request: &HeaderMap) -> Option<&'static str> {
    let mut offered = HashMap::new();
    for value in request.get_all(header::ACCEPT_ENCODING) {
        for part in value.to_str().unwrap_or_default().split(',') {
            let mut params = part.split(';');
            let name = params.next().unwrap_or_default().trim().to_ascii_lowercase();
            let mut quality = params.filter_map(|param| {
                let (name, value) = param.split_once('=')?;
                let is_quality = name.trim().eq_ignore_ascii_case("q");
                is_quality.then(|| value.trim().parse::<f64>().ok()).flatten()
            });
            offered.insert(name, quality.next_back().unwrap_or(1.0));
        }
    }
    let takes = |name: &str| offered.get(name).or(offered.get("*")).is_some_and(|q| *q > 0.0);
    ["br", "gzip"].into_iter().find(|name| takes(name))
}

/// A file of text, compressed for a client that takes it so.
async fn text_answer(
    file: &TextFile,
    content_type: &str,
    cache: &str,
    etag: &str,
    request: &HeaderMap,
) -> Result<Response<ProxyBody>, String> {
    let compressible = file.body.len() >= COMPRESS_MIN_BYTES;
    let mut res = if has_seen(request, etag) {
        not_modified()
    } else {
        let encoding = encoding_for(request).filter(|_| compressible);
        let body = match encoding {
            Some("br") => file.brotli.get_or_try_init(|| brotli(file.body.clone())).await?,
            Some(_) => {
                let gzip = || async { Compression::Gzip.compress(&file.body).await.ok_or(()) };
                let failed = |()| "compressing it failed".to_owned();
                file.gzip.get_or_try_init(gzip).await.map_err(failed)?
            }
            None => &file.body,
        };
        let mut res = Response::new(full(body.clone()));
        set(&mut res, header::CONTENT_TYPE, content_type);
        if let Some(encoding) = encoding {
            set(&mut res, header::CONTENT_ENCODING, encoding);
        }
        res
    };
    if compressible {
        set(&mut res, header::VARY, "Accept-Encoding");
    }
    set(&mut res, header::ETAG, etag);
    set(&mut res, header::CACHE_CONTROL, cache);
    Ok(res)
}

pub async fn brotli(body: Bytes) -> Result<Bytes, String> {
    blocking(move || {
        let params = brotli::enc::BrotliEncoderParams {
            quality: BROTLI_QUALITY,
            size_hint: body.len(),
            ..Default::default()
        };
        let mut out = brotli::CompressorWriter::with_params(Vec::new(), 64 * 1024, &params);
        out.write_all(&body)?;
        Ok(out.into_inner().into())
    })
    .await
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// What the dashboard's page holds.
struct Page<'a> {
    name: &'a str,
    host: &'a str,
    language: &'a str,
    /// A JSON object.
    features: &'a str,
    css: &'a str,
    js: &'a str,
    version: &'a str,
    build: &'a str,
}

impl Page<'_> {
    fn html(&self) -> String {
        const HIGHLIGHT: &str = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0";
        let Self { language, css, js, build, .. } = self;
        let [name, host, version] = [self.name, self.host, self.version].map(escape_html);
        // Nothing in a string may end the script.
        let features = self.features.replace('<', "\\u003c");
        format!(
            r#"<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, interactive-widget=resizes-content">
    <title>CoC @ {name}</title>
    <link rel="icon" type="image/svg+xml" href="/icon.svg">
    <!-- highlight.js 11.9.0 — syntax highlighting (review editor) -->
    <link rel="stylesheet" href="{HIGHLIGHT}/styles/github.min.css" id="hljs-light">
    <link rel="stylesheet" href="{HIGHLIGHT}/styles/github-dark.min.css" id="hljs-dark" disabled>
    <script src="{HIGHLIGHT}/highlight.min.js"></script>
    <script src="{HIGHLIGHT}/languages/powershell.min.js"></script>
    <link rel="stylesheet" href="/assets/bundle.{css}.css">
</head>
<body>
    <div id="app-root"></div>
    <script>
        window.__DASHBOARD_CONFIG__ = {{
            apiBasePath: '/api',
            wsPath: '/ws',
            version: '{version}',
            buildId: '{build}',
            hostname: '{name}',
            bindAddress: '{host}',
            language: '{language}',
            features: {features}
        }};
    </script>
    <script src="/assets/bundle.{js}.js"></script>
</body>
</html>"#
        )
    }
}

/// The icon in this computer's own two colors, which tell the tabs of several
/// servers apart.
fn icon(host: &str) -> String {
    let hash = host.encode_utf16().fold(5381_i32, |hash, unit| {
        hash.wrapping_shl(5).wrapping_add(hash).wrapping_add(i32::from(unit))
    });
    let hue = hash.unsigned_abs() % 360;
    let color = |hue: u32| format!("hsl({hue},75%,65%)");
    let (one, two) = (color(hue), color((hue + 120) % 360));
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">
  <defs>
    <linearGradient id="g1" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="{one}"/>
      <stop offset="100%" stop-color="{two}"/>
    </linearGradient>
    <linearGradient id="g2" x1="100%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="{two}"/>
      <stop offset="100%" stop-color="{one}"/>
    </linearGradient>
    <filter id="glow" x="-30%" y="-30%" width="160%" height="160%">
      <feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="blur"/>
      <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <radialGradient id="pulse" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="{one}" stop-opacity="0.25"/>
      <stop offset="100%" stop-color="{one}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100" height="100" rx="22" fill="#0d1117"/>
  <circle cx="50" cy="50" r="28" fill="url(#pulse)"/>
  <!-- Outer C: opens right -->
  <path d="M 58 15 A 35 35 0 1 0 58 85"
        fill="none" stroke="url(#g1)" stroke-width="8.5" stroke-linecap="round" filter="url(#glow)"/>
  <!-- Inner C: opens left, shifted right to clear center node -->
  <path d="M 48 30 A 20 20 0 1 1 48 70"
        fill="none" stroke="url(#g2)" stroke-width="6" stroke-linecap="round" filter="url(#glow)"/>
  <!-- Central AI spark -->
  <circle cx="50" cy="50" r="5" fill="{one}" filter="url(#glow)"/>
  <circle cx="50" cy="50" r="9" fill="none" stroke="{two}" stroke-width="1.2" opacity="0.45"/>
</svg>"##
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_apis_keep_their_addresses_however_they_are_written() {
        let page = |method: Method, path: &str| is_page(&method, &path.parse().unwrap());
        for path in ["/", "/index.html", "/icon.svg", "/a/b?x=/api/", "/api", "/mcp/x", "/%zz"] {
            assert!(page(Method::GET, path) && page(Method::HEAD, path), "{path}");
            assert!(!page(Method::POST, path), "{path}");
        }
        for path in ["/api/x", "/%61pi/x", "/api%2fx", "/rpc/x", "/remote/x", "/mcp", "/mcp?x"] {
            assert!(!page(Method::GET, path), "{path}");
        }
        assert!(!page(Method::GET, "/__coc_internal/v1/event/x"));
    }

    #[test]
    fn files_come_from_the_dashboard_only() {
        let root = Path::new("root");
        assert_eq!(inside(root, "/a//b/./c.js"), Some(root.join("a").join("b").join("c.js")));
        assert_eq!(inside(root, "/a/../b.js"), Some(root.join("b.js")));
        for path in ["/", "/index.html", "/a/..", "/../root-secret/x.js", "/a/../../x.js"] {
            assert_eq!(inside(root, path), None, "{path}");
        }
        if cfg!(windows) {
            assert_eq!(inside(root, "/..\\x.js"), None);
            assert_eq!(inside(root, "/C:/x.js"), None);
        }
    }

    #[test]
    fn picks_the_best_compression_that_the_client_takes() {
        let pick = |accepts: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_ENCODING, accepts.parse().unwrap());
            encoding_for(&headers)
        };
        assert_eq!(encoding_for(&HeaderMap::new()), None);
        assert_eq!(pick("gzip, deflate, br"), Some("br"));
        assert_eq!(pick("GZIP; q=0.5"), Some("gzip"));
        assert_eq!(pick("br;q=0, gzip"), Some("gzip"));
        assert_eq!(pick("br;q=0, gzip;q=0"), None);
        assert_eq!(pick("*"), Some("br"));
        assert_eq!(pick("deflate"), None);
    }

    #[test]
    fn a_setting_cannot_end_the_pages_script() {
        let page = Page {
            name: "a\"</title><script>",
            host: "::",
            language: "en",
            features: r#"{"x":"</script>"}"#,
            css: "c",
            js: "j",
            version: "\"v\"",
            build: "b",
        };
        let html = page.html();
        assert!(html.contains("<title>CoC @ a&quot;&lt;/title&gt;&lt;script&gt;</title>"));
        assert!(html.contains(r#"features: {"x":"\u003c/script>"}"#));
        assert!(html.contains("version: '&quot;v&quot;'"));
    }
}
