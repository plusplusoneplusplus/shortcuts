//! Task, diff and note comments as resolve prompt items (the adapters of
//! coc's `comment-resolution.ts`), and the task input of a "Resolve with AI"
//! chat. Attached files resolve against the workspace checkout with Node's
//! `path.resolve` in the given flavour.

use super::{s, str_of, JsJson};
use crate::comment_resolution::{ResolveCommentItem, ResolveReply};
use crate::forge_skills::node_path::posix_normalize;
use crate::sandbox_manager::date_parse;
use crate::storage_snapshot::json::{utf16, ObjectBuilder};
use coc_base::workspace::win32_resolve_in;

/// Which `path` module resolves attached files.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathFlavour {
    Posix,
    Win32,
}

fn string(value: Option<&JsJson>) -> Option<String> {
    str_of(value).map(String::from_utf16_lossy)
}

fn path<'a>(value: &'a JsJson, keys: &[&str]) -> Option<&'a JsJson> {
    keys.iter().try_fold(value, |v, k| v.get(k))
}

fn num(value: Option<&JsJson>) -> Option<f64> {
    match value {
        Some(JsJson::Num(n)) => Some(*n),
        _ => None,
    }
}

fn replies(comment: &JsJson) -> Vec<ResolveReply> {
    comment
        .get("replies")
        .and_then(JsJson::as_array)
        .unwrap_or(&[])
        .iter()
        .map(|r| ResolveReply { author: string(r.get("author")), text: string(r.get("text")) })
        .collect()
}

fn tags(comment: &JsJson) -> Option<Vec<String>> {
    comment
        .get("tags")
        .and_then(JsJson::as_array)
        .map(|t| t.iter().filter_map(|x| string(Some(x))).collect())
}

fn base(comment: &JsJson) -> ResolveCommentItem {
    ResolveCommentItem {
        id: string(comment.get("id")).unwrap_or_default(),
        comment: string(comment.get("comment")).unwrap_or_default(),
        previous_ai_response: string(comment.get("aiResponse")),
        replies: replies(comment),
        ..ResolveCommentItem::default()
    }
}

/// A task comment: located by its first line.
pub fn task_comment_item(c: &JsJson) -> ResolveCommentItem {
    let start = path(c, &["selection", "startLine"]);
    ResolveCommentItem {
        location: Some(format!(
            "Line {}",
            start.map_or_else(|| "undefined".to_owned(), JsJson::to_js_string)
        )),
        selected_text: string(c.get("selectedText")),
        author: string(c.get("author")),
        category: string(c.get("category")),
        tags: tags(c),
        order: num(start).unwrap_or(f64::NAN),
        ..base(c)
    }
}

/// A diff comment: a whole-file comment or one on a diff line.
pub fn diff_comment_item(c: &JsJson) -> ResolveCommentItem {
    let whole_file = crate::comments::is_str(c.get("scope"), "file");
    let start = path(c, &["selection", "diffLineStart"]).filter(|v| **v != JsJson::Null);
    let location = if whole_file {
        Some("Whole file".to_owned())
    } else {
        start.map(|v| format!("Diff line {}", v.to_js_string()))
    };
    ResolveCommentItem {
        location,
        selected_text: if whole_file { None } else { string(c.get("selectedText")) },
        author: string(c.get("author")),
        tags: tags(c),
        order: start.map_or(0.0, |v| num(Some(v)).unwrap_or(f64::NAN)),
        ..base(c)
    }
}

/// A note comment: its quoted text and the words around it, in creation order.
pub fn note_comment_item(c: &JsJson) -> ResolveCommentItem {
    let non_empty = |k: &str| string(path(c, &["anchor", k])).filter(|t| !t.is_empty());
    ResolveCommentItem {
        selected_text: string(path(c, &["anchor", "quotedText"])),
        context_before: non_empty("prefix"),
        context_after: non_empty("suffix"),
        order: string(c.get("createdAt")).map_or(f64::NAN, |t| date_parse(&t)),
        ..base(c)
    }
}

/// `path.posix.resolve(root, file)` for an absolute `root`.
fn posix_resolve(root: &str, file: &str) -> String {
    let joined = if file.starts_with('/') { file.to_owned() } else { format!("{root}/{file}") };
    let normalized = posix_normalize(&format!("/{}", joined.trim_start_matches('/')));
    if normalized.len() > 1 {
        normalized.trim_end_matches('/').to_owned()
    } else {
        normalized
    }
}

/// `path.resolve(root, file)` in `flavour`, `cwd` standing for `process.cwd()`.
pub fn resolve_path(flavour: PathFlavour, cwd: &str, root: &str, file: &str) -> String {
    match flavour {
        PathFlavour::Win32 => win32_resolve_in(cwd, root, &[file]),
        PathFlavour::Posix if root.starts_with('/') || file.starts_with('/') => {
            posix_resolve(root, file)
        }
        PathFlavour::Posix => posix_resolve(&posix_resolve(cwd, root), file),
    }
}

/// The queue input of a resolve chat with the `resolve-comments` tool
/// (`run` is coc's `CommentResolutionRun`).
pub fn resolution_task_input(run: &JsJson, flavour: PathFlavour, cwd: &str) -> JsJson {
    let root = string(run.get("rootPath")).unwrap_or_default();
    let mut context = ObjectBuilder::new().build();
    if let Some(files) = run.get("files").and_then(JsJson::as_array).filter(|f| !f.is_empty()) {
        let resolved = files
            .iter()
            .map(|f| s(&resolve_path(flavour, cwd, &root, &f.to_js_string())))
            .collect();
        context.assign(&utf16("files"), JsJson::Arr(resolved));
    }
    if let Some(JsJson::Obj(binding)) = run.get("binding") {
        for (key, value) in binding {
            context.assign(key, value.clone());
        }
    }
    if let Some(skills) = run.get("skills").filter(|v| v.as_array().is_some_and(|a| !a.is_empty()))
    {
        context.assign(&utf16("skills"), skills.clone());
    }
    let payload = ObjectBuilder::new()
        .set("kind", Some(s("chat")))
        .set("mode", run.get("mode").cloned())
        .set("prompt", run.get("prompt").cloned())
        .set("tools", Some(JsJson::Arr(vec![s("resolve-comments")])))
        .set("workspaceId", run.get("workspaceId").cloned())
        .set("workingDirectory", run.get("rootPath").cloned())
        .set("context", Some(context))
        .build();
    ObjectBuilder::new()
        .set("type", Some(s("chat")))
        .set("priority", Some(s("normal")))
        .set("repoId", run.get("workspaceId").cloned())
        .set("payload", Some(payload))
        .set("config", Some(ObjectBuilder::new().build()))
        .set("displayName", run.get("displayName").cloned())
        .build()
}
