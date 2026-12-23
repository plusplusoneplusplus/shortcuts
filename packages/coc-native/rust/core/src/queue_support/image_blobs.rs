//! Images a legacy queue payload externalized into
//! `<dataDir>/blobs/<taskId>.images.json` (`imagesFilePath`).

use crate::transcripts::json::Json;

/// `ImageBlobStore.loadImages`: the file's JSON array as it is, or an empty
/// array for a missing, unreadable or corrupt file or a non-array root.
pub fn load_images(file_path: &str) -> Vec<Json> {
    let Ok(bytes) = std::fs::read(file_path) else {
        return Vec::new();
    };
    match Json::parse(&String::from_utf8_lossy(&bytes)) {
        Some(Json::Arr(items)) => items,
        _ => Vec::new(),
    }
}
