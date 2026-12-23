//! Ids for the images a user attached to a chat, so its agent can pass them to
//! another thread. An id is a hash of the image's data URL: nothing extra is
//! stored, and an agent can only name an image its own chat holds.

use sha2::{Digest, Sha256};

use crate::attachments::parse_data_url;
use crate::ralph::json::Js;

/// Images one message may pass on, as many as one user message keeps.
const MAX_IMAGES: usize = 5;
const ID_PREFIX: &str = "img_";
const ID_DIGITS: usize = 10;

fn image_id(data_url: &str) -> String {
    let digest = Sha256::digest(data_url.as_bytes());
    let hex: String = digest.iter().take(ID_DIGITS / 2).map(|byte| format!("{byte:02x}")).collect();
    format!("{ID_PREFIX}{hex}")
}

fn is_image_id(id: &str) -> bool {
    id.strip_prefix(ID_PREFIX).is_some_and(|digits| {
        digits.len() == ID_DIGITS
            && digits.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn push_new<T: PartialEq>(list: &mut Vec<T>, item: T) {
    if !list.contains(&item) {
        list.push(item);
    }
}

/// The line that names a turn's images in its prompt; empty without images.
pub fn image_ids_block(images: &[String]) -> String {
    let mut ids = Vec::new();
    for image in images.iter().filter(|image| image.starts_with("data:image/")) {
        push_new(&mut ids, image_id(image));
    }
    if ids.is_empty() {
        return String::new();
    }
    format!(
        "\n\n<attached_images ids=\"{}\">To give another thread these images, pass their ids in \
         send_message `attachments`.</attached_images>",
        ids.join(", ")
    )
}

/// An image to send on; `image` is its place in the chat's images.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatImageAttachment {
    pub name: String,
    pub mime_type: String,
    pub size: usize,
    pub image: usize,
}

fn extension(mime_type: &str) -> String {
    let subtype = mime_type.split('/').nth(1).unwrap_or("png").to_lowercase();
    match subtype.as_str() {
        "jpeg" => "jpg".to_owned(),
        "svg+xml" => "svg".to_owned(),
        other => {
            let plain: String = other.chars().filter(char::is_ascii_alphanumeric).collect();
            if plain.is_empty() {
                "png".to_owned()
            } else {
                plain
            }
        }
    }
}

/// The chat's images with the given ids. One unknown id refuses them all, so a
/// thread never starts with some of its images missing. An error is the text
/// the agent reads.
pub fn chat_image_attachments(
    ids: &[Js],
    images: &[String],
) -> Result<Vec<ChatImageAttachment>, String> {
    let mut wanted: Vec<&Js> = Vec::new();
    for id in ids {
        push_new(&mut wanted, id);
    }
    if wanted.len() > MAX_IMAGES {
        return Err(format!("attachments takes at most {MAX_IMAGES} image ids."));
    }
    let listed =
        |ids: Vec<&&Js>| ids.iter().map(|id| id.js_string()).collect::<Vec<_>>().join(", ");
    let bad: Vec<_> =
        wanted.iter().filter(|id| !matches!(id, Js::Str(id) if is_image_id(id))).collect();
    if !bad.is_empty() {
        return Err(format!(
            "Invalid attachment id: {}. Use the img_… ids listed with the user's message.",
            listed(bad)
        ));
    }
    let known: Vec<String> = images.iter().map(|image| image_id(image)).collect();
    let place = |id: &Js| known.iter().position(|known| *known == id.js_string());
    let missing: Vec<_> = wanted.iter().filter(|id| place(id).is_none()).collect();
    if !missing.is_empty() {
        return Err(format!(
            "Unknown attachment id: {}. Only images attached to this chat can be sent. No message was sent.",
            listed(missing)
        ));
    }
    let attachment = |id: &&Js| {
        let (id, image) = (id.js_string(), place(id).unwrap_or_default());
        let (mime_type, bytes) = parse_data_url(&images[image])
            .ok_or_else(|| format!("Image {id} could not be read. No message was sent."))?;
        let name = format!("{id}.{}", extension(&mime_type));
        Ok(ChatImageAttachment { name, mime_type, size: bytes.len(), image })
    };
    wanted.iter().map(attachment).collect()
}
