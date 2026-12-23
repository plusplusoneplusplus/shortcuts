//! Replays `fixtures/attachments/golden.json` (how coc's pre-port TypeScript
//! checked, saved and described a message's files) against `core::attachments`.

use std::fs;
use std::path::{Path, MAIN_SEPARATOR};

use base64::{engine::general_purpose::STANDARD, Engine};
use coc_native_core::attachments::{
    describe, parse_data_url, parse_image_data_url, process_message, remove_temp, BinaryFile,
    TextFile, Upload, MAX_ATTACHMENT_BYTES,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity::short_host_name;

fn rows(key: &str) -> Vec<Js> {
    let mut golden = include_str!("fixtures/attachments/golden.json").to_owned();
    if cfg!(windows) {
        // Windows files have no trailing dot, so neither has the saved name.
        golden = golden.replace("\"_.\"", "\"_\"").replace("<dir>/_.\"", "<dir>/_\"");
    }
    let golden = Js::parse(&golden).unwrap();
    list(&golden.prop(key))
}

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn text(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

fn number(value: &Js) -> Option<f64> {
    match value {
        Js::Num(n) => Some(*n),
        _ => None,
    }
}

fn upload(raw: &Js) -> Upload {
    Upload {
        name: text(&raw.prop("name")),
        mime_type: text(&raw.prop("mimeType")),
        size: number(&raw.prop("size")),
        data_url: text(&raw.prop("dataUrl")),
    }
}

/// The folder's files as the golden has them: name to base64 bytes.
fn saved_files(dir: &Path) -> Js {
    let Ok(entries) = fs::read_dir(dir) else { return Js::Null };
    let mut files: Vec<(String, Js)> = entries
        .map(|entry| {
            let entry = entry.unwrap();
            let bytes = STANDARD.encode(fs::read(entry.path()).unwrap());
            (entry.file_name().into_string().unwrap(), Js::Str(bytes))
        })
        .collect();
    files.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    Js::Obj(files)
}

#[test]
fn data_urls_decode_to_the_same_bytes() {
    for case in rows("parsed") {
        let url = case.prop("dataUrl").js_string();
        let generic = parse_data_url(&url).map_or(Js::Null, |(mime_type, bytes)| {
            Js::obj(vec![
                ("mimeType", Js::str(mime_type)),
                ("buffer", Js::Str(STANDARD.encode(bytes))),
            ])
        });
        assert_eq!(generic, case.prop("generic"), "{url}");
        let image = parse_image_data_url(&url).map_or(Js::Null, |(mime_type, extension, bytes)| {
            Js::obj(vec![
                ("mimeType", Js::str(mime_type)),
                ("extension", Js::str(extension)),
                ("buffer", Js::Str(STANDARD.encode(bytes))),
            ])
        });
        assert_eq!(image, case.prop("image"), "{url}");
    }
}

#[test]
fn messages_save_and_describe_the_same_files() {
    for case in rows("messages") {
        let (body, expected) = (case.prop("body"), case.prop("result"));
        let attachments = list(&body.prop("attachments"));
        let images = list(&body.prop("images"));
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("files").to_string_lossy().into_owned();
        let tmp = root.path().join("tmp").to_string_lossy().into_owned();
        fs::create_dir(&tmp).unwrap();
        let texts: Vec<Option<String>> = images.iter().map(text).collect();
        let uploads = Some(attachments.iter().map(upload).collect());
        let message = process_message(uploads, &texts, &dir, &tmp).unwrap();

        let folder = if case.prop("legacy").truthy() {
            fs::read_dir(&tmp).unwrap().next().unwrap().unwrap().path()
        } else {
            Path::new(&dir).to_owned()
        };
        assert_eq!(saved_files(&folder), case.prop("saved"), "{}", body.to_json());

        let prefix = format!("{}{MAIN_SEPARATOR}", folder.display());
        let plain = |text: &str| Js::Str(text.replace(&prefix, "<dir>/"));
        let files = message.files.iter().map(|file| {
            Js::obj(vec![
                ("type", Js::str("file")),
                ("path", plain(&file.path)),
                ("displayName", Js::str(&file.display_name)),
            ])
        });
        assert_eq!(Js::Arr(files.collect()), expected.prop("sdkAttachments"));
        assert_eq!(plain(&message.context), expected.prop("textContext"));
        let shown = message.image_indexes.iter().map(|&index| {
            if message.from_images {
                images[index].clone()
            } else {
                attachments[index].prop("dataUrl")
            }
        });
        assert_eq!(shown.collect::<Vec<_>>(), list(&expected.prop("validatedImages")));
        let meta = message.accepted.map_or(Js::Undef, |accepted| {
            let meta = accepted.iter().map(|payload| {
                Js::obj(vec![
                    ("name", Js::str(&payload.name)),
                    ("mimeType", Js::str(&payload.mime_type)),
                    ("size", Js::Num(payload.size)),
                    ("category", Js::str(payload.category)),
                ])
            });
            Js::Arr(meta.collect())
        });
        assert_eq!(meta, expected.prop("fileAttachmentMeta"));
    }
}

#[test]
fn files_are_described_the_same_way() {
    for case in rows("described") {
        let texts: Vec<TextFile> = list(&case.prop("texts"))
            .iter()
            .map(|file| TextFile {
                name: file.prop("name").js_string(),
                content: file.prop("content").js_string(),
                file_path: text(&file.prop("filePath")),
                mime_type: text(&file.prop("mimeType")),
                size: number(&file.prop("size")),
            })
            .collect();
        let binaries: Vec<BinaryFile> = list(&case.prop("binaries"))
            .iter()
            .map(|file| BinaryFile {
                name: file.prop("name").js_string(),
                file_path: file.prop("filePath").js_string(),
                mime_type: file.prop("mimeType").js_string(),
                size: file.prop("size").to_number(),
            })
            .collect();
        assert_eq!(Js::Str(describe(&texts, &binaries)), case.prop("context"));
    }
}

/// The size a client reports is not trusted.
#[test]
fn an_oversized_file_is_never_written() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("files");
    let data = STANDARD.encode(vec![0u8; MAX_ATTACHMENT_BYTES + 1]);
    let forged = |name: &str, mime_type: &str| Upload {
        name: Some(name.into()),
        mime_type: Some(mime_type.into()),
        size: Some(1.0),
        data_url: Some(format!("data:{mime_type};base64,{data}")),
    };
    let uploads = vec![forged("a.png", "image/png"), forged("a.txt", "text/plain")];
    let tmp = root.path().to_string_lossy();
    let message = process_message(Some(uploads), &[], &dir.to_string_lossy(), &tmp).unwrap();
    assert!(message.files.is_empty() && message.context.is_empty());
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
}

#[test]
fn temp_folders_and_files_are_removed() {
    let root = tempfile::tempdir().unwrap();
    let (dir, file) = (root.path().join("dir"), root.path().join("file"));
    fs::create_dir_all(dir.join("deep")).unwrap();
    fs::write(&file, "x").unwrap();
    for path in [&dir, &file, &file] {
        remove_temp(&path.to_string_lossy());
        assert!(!path.exists());
    }
}

#[test]
fn host_names_lose_the_same_suffix() {
    for case in rows("hosts") {
        let host = case.prop("host").js_string();
        assert_eq!(Js::str(short_host_name(&host)), case.prop("short"), "{host}");
    }
}
