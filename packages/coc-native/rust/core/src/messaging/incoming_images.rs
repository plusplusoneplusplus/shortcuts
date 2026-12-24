//! Saves the images of one message for the chat turn it starts.

use std::path::Path;

use base64::prelude::{Engine, BASE64_STANDARD};

use super::pending_images::MAX_IMAGES;
use crate::attachments::{
    process_message, remove_temp, Payload, SavedFile, Upload, MAX_ATTACHMENT_BYTES,
};
use crate::canvas::fsx::{mkdir_p, Failure};
use crate::ralph::json::Js;
use crate::storage_snapshot::layout::repo_data_path;

/// Most bytes the images of one message have together.
pub const MAX_BATCH_BYTES: usize = MAX_ATTACHMENT_BYTES;

/// Why the images of a message can't be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    BatchLimit,
    Workspace,
    Storage,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Refusal::BatchLimit => "batch-limit",
            Refusal::Workspace => "workspace",
            Refusal::Storage => "storage",
        }
    }

    /// What the sender is told.
    pub fn message(self) -> String {
        match self {
            Refusal::BatchLimit => format!("Send at most {MAX_IMAGES} images at a time."),
            Refusal::Workspace => "Select a local repository before sending images.".into(),
            Refusal::Storage => {
                "Could not save the images. Check server storage and send them again.".into()
            }
        }
    }
}

/// A downloaded image.
#[derive(Clone, Debug, PartialEq)]
pub struct Image {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

/// The saved images of one message. Whoever holds them removes their folder,
/// until a turn takes it over.
#[derive(Clone, Debug, PartialEq)]
pub struct IncomingImages {
    pub dir: String,
    pub files: Vec<SavedFile>,
    /// The images as data URLs, for the chat's history.
    pub shown: Vec<String>,
    pub accepted: Vec<Payload>,
}

impl IncomingImages {
    /// What a chat task's payload has of them.
    pub fn task_fields(&self) -> Vec<(&'static str, Js)> {
        let files = self.files.iter().map(|file| {
            Js::obj(vec![
                ("type", Js::str("file")),
                ("path", Js::str(&file.path)),
                ("displayName", Js::str(&file.display_name)),
            ])
        });
        vec![
            ("attachments", Js::Arr(files.collect())),
            ("imageTempDir", Js::str(&self.dir)),
            ("images", Js::Arr(self.shown.iter().map(Js::str).collect())),
        ]
    }

    pub fn discard(self) {
        remove_temp(&self.dir);
    }
}

/// Whether images can be saved for `workspace_id`: its id is one folder name
/// on every system, and there are neither none nor too many.
pub fn check(workspace_id: &str, images: usize) -> Result<(), Refusal> {
    let portable = workspace_id.starts_with(|c: char| c.is_ascii_alphanumeric())
        && workspace_id.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if !portable {
        return Err(Refusal::Workspace);
    }
    if images == 0 || images > MAX_IMAGES {
        return Err(Refusal::BatchLimit);
    }
    Ok(())
}

/// Saves all of `images` in a new folder of the repo's data, or none.
pub fn save(
    data_dir: &str,
    workspace_id: &str,
    images: Vec<Image>,
) -> Result<IncomingImages, Refusal> {
    check(workspace_id, images.len())?;
    let root = repo_data_path(data_dir, workspace_id, "attachments");
    let dir = new_folder(&root).map_err(|_| Refusal::Storage)?;
    fill(&dir, images).inspect_err(|_| remove_temp(&dir))
}

fn new_folder(root: &str) -> Result<String, Failure> {
    mkdir_p(root)?;
    let made = tempfile::Builder::new().prefix("incoming-").tempdir_in(Path::new(root));
    let made = made.map_err(|error| Failure::io(&error, "mkdtemp", root, None))?;
    Ok(made.keep().to_string_lossy().into_owned())
}

fn fill(dir: &str, images: Vec<Image>) -> Result<IncomingImages, Refusal> {
    let count = images.len();
    let uploads = images.into_iter().enumerate().map(|(index, image)| Upload {
        name: Some(format!("image-{}", index + 1)),
        size: Some(image.bytes.len() as f64),
        data_url: Some(format!(
            "data:{};base64,{}",
            image.mime_type,
            BASE64_STANDARD.encode(image.bytes)
        )),
        mime_type: Some(image.mime_type),
    });
    let saved =
        process_message(Some(uploads.collect()), &[], dir, dir).map_err(|_| Refusal::Storage)?;
    let accepted = saved.accepted.unwrap_or_default();
    if [saved.files.len(), saved.image_indexes.len(), accepted.len()] != [count; 3] {
        return Err(Refusal::Storage);
    }
    let shown = accepted.iter().map(|image| image.data_url.clone()).collect();
    Ok(IncomingImages { dir: dir.to_owned(), files: saved.files, shown, accepted })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn png() -> Image {
        Image { mime_type: "image/png".into(), bytes: vec![137, 80, 78, 71, 13, 10, 26, 10] }
    }

    #[test]
    fn only_a_plain_folder_name_can_be_a_repo() {
        for id in ["", "..", "../workspace", "/workspace", "a/b", "a\\b", "C:drive", "ws\0id", "é"]
        {
            assert_eq!(check(id, 1), Err(Refusal::Workspace), "{id}");
        }
        assert_eq!(check("ws-1.a_b", 5), Ok(()));
        assert_eq!(check("ws", 0), Err(Refusal::BatchLimit));
        assert_eq!(check("ws", 6), Err(Refusal::BatchLimit));
    }

    #[test]
    fn a_failed_save_leaves_no_folder() {
        let data = tempfile::tempdir().unwrap();
        let root = data.path().join("repos/ws/attachments");
        // A folder in the place of the second file makes its write fail.
        fs::create_dir_all(root.join("incoming-1/image-2.png")).unwrap();
        let dir = root.join("incoming-1").to_string_lossy().into_owned();
        assert_eq!(fill(&dir, vec![png(), png()]), Err(Refusal::Storage));
        assert!(root.join("incoming-1/image-1.png").exists());

        // Not an image type the history shows.
        let odd = Image { mime_type: "text/plain".into(), bytes: b"x".to_vec() };
        let data_dir = data.path().to_string_lossy();
        fs::remove_dir_all(root.join("incoming-1")).unwrap();
        assert_eq!(save(&data_dir, "ws", vec![png(), odd]), Err(Refusal::Storage));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);

        fs::remove_dir(&root).unwrap();
        fs::write(&root, "occupied").unwrap();
        assert_eq!(save(&data_dir, "ws", vec![png()]), Err(Refusal::Storage));
        assert_eq!(fs::read_to_string(&root).unwrap(), "occupied");
    }

    #[test]
    fn saved_images_are_what_a_task_takes() {
        let data = tempfile::tempdir().unwrap();
        let jpeg = Image { mime_type: "image/jpeg".into(), bytes: vec![255, 216, 255, 1] };
        let saved = save(&data.path().to_string_lossy(), "ws", vec![png(), jpeg]).unwrap();
        let names: Vec<_> = saved.files.iter().map(|file| file.display_name.as_str()).collect();
        assert_eq!(names, ["image-1", "image-2"]);
        assert!(saved.files[1].path.ends_with("image-2.jpg"));
        assert_eq!(fs::read(&saved.files[0].path).unwrap(), png().bytes);
        let fields = Js::obj(saved.task_fields());
        assert_eq!(fields.prop("imageTempDir"), Js::str(&saved.dir));
        assert_eq!(saved.shown[1], "data:image/jpeg;base64,/9j/AQ==");
        let dir = saved.dir.clone();
        saved.discard();
        assert!(!Path::new(&dir).exists());
    }
}
