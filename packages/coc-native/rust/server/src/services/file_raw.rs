//! `GET /api/raw`, the bytes of a file that a browser loads by address
//! (`<img src>`, `<iframe src>`, `<a download>`), answered for `file_service`
//! while this process owns the chat database, which holds the sandboxes whose
//! files it serves. Was `server/raw/raw-route.ts` of coc and the handlers that
//! register there. The query names the file as `FileService` does:
//!
//! - `root=repo&id=<repo>&path=`: an image, or a PDF inside the repo; with
//!   `download=1` any file that a preview may read, with `as=html` an HTML
//!   file, sandboxed;
//! - `root=notes&id=<repo>&name=<root>&path=`: an attachment of a note;
//! - `root=project-files&id=<project>&path=`, to save with `download=1`;
//! - `root=artifact&id=<repo>&name=<artifact>`, to save with `download=1`;
//!   `thumb=1` sends an image of up to 2 MB, once for each revision.
//!
//! Pages and pictures that can run scripts get a policy that keeps them away
//! from the dashboard's origin. A file goes out as it is read, whatever its
//! size; one that can't be read to its end ends the connection.

use std::io::{self, ErrorKind};
use std::path::Path;

use bytes::{Bytes, BytesMut};
use coc_base::workspace::Host;
use coc_native_core::canvas::ids::{is_artifact_canvas_type, is_valid_canvas_id};
use coc_native_core::canvas::CanvasStore;
use coc_native_core::comments::page::node_base64_decode;
use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::language_servers::uri_mapping::encode_uri_component;
use coc_native_core::notes_files::attachments::attachment_file;
use coc_native_core::notes_files::{Failure, Refusal};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::chat_context::files_root;
use coc_native_core::repo_groups::file as group_file;
use coc_native_core::task_files::preview::IMAGE_TYPES;
use coc_native_core::transcripts::json::Json;
use coc_native_core::workspaces::project_files;
use futures_util::stream;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::header::{self, HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Response, StatusCode};
use serde_json::json;
use tokio::fs::File;
use tokio::io::{AsyncReadExt, Take};

use super::file_artifacts::{field, revision};
use super::file_previews::{home, Previews};
use super::file_service::blocking;
use super::sandbox_messages::text;
use super::{Answer, HttpCall, Registry, ServiceContext};
use crate::proxy::{self, ProxyBody};
use crate::web_pages;

pub const RAW: &str = "/api/raw";

/// Largest HTML file that is shown.
const HTML_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Largest image sent for a small tile.
const THUMBNAIL_MAX_BYTES: usize = 2 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;

/// A picture that is opened as a page shows and never runs its scripts.
const SVG_POLICY: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
/// A repo's page that the user chose to see: its scripts run, in an origin of
/// its own.
const HTML_POLICY: &str = "sandbox allow-scripts; \
    default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: https:; \
    img-src * data: blob:; style-src * 'unsafe-inline'; \
    script-src * 'unsafe-inline' 'unsafe-eval'";
/// What a chat or a user made: an origin of its own, and no network.
const ACTIVE_POLICY: &str = "sandbox allow-scripts; default-src 'none'; \
    script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; \
    font-src data:; media-src data: blob:";

pub fn register(registry: &mut Registry, context: &ServiceContext, previews: Previews) {
    if context.stores.chats.is_none() {
        return;
    }
    registry.register_http(Method::GET, RAW, move |call| {
        let raw = Raw { previews: previews.clone() };
        async move { raw.answer(call).await.unwrap_or_else(Refused::response) }
    });
}

/// Why a file is not sent.
#[derive(Debug)]
struct Refused {
    status: u16,
    message: String,
    /// The code that some refusals name beside their message.
    code: Option<&'static str>,
}

impl Refused {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self { status, message: message.into(), code: None }
    }

    fn not_found(what: &str) -> Self {
        Self { code: Some("NOT_FOUND"), ..Self::new(404, format!("{what} not found")) }
    }

    fn response(self) -> Response<ProxyBody> {
        if self.status >= 500 {
            eprintln!("[coc-server] sending a file failed: {}", self.message);
        }
        let mut body = format!("{{\"error\":{}", json!(self.message));
        if let Some(code) = self.code {
            body += &format!(",\"code\":\"{code}\"");
        }
        let mut res = bytes_answer((body + "}").into());
        *res.status_mut() = StatusCode::from_u16(self.status).expect("a known status");
        set(&mut res, header::CONTENT_TYPE, "application/json; charset=utf-8");
        res
    }
}

impl From<Answer> for Refused {
    fn from(answer: Answer) -> Self {
        match answer {
            Answer::Error(error) if error.code == super::Code::NotFound => {
                Self { code: Some("NOT_FOUND"), ..Self::new(404, error.message) }
            }
            Answer::Error(error) => Self::new(error.code.status().as_u16(), error.message),
            Answer::Message(_) | Answer::Decline => Self::new(500, "the file was not found out"),
        }
    }
}

impl From<Refusal> for Refused {
    fn from(refusal: Refusal) -> Self {
        Self::new(refusal.status_code, refusal.error)
    }
}

type Sent = Result<Response<ProxyBody>, Refused>;

/// The query; a name that is missing is empty.
struct Query(Vec<(String, String)>);

impl Query {
    fn of(call: &HttpCall) -> Self {
        let query = call.query.as_deref().unwrap_or_default();
        Self(url::form_urlencoded::parse(query.as_bytes()).into_owned().collect())
    }

    fn get(&self, name: &str) -> &str {
        self.0.iter().find(|(key, _)| key == name).map_or("", |(_, value)| value)
    }

    fn is(&self, name: &str, value: &str) -> bool {
        self.get(name) == value
    }
}

struct Raw {
    previews: Previews,
}

impl Raw {
    async fn answer(&self, call: HttpCall) -> Sent {
        let query = Query::of(&call);
        match query.get("root") {
            "repo" => self.repo(&query).await,
            "notes" => self.note(&query).await,
            "project-files" => self.project_file(&query).await,
            "artifact" => self.artifact(&query, &call.headers).await,
            other => {
                let known = "repo, notes, artifact, project-files";
                Err(Refused::new(400, format!("Unknown root \"{other}\" (expected {known})")))
            }
        }
    }

    async fn repo(&self, query: &Query) -> Sent {
        let id = query.get("id");
        let root = self.previews.roots.workspace(id).await?.root;
        let path = query.get("path").to_owned();
        if path.is_empty() {
            return Err(Refused::new(400, "Missing required query parameter: path"));
        }
        if query.is("download", "1") {
            return self.download(id, path).await;
        }
        if query.is("as", "html") {
            return self.html(id, path).await;
        }
        let (resolved, end, inside) = with_path(|np| {
            let resolved = np.resolve(&[&root, &path]);
            let inside = !root.is_empty() && Host::current().is_within_directory(&resolved, &root);
            (resolved, np.extname(&path).to_lowercase(), inside)
        });
        let image = || IMAGE_TYPES.iter().find(|(image, _)| *image == end).map(|(_, kind)| *kind);
        let is_pdf = end == ".pdf";
        let Some(kind) = is_pdf.then_some("application/pdf").or_else(image) else {
            return Err(Refused::new(415, "Unsupported image type"));
        };
        if is_pdf && !inside {
            return Err(Refused::new(403, "Access denied: path is outside workspace root"));
        }
        let missing = || Refused::new(404, "Image not found");
        let file = OpenFile::open(&resolved).await;
        let file = file.map_err(|error| unread(error, missing(), "image"))?.ok_or_else(missing)?;
        let mut res = file.send();
        set(&mut res, header::CONTENT_TYPE, kind);
        set(&mut res, header::CACHE_CONTROL, "private, max-age=3600");
        if end == ".svg" {
            set(&mut res, header::CONTENT_SECURITY_POLICY, SVG_POLICY);
        }
        Ok(res)
    }

    /// Any file that a preview may read, to save.
    async fn download(&self, id: &str, path: String) -> Sent {
        let repo = self.previews.workspace(id.to_owned()).await?;
        let target = blocking(move || Ok(repo.target(&path))).await?.map_err(|f| failed("file", f))?;
        let file = OpenFile::open(&target.real_path).await;
        let file = file
            .map_err(|error| unread(error, Refused::new(404, "File not found"), "file"))?
            .ok_or_else(|| Refused::new(400, "Only regular files can be downloaded"))?;
        let mut res = file.send();
        set(&mut res, header::CONTENT_TYPE, "application/octet-stream");
        let name = with_path(|np| np.basename(&target.resolved_path));
        set(&mut res, header::CONTENT_DISPOSITION, &disposition(&name));
        set(&mut res, header::CACHE_CONTROL, "no-store");
        Ok(res)
    }

    /// A repo's HTML file, for a frame.
    async fn html(&self, id: &str, path: String) -> Sent {
        let repo = self.previews.workspace(id.to_owned()).await?;
        let path = blocking(move || Ok(repo.html(&path, &home()))).await?;
        let path = path.map_err(|failure| failed("HTML file", failure))?;
        let file = OpenFile::open(&path).await;
        let file = file
            .map_err(|error| unread(error, Refused::new(404, "HTML file not found"), "HTML file"))?
            .ok_or_else(|| Refused::new(404, "Not a file"))?;
        if file.size > HTML_MAX_BYTES {
            return Err(Refused::new(413, "HTML file too large (max 4MB)"));
        }
        let mut res = file.send();
        set(&mut res, header::CONTENT_TYPE, "text/html; charset=utf-8");
        set(&mut res, header::CONTENT_SECURITY_POLICY, HTML_POLICY);
        set(&mut res, header::CACHE_CONTROL, "private, max-age=60");
        set(&mut res, header::REFERRER_POLICY, "no-referrer");
        Ok(res)
    }

    async fn note(&self, query: &Query) -> Sent {
        let request = self.previews.roots.notes_request(query.get("id"), query.get("name")).await?;
        let path = query.get("path").to_owned();
        if path.is_empty() {
            return Err(Refused::new(400, "Missing \"path\" query parameter"));
        }
        let path = blocking(move || Ok(attachment_file(&request, &path))).await??;
        // Whatever keeps it from being read, it is not there for the note.
        let file = OpenFile::open(&path).await.ok().flatten();
        let file = file.ok_or_else(|| Refused::new(404, "Image not found"))?;
        let end = with_path(|np| np.extname(&path).to_lowercase());
        let mut res = file.send();
        set(&mut res, header::CONTENT_TYPE, web_pages::content_type(end.trim_start_matches('.')));
        set(&mut res, header::CACHE_CONTROL, "public, max-age=3600");
        if end == ".svg" {
            set(&mut res, header::CONTENT_SECURITY_POLICY, SVG_POLICY);
        }
        Ok(res)
    }

    async fn project_file(&self, query: &Query) -> Sent {
        let data_dir = self.previews.roots.data_dir().await?;
        let (id, path) = (query.get("id").to_owned(), query.get("path").to_owned());
        let found = blocking(move || {
            Ok(group_file::read(&data_dir, &id, false).map(|_| {
                let read = Js::obj(vec![("op", Js::str("read")), ("path", Js::str(&*path))]);
                project_files::run(&files_root(&data_dir, &id), &read)
            }))
        });
        let found = found.await?.ok_or_else(|| Refused::not_found("Project"))?;
        let found = found.map_err(|error| match error.kind {
            "missing" => Refused::not_found("File"),
            "path" => Refused { code: Some("BAD_REQUEST"), ..Refused::new(400, error.message) },
            _ => Refused::new(500, format!("Failed to read file: {}", error.message)),
        })?;
        let path = text(&found.prop("absolute"));
        let missing = || Refused::not_found("File");
        let file = OpenFile::open(&path).await;
        let file = file.map_err(|error| unread(error, missing(), "file"))?.ok_or_else(missing)?;
        let mut res = file.send();
        set(&mut res, header::CONTENT_TYPE, project_files::content_type(&path));
        set(&mut res, header::CACHE_CONTROL, "no-store");
        set(&mut res, header::CONTENT_SECURITY_POLICY, ACTIVE_POLICY);
        if query.is("download", "1") {
            let name = encode_uri_component(&with_path(|np| np.basename(&path)));
            let saved = format!("attachment; filename*=UTF-8''{name}");
            set(&mut res, header::CONTENT_DISPOSITION, &saved);
        }
        Ok(res)
    }

    async fn artifact(&self, query: &Query, request: &HeaderMap) -> Sent {
        let (workspace, id) = (query.get("id").to_owned(), query.get("name").to_owned());
        if !is_valid_canvas_id(&id) {
            return Err(Refused::new(400, "Invalid canvas ID"));
        }
        let data_dir = self.previews.roots.data_dir().await?;
        let (thumbnail, download) = (query.is("thumb", "1"), query.is("download", "1"));
        let seen = request.get(header::IF_NONE_MATCH).cloned();
        blocking(move || {
            let record = CanvasStore::new(&data_dir).get_canvas(&workspace, &id);
            Ok(match record {
                Err(error) => Err(Refused::new(503, error.message)),
                Ok(None) => Err(Refused::new(404, "Artifact not found")),
                Ok(Some(record)) if thumbnail => artifact_thumbnail(&record, seen.as_ref()),
                Ok(Some(record)) => artifact_file(&record, download),
            })
        })
        .await?
    }
}

/// The artifact as a file of its kind.
fn artifact_file(record: &Json, download: bool) -> Sent {
    let missing = || Refused::new(404, "Artifact not found");
    let (kind, content) = (artifact_kind(record).ok_or_else(missing)?, field(record, "content"));
    let mime_type = field(record, "mimeType");
    let (content_type, end) = match (kind, mime_type) {
        ("markdown", _) => ("text/markdown; charset=utf-8", "md"),
        ("code", _) => ("text/plain; charset=utf-8", "txt"),
        ("svg", _) => ("image/svg+xml; charset=utf-8", "svg"),
        ("excalidraw", _) => ("application/json; charset=utf-8", "excalidraw"),
        ("html", _) => ("text/html; charset=utf-8", "html"),
        ("image", "image/png") => (mime_type, "png"),
        ("image", "image/jpeg") => (mime_type, "jpg"),
        ("image", "image/gif") => (mime_type, "gif"),
        ("image", "image/webp") => (mime_type, "webp"),
        _ => return Err(missing()),
    };
    let body = match kind {
        "image" => node_base64_decode(&content.encode_utf16().collect::<Vec<_>>()),
        _ => content.as_bytes().to_vec(),
    };
    let mut res = bytes_answer(body.into());
    set(&mut res, header::CONTENT_TYPE, content_type);
    set(&mut res, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    set(&mut res, header::CACHE_CONTROL, "no-store");
    if matches!(kind, "html" | "svg") {
        set(&mut res, header::CONTENT_SECURITY_POLICY, ACTIVE_POLICY);
    }
    if download {
        let name = format!("attachment; filename=\"{}.{end}\"", field(record, "id"));
        set(&mut res, header::CONTENT_DISPOSITION, &name);
    }
    Ok(res)
}

/// An image for a small tile, which the browser asks for again until the
/// artifact has another revision.
fn artifact_thumbnail(record: &Json, seen: Option<&HeaderValue>) -> Sent {
    if artifact_kind(record) != Some("image") {
        return Err(Refused::new(404, "Artifact not found"));
    }
    // Its size, told by the length in base64.
    if field(record, "content").len() * 3 / 4 > THUMBNAIL_MAX_BYTES {
        return Err(Refused::new(413, "Image too large for a thumbnail"));
    }
    let etag = format!("\"r{}\"", revision(record));
    let mut res = if seen.is_some_and(|seen| seen.as_bytes() == etag.as_bytes()) {
        let mut res = Response::new(proxy::empty());
        *res.status_mut() = StatusCode::NOT_MODIFIED;
        res
    } else {
        artifact_file(record, false)?
    };
    set(&mut res, header::ETAG, &etag);
    set(&mut res, header::CACHE_CONTROL, "private, no-cache");
    Ok(res)
}

/// The kind of an artifact; `None` of a canvas.
fn artifact_kind(record: &Json) -> Option<&str> {
    let kind = field(record, "type");
    let is_svg = kind == "code" && field(record, "language") == "svg";
    is_artifact_canvas_type(kind).then_some(if is_svg { "svg" } else { kind })
}

/// A regular file, open to be sent.
struct OpenFile {
    file: File,
    size: u64,
}

impl OpenFile {
    /// `None` for what is no regular file; opening a pipe, say, would wait.
    async fn open(path: impl AsRef<Path>) -> io::Result<Option<Self>> {
        if !tokio::fs::metadata(&path).await?.is_file() {
            return Ok(None);
        }
        let file = File::open(path).await?;
        let size = file.metadata().await?.len();
        Ok(Some(Self { file, size }))
    }

    /// The file as the body, which nobody may take for another type.
    fn send(self) -> Response<ProxyBody> {
        // Not more than its length, should it grow.
        let parts = stream::unfold(self.file.take(self.size), next_part);
        let mut res = Response::new(BodyExt::boxed(StreamBody::new(parts)));
        res.headers_mut().insert(header::CONTENT_LENGTH, self.size.into());
        set(&mut res, header::X_CONTENT_TYPE_OPTIONS, "nosniff");
        res
    }
}

type Part = Result<Frame<Bytes>, hyper::Error>;

/// The next part of the file. After a failure none comes, and hyper ends the
/// connection of a body that is too short.
async fn next_part(mut file: Take<File>) -> Option<(Part, Take<File>)> {
    let mut part = BytesMut::with_capacity(CHUNK);
    match file.read_buf(&mut part).await {
        Ok(0) => None,
        Ok(_) => Some((Ok(Frame::data(part.freeze())), file)),
        Err(error) => {
            eprintln!("[coc-server] reading a file that is being sent failed: {error}");
            None
        }
    }
}

/// `attachment` with the name in plain ASCII, and in full for those who know how.
fn disposition(name: &str) -> String {
    let name: String =
        name.chars().map(|c| if c < ' ' || c == '\x7f' { '_' } else { c }).collect();
    let plain = |c: char| match c {
        '"' | '\\' => "_",
        ' '..='~' => "",
        // One for each UTF-16 unit.
        c if c.len_utf16() == 2 => "__",
        _ => "_",
    };
    let mut ascii = String::new();
    for c in name.chars() {
        match plain(c) {
            "" => ascii.push(c),
            instead => ascii.push_str(instead),
        }
    }
    let full = encode_uri_component(&name);
    let full = full.replace('\'', "%27").replace('(', "%28").replace(')', "%29").replace('*', "%2A");
    format!("attachment; filename=\"{ascii}\"; filename*=UTF-8''{full}")
}

fn with_path<T>(work: impl FnOnce(NodePath) -> T) -> T {
    let cwd = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned());
    work(NodePath::new(cfg!(windows), &cwd.unwrap_or_default()))
}

fn unread(error: io::Error, missing: Refused, what: &str) -> Refused {
    match error.kind() {
        ErrorKind::NotFound | ErrorKind::NotADirectory => missing,
        _ => Refused::new(500, format!("Failed to read {what}: {error}")),
    }
}

fn failed(what: &str, failure: Failure) -> Refused {
    match failure {
        Failure::Refused(refusal) => refusal.into(),
        Failure::Io(error) => Refused::new(500, format!("Failed to read {what}: {error}")),
    }
}

fn bytes_answer(body: Bytes) -> Response<ProxyBody> {
    Response::new(Full::new(body).map_err(|never| match never {}).boxed())
}

fn set(res: &mut Response<ProxyBody>, name: HeaderName, value: &str) {
    let value = HeaderValue::from_str(value).expect("these headers are plain text");
    res.headers_mut().insert(name, value);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_files_name_is_told_twice() {
        assert_eq!(
            disposition("a \"b\"\n(é😀)'.txt"),
            "attachment; filename=\"a _b__(___)'.txt\"; \
             filename*=UTF-8''a%20%22b%22_%28%C3%A9%F0%9F%98%80%29%27.txt"
        );
    }
}
