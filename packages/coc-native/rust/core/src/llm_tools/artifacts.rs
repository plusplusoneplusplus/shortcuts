//! The artifact tools (`write_artifact`, `read_artifact`, `save_artifact_file`,
//! `reply_artifact_comment`), which only touch static documents, and
//! `read_canvas`, which only reads the interactive ones (Kusto, extensions).
//!
//! Host operations:
//! - `canvas.get(id)`: the stored record, or nothing;
//! - `canvas.create(input)`: the new record;
//! - `canvas.update(id, change)`: `{ ok: true, canvas }` or
//!   `{ ok: false, reason, currentRevision?, error? }`;
//! - `canvas.updated({ canvasId, title, revision, canvasType })`: tells open
//!   dashboards;
//! - `canvas.comments(id)`, `canvas.saveComments(id, comments)`;
//! - `files.read(path, encoding)`: a file the chat may read, as `base64` or
//!   `utf8` text;
//! - `extensions.instance(canvas)`, `extensions.packages()`: an extension
//!   canvas and the packages this chat generated.

use super::{
    failure, first_set, is, items, notify, now_ms, some, trimmed, when, Host, ToolError,
    ToolResult,
};
use crate::canvas::excalidraw::normalise_excalidraw_scene;
use crate::canvas::ids::{
    is_artifact_canvas_type, IMAGE_ARTIFACT_MIME_TYPES, MAX_COMMENT_BODY_LENGTH,
};
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_skills::node_path;
use crate::ralph::json::Js;

/// What `write_artifact` writes as text; images arrive only as files.
const WRITE_KINDS: [&str; 5] = ["markdown", "code", "svg", "excalidraw", "html"];

/// The artifact kind of a stored record; null when the record is a canvas.
fn kind_of(record: &Js) -> Js {
    let kind = record.prop("type");
    match &kind {
        Js::Str(stored) if stored == "code" && is(&record.prop("language"), "svg") => {
            Js::str("svg")
        }
        Js::Str(stored) if is_artifact_canvas_type(stored) => kind,
        _ => Js::Null,
    }
}

/// The marker that shows the artifact in a chat reply, where it has a preview.
fn embed(record: &Js) -> Js {
    let kind = record.prop("type");
    let shown = ["excalidraw", "html", "image"].iter().any(|name| is(&kind, name));
    when(shown, Js::Str(format!("artifact://{}", record.prop("id").js_string())))
}

fn not_found(id: &Js) -> Js {
    failure(format!("Artifact not found: {}", id.js_string()))
}

async fn get(id: &Js, host: &impl Host) -> ToolResult {
    host.call("canvas.get", vec![id.clone()]).await
}

/// Tells the chat's pages of the saved `record`.
pub(super) async fn announce(record: &Js, host: &impl Host) {
    let update = Js::obj(vec![
        ("canvasId", record.prop("id")),
        ("title", record.prop("title")),
        ("revision", record.prop("revision")),
        ("canvasType", record.prop("type")),
    ]);
    notify(host, "canvas.updated", vec![update]).await;
}

/// The scene JSON to store for an Excalidraw `content`.
fn scene(content: &Js) -> Result<Js, Js> {
    let normalised = match content {
        Js::Str(text) => normalise_excalidraw_scene(text, true),
        other => normalise_excalidraw_scene(&other.to_json(), false),
    };
    normalised.map(Js::Str).map_err(failure)
}

// ---------------------------------------------------------------------------
// write_artifact
// ---------------------------------------------------------------------------

pub(super) async fn write(args: &Js, host: &impl Host) -> ToolResult {
    if args.prop("artifactId").truthy() {
        return rewrite(args, host).await;
    }
    let (title, content, kind) = (args.prop("title"), args.prop("content"), args.prop("kind"));
    if !matches!(&title, Js::Str(text) if !text.is_empty()) {
        return Ok(failure("title is required to create an artifact"));
    }
    if !matches!(content, Js::Str(_)) {
        return Ok(failure("content is required to create an artifact"));
    }
    if is(&kind, "image") {
        return Ok(failure("Images are saved with save_artifact_file from a file you wrote."));
    }
    if kind != Js::Undef && !WRITE_KINDS.iter().any(|name| is(&kind, name)) {
        return Ok(failure(format!("kind must be one of: {}", WRITE_KINDS.join(", "))));
    }
    let content = match is(&kind, "excalidraw").then(|| scene(&content)) {
        Some(Ok(content)) => content,
        Some(Err(refused)) => return Ok(refused),
        None => content,
    };
    let (stored, language) = if is(&kind, "svg") {
        (Js::str("code"), Js::str("svg"))
    } else if is(&kind, "code") {
        (kind, some(args.prop("language")))
    } else {
        (first_set(vec![kind, Js::str("markdown")]), Js::Undef)
    };
    let input = Js::obj(vec![
        ("title", Js::str(trimmed(&title))),
        ("content", content),
        ("type", stored),
        ("language", language),
        ("purpose", args.prop("purpose")),
    ]);
    Ok(create(input, host).await.unwrap_or_else(|err| failure(err.message)))
}

async fn create(input: Js, host: &impl Host) -> ToolResult {
    let record = host.call("canvas.create", vec![input]).await?;
    announce(&record, host).await;
    let language = some(record.prop("language"));
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("artifactId", record.prop("id")),
        ("title", record.prop("title")),
        ("kind", kind_of(&record)),
        ("language", when(!is(&language, "svg"), language.clone())),
        ("embed", embed(&record)),
        ("revision", record.prop("revision")),
        ("created", Js::Bool(true)),
    ]))
}

async fn rewrite(args: &Js, host: &impl Host) -> ToolResult {
    let (id, edits) = (args.prop("artifactId"), args.prop("edits"));
    let mut content = args.prop("content");
    let has_edits = !items(&edits).is_empty();
    if content == Js::Undef && !has_edits && args.prop("title") == Js::Undef {
        return Ok(failure("To update, provide edits, content, or title"));
    }
    let existing = get(&id, host).await?;
    if !existing.truthy() {
        return Ok(not_found(&id));
    }
    if kind_of(&existing) == Js::Null {
        return Ok(failure(format!(
            "{} is a canvas, not an artifact. Use kusto_query for Kusto results and extension_canvas or manage_canvas for extension canvases.",
            id.js_string()
        )));
    }
    let stored = existing.prop("type");
    if is(&stored, "image") && (content != Js::Undef || has_edits) {
        return Ok(failure(
            "Image artifacts are replaced with save_artifact_file, not written as text.",
        ));
    }
    if is(&stored, "excalidraw") {
        if has_edits {
            return Ok(failure("Excalidraw artifacts do not support targeted edits — pass the full scene JSON as content (a full rewrite)."));
        }
        if content != Js::Undef {
            content = match scene(&content) {
                Ok(content) => content,
                Err(refused) => return Ok(refused),
            };
        }
    }
    let change = Js::obj(vec![
        ("edits", edits),
        ("content", content),
        ("expectedRevision", args.prop("expectedRevision")),
        ("title", args.prop("title")),
    ]);
    let conflict = " (the user likely edited it). Call read_artifact and re-apply your change.";
    Ok(update(&id, change, conflict, host).await.unwrap_or_else(|err| failure(err.message)))
}

/// Store `change`; `conflict` ends the message for an outdated revision.
async fn update(id: &Js, change: Js, conflict: &str, host: &impl Host) -> ToolResult {
    let saved = host.call("canvas.update", vec![id.clone(), change]).await?;
    if saved.prop("ok").truthy() {
        let record = saved.prop("canvas");
        announce(&record, host).await;
        return Ok(Js::obj(vec![
            ("success", Js::Bool(true)),
            ("artifactId", record.prop("id")),
            ("title", record.prop("title")),
            ("kind", kind_of(&record)),
            ("revision", record.prop("revision")),
            ("embed", embed(&record)),
        ]));
    }
    let reason = saved.prop("reason");
    if is(&reason, "not-found") {
        return Ok(not_found(id));
    }
    if is(&reason, "revision-conflict") {
        let current = saved.prop("currentRevision");
        let mut refused = failure(format!(
            "Revision conflict — the artifact is now at revision {}{conflict}",
            current.js_string()
        ));
        refused.set("currentRevision", current);
        return Ok(refused);
    }
    Ok(Js::obj(vec![("success", Js::Bool(false)), ("error", saved.prop("error"))]))
}

// ---------------------------------------------------------------------------
// read_artifact, reply_artifact_comment
// ---------------------------------------------------------------------------

pub(super) async fn read(args: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("artifactId");
    if !id.truthy() {
        return Ok(failure("artifactId is required"));
    }
    let artifact = get(&id, host).await?;
    if !artifact.truthy() {
        return Ok(not_found(&id));
    }
    let kind = kind_of(&artifact);
    if kind == Js::Null {
        return Ok(failure(format!(
            "{} is a canvas, not an artifact. Use read_canvas.",
            id.js_string()
        )));
    }
    let content = artifact.prop("content");
    let image = is(&kind, "image");
    // An image's base64 bytes are no use to the model; describe it instead.
    let size = when(image, Js::Num(base64_size(&content)));
    // What is still waiting on the AI.
    let comments = host.call("canvas.comments", vec![artifact.prop("id")]).await?;
    let open: Vec<Js> = items(&comments)
        .iter()
        .filter(|comment| !is(&comment.prop("status"), "resolved"))
        .map(|comment| {
            let on = super::or(comment.prop("selectedText"), Js::str("(whole artifact)"));
            Js::obj(vec![
                ("id", comment.prop("id")),
                ("on", on),
                ("comment", comment.prop("comment")),
            ])
        })
        .collect();
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("artifactId", artifact.prop("id")),
        ("title", artifact.prop("title")),
        ("kind", kind.clone()),
        ("language", when(is(&kind, "code"), some(artifact.prop("language")))),
        ("revision", artifact.prop("revision")),
        ("mimeType", when(image, artifact.prop("mimeType"))),
        ("byteSize", size),
        ("content", when(!image, content)),
        ("comments", when(!open.is_empty(), Js::Arr(open))),
        ("note", when(is(&kind, "excalidraw"), Js::str("Excalidraw artifact: content is the scene JSON ({ elements, appState }). To change it, write_artifact with the full scene as content — targeted edits are not supported."))),
    ]))
}

/// The number of bytes padded base64 text stands for.
fn base64_size(text: &Js) -> f64 {
    let Js::Str(text) = text else { return 0.0 };
    let padding = text.bytes().rev().take(2).take_while(|byte| *byte == b'=').count();
    ((utf16_len(text) - padding) * 3 / 4) as f64
}

/// `ctx.nowMs` dates the reply. Runs in one go, so no comment made meanwhile
/// is lost.
pub(super) async fn reply_comment(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let (id, comment_id, text) =
        (args.prop("artifactId"), args.prop("commentId"), args.prop("text"));
    let text = trimmed(&text);
    if !id.truthy() || !comment_id.truthy() || text.is_empty() {
        return Ok(failure("artifactId, commentId and text are required"));
    }
    let artifact = get(&id, host).await?;
    if !artifact.truthy() || kind_of(&artifact) == Js::Null {
        return Ok(not_found(&id));
    }
    let resolve = args.prop("resolve").truthy();
    let mut comments = items(&host.call("canvas.comments", vec![id.clone()]).await?).to_vec();
    let Some(comment) = comments.iter_mut().find(|c| c.prop("id").strict_eq(&comment_id)) else {
        return Ok(failure(format!(
            "Comment not found: {}. read_artifact lists the open comments.",
            comment_id.js_string()
        )));
    };
    let now = Js::Str(super::iso(now_ms(ctx))?);
    let mut replies = items(&comment.prop("replies")).to_vec();
    replies.push(Js::obj(vec![
        ("id", Js::Str(uuid::Uuid::new_v4().to_string())),
        ("author", Js::str("AI")),
        ("isAI", Js::Bool(true)),
        ("text", Js::Str(utf16_prefix(text, MAX_COMMENT_BODY_LENGTH as usize))),
        ("createdAt", now.clone()),
    ]));
    comment.set("replies", Js::Arr(replies));
    if resolve {
        comment.set("status", Js::str("resolved"));
    }
    comment.set("updatedAt", now);
    host.call("canvas.saveComments", vec![id, Js::Arr(comments)]).await?;
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("artifactId", artifact.prop("id")),
        ("commentId", comment_id),
        ("resolved", Js::Bool(resolve)),
    ]))
}

// ---------------------------------------------------------------------------
// save_artifact_file
// ---------------------------------------------------------------------------

/// What a file becomes, by its extension: the kind, and an image's MIME type.
fn file_kind(path: &str) -> Option<(&'static str, Option<&'static str>)> {
    let name = node_path::basename(path);
    // A leading dot names a hidden file, not an extension.
    let (stem, extension) = name.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    match extension.to_lowercase().as_str() {
        "html" | "htm" => Some(("html", None)),
        "svg" => Some(("svg", None)),
        extension => IMAGE_ARTIFACT_MIME_TYPES
            .iter()
            .find(|(known, _)| *known == extension)
            .map(|(_, mime)| ("image", Some(*mime))),
    }
}

pub(super) async fn save_file(args: &Js, host: &impl Host) -> ToolResult {
    let path = match args.prop("sourcePath") {
        Js::Str(path) if node_path::is_absolute(&path) => path,
        _ => return Ok(failure("sourcePath must be an absolute path")),
    };
    let Some((kind, mime)) = file_kind(&path) else {
        return Ok(failure("Only .png, .jpg, .jpeg, .gif, .webp, .html, .htm and .svg files can be saved as artifacts"));
    };
    Ok(store_file(args, &path, kind, mime, host).await.unwrap_or_else(|err| failure(err.message)))
}

async fn store_file(
    args: &Js,
    path: &str,
    kind: &str,
    mime: Option<&str>,
    host: &impl Host,
) -> ToolResult {
    let encoding = if mime.is_some() { "base64" } else { "utf8" };
    let content = host.call("files.read", vec![Js::str(path), Js::str(encoding)]).await?;
    let (id, title) = (args.prop("artifactId"), args.prop("title"));
    if id.truthy() {
        let existing = get(&id, host).await?;
        let stored = kind_of(&existing);
        if stored == Js::Null {
            return Ok(not_found(&id));
        }
        let name = id.js_string();
        if !is(&stored, kind) {
            return Ok(failure(format!(
                "{name} is a {} artifact; save a matching file or create a new artifact",
                stored.js_string()
            )));
        }
        let held = existing.prop("mimeType");
        if let Some(mime) = mime.filter(|mime| !is(&held, mime)) {
            return Ok(failure(format!(
                "{name} holds a {} image; create a new artifact for a {mime} file",
                held.js_string()
            )));
        }
        let change = Js::obj(vec![
            ("content", content),
            ("expectedRevision", args.prop("expectedRevision")),
            ("title", some(title)),
        ]);
        return update(&id, change, ".", host).await;
    }
    let title = match trimmed(&title) {
        "" => node_path::basename(path),
        title => title.to_owned(),
    };
    let svg = kind == "svg";
    let input = Js::obj(vec![
        ("title", Js::Str(title)),
        ("content", content),
        ("type", Js::str(if svg { "code" } else { kind })),
        ("language", when(svg, Js::str("svg"))),
        ("mimeType", Js::opt_str(mime)),
    ]);
    create(input, host).await
}

// ---------------------------------------------------------------------------
// read_canvas
// ---------------------------------------------------------------------------

/// `ctx.processId`: the chat, the only one an extension canvas shows itself to.
pub(super) async fn read_canvas(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let id = args.prop("canvasId");
    if !id.truthy() {
        return Ok(failure("canvasId is required"));
    }
    let canvas = get(&id, host).await?;
    if !canvas.truthy() {
        return Ok(failure(format!("Canvas not found: {}", id.js_string())));
    }
    if kind_of(&canvas) != Js::Null {
        return Ok(failure(format!(
            "{} is an artifact, not a canvas. Use read_artifact.",
            id.js_string()
        )));
    }
    if is(&canvas.prop("type"), "copilot-extension") {
        return read_extension(&canvas, ctx, host).await;
    }
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("canvasId", canvas.prop("id")),
        ("title", canvas.prop("title")),
        ("type", canvas.prop("type")),
        ("revision", canvas.prop("revision")),
        ("content", canvas.prop("content")),
    ]))
}

async fn read_extension(canvas: &Js, ctx: &Js, host: &impl Host) -> Result<Js, ToolError> {
    let chat = ctx.prop("processId");
    if !chat.truthy() || !canvas.prop("processId").strict_eq(&chat) {
        return Ok(failure("Canvas owner unavailable"));
    }
    let instance = host.call("extensions.instance", vec![canvas.clone()]).await?;
    let key = instance.prop("extensionKey");
    let packages = host.call("extensions.packages", vec![]).await?;
    let package = items(&packages)
        .iter()
        .find(|item| item.prop("extension").prop("extensionKey").strict_eq(&key))
        .cloned()
        .unwrap_or(Js::Undef);
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("canvasId", canvas.prop("id")),
        ("revision", canvas.prop("revision")),
        ("type", canvas.prop("type")),
        ("instanceId", instance.prop("instanceId")),
        ("extensionKey", key),
        ("declaredCanvasId", instance.prop("canvasId")),
        ("sourcePath", package.prop("sourcePath")),
        ("assets", package.prop("assetPaths")),
        ("publicationStatus", package.prop("status")),
    ]))
}
