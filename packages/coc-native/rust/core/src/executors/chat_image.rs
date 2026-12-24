//! The chat image policy (was coc `server/executors/chat-image-policy.ts`):
//! which attachments are images, the failure texts both messaging answer
//! relays send, the Copilot vision check and the cleanup of a turn's
//! temporary attachment folder that keeps admitted images readable.
//!
//! coc keeps the WSL transport check and the revalidation of connector image
//! files, which stream through `downloadInboundImage`.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;

use crate::attachments;
use crate::forge_skills::node_path;
use crate::transcripts::json::Json;

/// Fixed messages safe to send through either messaging answer relay, by
/// their old `CHAT_IMAGE_FAILURE_TEXT` keys.
pub const FAILURE_TEXT: [(&str, &str); 5] = [
    ("storage", "The saved images are missing or invalid. Send the images again with your instructions."),
    ("provider", "This provider cannot receive image attachments. Select Copilot, Codex, or Claude and send the images again."),
    ("wsl", "These image attachments cannot be accessed from this WSL workspace. Send the images again from the same workspace."),
    ("model", "This model cannot receive image attachments. Select a model with vision support and send the images again."),
    ("unknownModel", "Image support could not be confirmed for this model. Select an explicit Copilot model with vision support and send the images again."),
];

/// `CHAT_IMAGE_FAILURE_TEXT` as a JSON object in its old key order.
pub fn failure_text_json() -> String {
    Json::Obj(
        FAILURE_TEXT.iter().map(|(k, v)| ((*k).to_owned(), Json::Str((*v).to_owned()))).collect(),
    )
    .stringify()
}

/// The message of this name.
pub fn failure_text(name: &str) -> &'static str {
    FAILURE_TEXT.iter().find(|(kind, _)| *kind == name).map_or("", |(_, text)| *text)
}

/// `/\.(?:png|jpe?g|gif|webp)$/i.test(path)`.
pub fn is_image_path(path: &str) -> bool {
    let lower = path.get(path.len().saturating_sub(5)..).map(str::to_ascii_lowercase);
    let lower = match lower {
        Some(tail) => tail,
        // A multi-byte character sits inside the last five bytes.
        None => {
            let tail: String =
                path.chars().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect();
            tail.to_ascii_lowercase()
        }
    };
    [".png", ".jpg", ".jpeg", ".gif", ".webp"].iter().any(|ext| lower.ends_with(ext))
}

/// An attachment as the policy reads it: its `type` and `String(path)`.
pub struct AttachmentRef<'a> {
    pub kind: Option<&'a str>,
    pub path: &'a str,
}

/// `getChatImageAttachments`: whether the attachment is an image file.
pub fn is_image_attachment(attachment: &AttachmentRef) -> bool {
    attachment.kind == Some("file") && is_image_path(attachment.path)
}

/// `assertCopilotImageModel`: the `FAILURE_TEXT` key of the refusal, or
/// `None` when the model takes images. `model` is the catalog entry's id and
/// `capabilities.supports.vision`.
pub fn copilot_model_failure(model_id: Option<&str>, model: Option<&Json>) -> Option<&'static str> {
    let model_id = model_id.filter(|id| !id.is_empty());
    let id = model.and_then(|m| m.get("id"));
    let vision = model.and_then(|m| m.get("vision"));
    match (model_id, id, vision) {
        (Some(want), Some(Json::Str(id)), Some(Json::Bool(vision))) if want == id => {
            (!vision).then_some("model")
        }
        _ => Some("unknownModel"),
    }
}

/// `path.extname`.
fn extname(p: &str) -> String {
    let base = node_path::basename(p);
    match base.rfind('.') {
        None | Some(0) => String::new(),
        Some(_) if base == ".." => String::new(),
        Some(i) => base[i..].to_owned(),
    }
}

/// `cleanupChatAttachmentTempDir`: removes the temp folder, or, when it holds
/// image files of this turn (by name or by the extension of a decodable image
/// data URL), everything in it but those. Returns `true` when the folder
/// could not be listed for another reason than not existing (coc logs it).
pub fn cleanup_temp_dir(
    cwd: &str,
    temp_dir: &str,
    attachments: &[AttachmentRef],
    images: &[Option<&str>],
) -> bool {
    if temp_dir.is_empty() {
        return false;
    }
    let image_extensions: HashSet<String> = images
        .iter()
        .flatten()
        .filter_map(|image| attachments::parse_image_data_url(image))
        .map(|(_, extension, _)| format!(".{extension}"))
        .collect();
    let resolved_dir = node_path::resolve(cwd, &[temp_dir]);
    let keep: HashSet<String> = attachments
        .iter()
        .filter(|a| is_image_attachment(a))
        .chain(attachments.iter().filter(|a| {
            a.kind == Some("file") && image_extensions.contains(&extname(a.path).to_lowercase())
        }))
        .map(|a| node_path::resolve(cwd, &[a.path]))
        .filter(|path| node_path::dirname(path) == resolved_dir)
        .collect();
    if keep.is_empty() {
        attachments::remove_temp(temp_dir);
        return false;
    }
    let names: Vec<String> = match fs::read_dir(temp_dir) {
        Ok(entries) => entries
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect(),
        Err(error) if error.kind() == ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    // Upload directories can also contain text/binary attachments; keep their cleanup.
    for name in names {
        let file_path = node_path::join(&[temp_dir, &name]);
        if !keep.contains(&node_path::resolve(cwd, &[&file_path])) {
            attachments::remove_temp(&file_path);
        }
    }
    false
}
