//! Carries this server's chat attachments to a remote sandbox's first message.
//!
//! A project orchestrator that starts a thread on a remote server writes the
//! thread's prompt itself and can only point at its own uploads by path
//! (`<tmpdir>/coc-attach-XXXX/<name>`). Those paths mean nothing on another
//! machine, so each file is read here, sent as a wire attachment (`dataUrl`)
//! and named in the prompt instead of its path. Only files directly inside a
//! `coc-attach-*` folder of this server's temp dir are found, so a prompt
//! can't be used to ship arbitrary local files.

use std::fs;
use std::io::ErrorKind;

use base64::Engine;

use crate::devtunnel::js::regex;
use crate::file_category::file_category_by_name;
use crate::forge_skills::node_path;
use crate::language_servers::runtimes::native_realpath;
use crate::llm_tools::items;
use crate::ralph::json::Js;

/// Same cap as a chat message's own attachments.
const MAX_FORWARDED: usize = 10;

/// This server's temp dir, as written and resolved (macOS `/var` vs `/private/var`).
pub fn temp_roots(tmp_dir: &str) -> Js {
    let mut roots = vec![tmp_dir.to_owned()];
    roots.extend(native_realpath(tmp_dir).filter(|real| real != tmp_dir));
    let trimmed = roots.iter().map(|root| Js::str(root.trim_end_matches(['/', '\\'])));
    Js::Arr(trimmed.collect())
}

/// The upload paths `content` names, in order of first appearance under each
/// of `roots`, without duplicates.
pub fn find(args: &Js) -> Js {
    let content = args.prop("content").js_string();
    let mut found: Vec<Js> = Vec::new();
    for root in items(&args.prop("roots")).iter().map(Js::js_string).filter(|r| !r.is_empty()) {
        let upload = regex(
            &format!(
                r#"{}[\\/]coc-attach-[A-Za-z0-9_-]+[\\/][^\s'"`<>()\[\]{{}}\\/]+"#,
                regress::escape(&root)
            ),
            "",
        );
        for hit in upload.find_iter(&content) {
            // A folder inside the upload folder is not an upload.
            if content[hit.end()..].starts_with(['/', '\\']) {
                continue;
            }
            // Prose punctuation right after a path is not part of the file name.
            let path =
                Js::str(content[hit.range()].trim_end_matches(['.', ',', ';', ':', '!', '?']));
            if !found.contains(&path) {
                found.push(path);
            }
        }
    }
    Js::Arr(found)
}

fn mime_type(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or_default().to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        _ if file_category_by_name(name) == "text" => "text/plain",
        _ => "application/octet-stream",
    }
}

/// The file's bytes, or why it is left out.
fn read(path: &str, max_size: f64) -> Result<Vec<u8>, &'static str> {
    let failed = |error: std::io::Error| match error.kind() {
        ErrorKind::NotFound => "missing",
        _ => "unreadable",
    };
    let stat = fs::metadata(path).map_err(failed)?;
    if !stat.is_file() {
        return Err("not-file");
    }
    if stat.len() as f64 > max_size {
        return Err("too-large");
    }
    fs::read(path).map_err(failed)
}

/// Reads `paths` into attachments and names them in `content`. Files that are
/// gone, too large or unreadable are counted by reason and their paths left as
/// written; the counts never expose local paths, names or errors.
pub fn forward(args: &Js) -> Js {
    let mut content = args.prop("content").js_string();
    let max_size = args.prop("maxSize").to_number();
    let mut attachments = Vec::new();
    let mut omissions = Js::obj(vec![]);
    for (index, path) in items(&args.prop("paths")).iter().map(Js::js_string).enumerate() {
        let file = if index >= MAX_FORWARDED { Err("limit") } else { read(&path, max_size) };
        let bytes = match file {
            Ok(bytes) => bytes,
            Err(reason) => {
                let seen = omissions.get(reason).map_or(0.0, Js::to_number);
                omissions.set(reason, Js::Num(seen + 1.0));
                continue;
            }
        };
        let name = node_path::basename(&path);
        let mime = mime_type(&name);
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        content = content.replace(&path, &format!("{name} (attached to this message)"));
        attachments.push(Js::obj(vec![
            ("name", Js::Str(name)),
            ("mimeType", Js::str(mime)),
            ("size", Js::Num(bytes.len() as f64)),
            ("dataUrl", Js::Str(format!("data:{mime};base64,{data}"))),
        ]));
    }
    Js::obj(vec![
        ("content", Js::Str(content)),
        ("attachments", Js::Arr(attachments)),
        ("omissions", omissions),
    ])
}

/// What to tell the user about left out files; undefined when there are none.
pub fn omission_warning(omissions: &Js) -> Js {
    let counts: Vec<String> = omissions
        .spread_entries()
        .iter()
        .map(|(reason, count)| format!("{reason}: {}", count.js_string()))
        .collect();
    if counts.is_empty() {
        return Js::Undef;
    }
    Js::Str(format!("Optional attachments omitted ({}).", counts.join(", ")))
}
