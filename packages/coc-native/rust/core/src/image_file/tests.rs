use std::fs;

use super::*;

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xe0];

fn file(dir: &tempfile::TempDir, name: &str, bytes: &[u8]) -> String {
    let path = dir.path().join(name);
    fs::write(&path, bytes).unwrap();
    path.to_string_lossy().into_owned()
}

#[test]
fn extensions_follow_node_extname() {
    assert_eq!(image_extension("/a/b/photo.PNG"), "png");
    assert_eq!(image_extension("/a/b.dir/photo"), "");
    assert_eq!(image_extension("/a/.png"), "");
    assert_eq!(image_extension("/a/..png"), "png");
    assert_eq!(image_extension("/a/x.tar.JPEG"), "jpeg");
    assert_eq!(image_extension("/a/photo.png/"), "png");
    assert_eq!(image_extension("photo."), "");
    assert_eq!(image_extension(".."), "");
    assert!(is_image_file_path("x.svg"));
    assert!(!is_supported_codex_image_path("x.svg"));
    assert!(is_supported_codex_image_path("x.webp"));
    assert!(!is_image_file_path("x.bmp"));
}

#[test]
fn sniffs_supported_and_unsupported_formats() {
    assert_eq!(sniff_claude_media_type(PNG), Some(ClaudeMediaType::Png));
    assert_eq!(sniff_claude_media_type(JPEG), Some(ClaudeMediaType::Jpeg));
    assert_eq!(sniff_claude_media_type(b"GIF89a.."), Some(ClaudeMediaType::Gif));
    assert_eq!(sniff_claude_media_type(b"GIF87a"), Some(ClaudeMediaType::Gif));
    assert_eq!(sniff_claude_media_type(b"GIF88a"), None);
    assert_eq!(sniff_claude_media_type(b"RIFF\0\0\0\0WEBPVP8 "), Some(ClaudeMediaType::Webp));
    assert_eq!(sniff_claude_media_type(b"RIFF\0\0\0\0WAVE"), None);
    assert_eq!(sniff_claude_media_type(&PNG[..7]), None);
    assert_eq!(sniff_unsupported_image_format(b"BMxx"), Some("bmp"));
    assert_eq!(sniff_unsupported_image_format(b"II*\0"), Some("tiff"));
    assert_eq!(sniff_unsupported_image_format(b"MM\0*"), Some("tiff"));
    assert_eq!(sniff_unsupported_image_format(&[0, 0, 1, 0]), Some("ico"));
    assert_eq!(sniff_unsupported_image_format(b"\0\0\0\x18ftypAVIF"), Some("avif"));
    assert_eq!(sniff_unsupported_image_format(b"\0\0\0\x18ftypavis"), Some("avif"));
    assert_eq!(sniff_unsupported_image_format(b"\0\0\0\x18ftypheic"), Some("heic"));
    assert_eq!(sniff_unsupported_image_format(b"\0\0\0\x18ftypmif1"), Some("heic"));
    assert_eq!(sniff_unsupported_image_format(b"\0\0\0\x18ftypisom"), Some("heif"));
    assert_eq!(sniff_unsupported_image_format(b"hello"), None);
}

#[test]
fn data_urls_for_image_files_only() {
    let dir = tempfile::tempdir().unwrap();
    let png = file(&dir, "a.png", PNG);
    assert_eq!(
        image_file_data_url(&png).unwrap(),
        format!("data:image/png;base64,{}", "iVBORw0KGgoAAAAA")
    );
    let svg = file(&dir, "a.svg", b"<svg/>");
    assert_eq!(image_file_data_url(&svg).unwrap(), "data:image/svg+xml;base64,PHN2Zy8+");
    // By extension only: the bytes don't matter here.
    let fake = file(&dir, "a.jpg", b"text");
    assert_eq!(image_file_data_url(&fake).unwrap(), "data:image/jpeg;base64,dGV4dA==");
    assert_eq!(image_file_data_url(&file(&dir, "a.txt", PNG)), None);
    assert_eq!(image_file_data_url(&dir.path().join("missing.png").to_string_lossy()), None);
    fs::create_dir(dir.path().join("d.png")).unwrap();
    assert_eq!(image_file_data_url(&dir.path().join("d.png").to_string_lossy()), None);
}

fn skip_of(evaluation: Option<ClaudeImageEvaluation>) -> ClaudeImageSkip {
    match evaluation {
        Some(ClaudeImageEvaluation::Skip(skip)) => skip,
        other => panic!("expected a skip, got {other:?}"),
    }
}

#[test]
fn claude_detection_is_content_first() {
    let dir = tempfile::tempdir().unwrap();
    // A PNG whose temp file lost its extension still goes through.
    match evaluate_claude_image_file(&file(&dir, "upload", PNG)) {
        Some(ClaudeImageEvaluation::Image { media_type, data, extension }) => {
            assert_eq!(media_type, ClaudeMediaType::Png);
            assert_eq!(data, PNG);
            assert_eq!(extension, "");
        }
        other => panic!("{other:?}"),
    }
    // Bytes beat a wrong extension.
    assert!(matches!(
        evaluate_claude_image_file(&file(&dir, "x.gif", JPEG)),
        Some(ClaudeImageEvaluation::Image { media_type: ClaudeMediaType::Jpeg, .. })
    ));
    // An extension is the fallback for unknown bytes.
    assert!(matches!(
        evaluate_claude_image_file(&file(&dir, "x.webp", b"synthetic")),
        Some(ClaudeImageEvaluation::Image { media_type: ClaudeMediaType::Webp, .. })
    ));
    // Not an image at all: silent.
    assert_eq!(evaluate_claude_image_file(&file(&dir, "notes.txt", b"hello")), None);
    assert_eq!(evaluate_claude_image_file(&file(&dir, "x.svg", b"<svg/>")), None);
}

#[test]
fn claude_skips_carry_safe_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let skip =
        skip_of(evaluate_claude_image_file(&file(&dir, "photo.heic", b"\0\0\0\x18ftypheic....")));
    assert_eq!(skip.reason, ClaudeImageSkipReason::UnsupportedFormat);
    assert_eq!(
        (skip.extension.as_str(), skip.detected_format, skip.media_type, skip.byte_size),
        ("heic", Some("heic"), None, None)
    );

    let missing = dir.path().join("gone.png").to_string_lossy().into_owned();
    let skip = skip_of(evaluate_claude_image_file(&missing));
    assert_eq!(
        (skip.reason, skip.media_type),
        (ClaudeImageSkipReason::ReadError, Some(ClaudeMediaType::Png))
    );
    assert_eq!(evaluate_claude_image_file(&dir.path().join("gone.txt").to_string_lossy()), None);

    fs::create_dir(dir.path().join("folder.jpg")).unwrap();
    let skip =
        skip_of(evaluate_claude_image_file(&dir.path().join("folder.jpg").to_string_lossy()));
    assert_eq!(
        (skip.reason, skip.media_type),
        (ClaudeImageSkipReason::NotARegularFile, Some(ClaudeMediaType::Jpeg))
    );
    fs::create_dir(dir.path().join("folder")).unwrap();
    assert_eq!(evaluate_claude_image_file(&dir.path().join("folder").to_string_lossy()), None);
}

#[test]
fn oversized_files_are_sniffed_from_their_header() {
    let dir = tempfile::tempdir().unwrap();
    let mut big = PNG.to_vec();
    big.resize(MAX_IMAGE_FILE_SIZE as usize + 1, 0);
    let skip = skip_of(evaluate_claude_image_file(&file(&dir, "big", &big)));
    assert_eq!(skip.reason, ClaudeImageSkipReason::TooLarge);
    assert_eq!(
        (skip.byte_size, skip.media_type),
        (Some(MAX_IMAGE_FILE_SIZE + 1), Some(ClaudeMediaType::Png))
    );
    assert_eq!(image_file_data_url(&file(&dir, "big.png", &big)), None);

    big[..2].copy_from_slice(b"BM");
    let skip = skip_of(evaluate_claude_image_file(&file(&dir, "big.bin", &big)));
    assert_eq!(
        (skip.reason, skip.detected_format, skip.media_type),
        (ClaudeImageSkipReason::TooLarge, Some("bmp"), None)
    );

    big[..2].copy_from_slice(b"xx");
    assert_eq!(evaluate_claude_image_file(&file(&dir, "big.bin2", &big)), None);
    let skip = skip_of(evaluate_claude_image_file(&file(&dir, "big.jpeg", &big)));
    assert_eq!(skip.media_type, Some(ClaudeMediaType::Jpeg));

    // Exactly at the limit still goes through.
    let mut at = JPEG.to_vec();
    at.resize(MAX_IMAGE_FILE_SIZE as usize, 0);
    assert!(matches!(
        evaluate_claude_image_file(&file(&dir, "at", &at)),
        Some(ClaudeImageEvaluation::Image { .. })
    ));
}
