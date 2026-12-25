//! Contract tests for `repo_files` path containment and blob I/O — the shapes
//! and error messages the `/api/repos/:id/blob` routes depend on.

use std::fs;
use std::path::Path;

use coc_native_core::repo_files::{
    mime_type, read_blob, resolve_in_root, write_blob, RepoFilesError, MAX_BLOB_SIZE,
    MAX_TEXT_BLOB_SIZE,
};

fn repo() -> tempfile::TempDir {
    tempfile::tempdir().expect("tempdir")
}

#[test]
fn leading_separators_are_repo_relative() {
    let dir = repo();
    let root = dir.path();
    for spelling in ["/src/a.ts", "\\src/a.ts", "//src/a.ts", "src/./a.ts", "src/x/../a.ts"] {
        let resolved = resolve_in_root(root, spelling).expect(spelling);
        assert!(resolved.ends_with(Path::new("src").join("a.ts")), "{spelling}");
    }
    for spelling in ["", "/", ".", "\\"] {
        assert_eq!(resolve_in_root(root, spelling).unwrap(), root, "{spelling:?}");
    }
}

#[test]
fn lexical_traversal_is_rejected() {
    let dir = repo();
    for spelling in ["..", "../x", "src/../../x", "/../x"] {
        let err = resolve_in_root(dir.path(), spelling).unwrap_err();
        assert!(matches!(err, RepoFilesError::PathTraversal), "{spelling}");
        assert_eq!(err.to_string(), "Path traversal detected: path escapes repo root");
    }
    // A sibling whose name merely starts with the root's name is still outside.
    let name = dir.path().file_name().unwrap().to_string_lossy().into_owned();
    assert!(resolve_in_root(dir.path(), &format!("../{name}-evil/x")).is_err());
}

#[test]
fn reads_text_with_mime_and_marks_lossy_utf8() {
    let dir = repo();
    fs::write(dir.path().join("a.TS"), b"const x = 1;\n\xff\n").unwrap();
    let blob = read_blob(dir.path(), "a.TS").unwrap();
    assert_eq!(blob.encoding, "utf-8");
    assert!(blob.invalid_utf8);
    assert_eq!(blob.mime_type, "application/typescript");
    assert_eq!(blob.content, "const x = 1;\n\u{fffd}\n");
}

#[test]
fn nul_in_first_8k_is_binary_base64() {
    let dir = repo();
    fs::write(dir.path().join("img.png"), [0x89, b'P', 0, 1]).unwrap();
    let blob = read_blob(dir.path(), "img.png").unwrap();
    assert_eq!(blob.encoding, "base64");
    assert!(!blob.invalid_utf8);
    assert_eq!(blob.content, "iVAAAQ==");
    assert_eq!(blob.mime_type, "image/png");

    // A NUL past the probe window does not make the file binary.
    let mut late = vec![b'a'; 8192];
    late.push(0);
    fs::write(dir.path().join("late.bin"), &late).unwrap();
    assert_eq!(read_blob(dir.path(), "late.bin").unwrap().encoding, "utf-8");
}

#[test]
fn read_errors_keep_route_messages() {
    let dir = repo();
    fs::create_dir(dir.path().join("sub")).unwrap();
    fs::write(dir.path().join("big.txt"), vec![b'a'; MAX_TEXT_BLOB_SIZE as usize + 1]).unwrap();
    fs::write(dir.path().join("cap.txt"), vec![b'a'; MAX_TEXT_BLOB_SIZE as usize]).unwrap();

    assert_eq!(
        read_blob(dir.path(), "nope.txt").unwrap_err().to_string(),
        "File not found: nope.txt"
    );
    assert_eq!(read_blob(dir.path(), "sub").unwrap_err().to_string(), "Not a file: sub");
    assert_eq!(
        read_blob(dir.path(), "big.txt").unwrap_err().to_string(),
        "File exceeds maximum size of 10485760 bytes: big.txt"
    );
    assert!(read_blob(dir.path(), "cap.txt").is_ok());
    assert!(matches!(read_blob(dir.path(), "../x").unwrap_err(), RepoFilesError::PathTraversal));
}

#[test]
fn large_source_text_round_trips_at_utf8_byte_boundary() {
    let dir = repo();
    let content = "😀".repeat(MAX_TEXT_BLOB_SIZE as usize / 4);
    assert_eq!(content.len(), 10 * 1024 * 1024);
    write_blob(dir.path(), "src/large.ts", &content).unwrap();
    assert_eq!(read_blob(dir.path(), "src/large.ts").unwrap().content, content);
    write_blob(dir.path(), "src/large.ts", &(content + "x")).unwrap();
    assert!(matches!(read_blob(dir.path(), "src/large.ts"), Err(RepoFilesError::TextTooLarge(_))));
}

#[test]
fn binary_and_image_caps_stay_at_one_mib() {
    let dir = repo();
    for (name, byte) in [("binary.bin", 0), ("image.svg", b'x')] {
        fs::write(dir.path().join(name), vec![byte; MAX_BLOB_SIZE as usize]).unwrap();
        assert!(read_blob(dir.path(), name).is_ok());
        fs::write(dir.path().join(name), vec![byte; MAX_BLOB_SIZE as usize + 1]).unwrap();
        assert_eq!(
            read_blob(dir.path(), name).unwrap_err().to_string(),
            format!("File exceeds maximum size of 1048576 bytes: {name}")
        );
    }
}

#[test]
fn mime_follows_node_extname() {
    assert_eq!(mime_type(Path::new("x/.env")), "application/octet-stream");
    assert_eq!(mime_type(Path::new("prod.env")), "text/plain");
    assert_eq!(mime_type(Path::new("README.MD")), "text/markdown");
    assert_eq!(mime_type(Path::new("Makefile")), "application/octet-stream");
    assert_eq!(mime_type(Path::new("file.")), "application/octet-stream");
}

#[test]
fn every_supported_extension_keeps_its_mime() {
    // The public blob contract, independent of the production alias grouping.
    let expected = [
        ("js", "application/javascript"),
        ("mjs", "application/javascript"),
        ("cjs", "application/javascript"),
        ("ts", "application/typescript"),
        ("tsx", "application/typescript"),
        ("jsx", "application/javascript"),
        ("json", "application/json"),
        ("html", "text/html"),
        ("htm", "text/html"),
        ("css", "text/css"),
        ("md", "text/markdown"),
        ("markdown", "text/markdown"),
        ("txt", "text/plain"),
        ("xml", "application/xml"),
        ("yaml", "application/x-yaml"),
        ("yml", "application/x-yaml"),
        ("toml", "application/toml"),
        ("sh", "application/x-sh"),
        ("bash", "application/x-sh"),
        ("py", "text/x-python"),
        ("rb", "text/x-ruby"),
        ("go", "text/x-go"),
        ("rs", "text/x-rust"),
        ("java", "text/x-java"),
        ("c", "text/x-c"),
        ("cpp", "text/x-c++"),
        ("h", "text/x-c"),
        ("hpp", "text/x-c++"),
        ("cs", "text/x-csharp"),
        ("swift", "text/x-swift"),
        ("kt", "text/x-kotlin"),
        ("scala", "text/x-scala"),
        ("php", "text/x-php"),
        ("sql", "application/sql"),
        ("graphql", "application/graphql"),
        ("svg", "image/svg+xml"),
        ("png", "image/png"),
        ("jpg", "image/jpeg"),
        ("jpeg", "image/jpeg"),
        ("gif", "image/gif"),
        ("webp", "image/webp"),
        ("ico", "image/x-icon"),
        ("pdf", "application/pdf"),
        ("zip", "application/zip"),
        ("gz", "application/gzip"),
        ("tar", "application/x-tar"),
        ("wasm", "application/wasm"),
        ("woff", "font/woff"),
        ("woff2", "font/woff2"),
        ("ttf", "font/ttf"),
        ("eot", "application/vnd.ms-fontobject"),
        ("env", "text/plain"),
        ("log", "text/plain"),
        ("csv", "text/csv"),
        ("lock", "text/plain"),
    ];
    for (extension, expected) in expected {
        for spelling in [extension.to_owned(), extension.to_uppercase()] {
            for name in [
                format!("file.{spelling}"),
                format!(".hidden.{spelling}"),
                format!("file.other.{spelling}"),
            ] {
                assert_eq!(mime_type(Path::new(&name)), expected, "{name}");
            }
        }
    }
    for name in ["file.unknown", "file.ts.other", "file.js.", ".js", "js"] {
        assert_eq!(mime_type(Path::new(name)), "application/octet-stream", "{name}");
    }
}

#[test]
fn write_creates_parents_and_overwrites() {
    let dir = repo();
    write_blob(dir.path(), "/deep/new/a.txt", "héllo").unwrap();
    assert_eq!(fs::read_to_string(dir.path().join("deep/new/a.txt")).unwrap(), "héllo");
    write_blob(dir.path(), "deep/new/a.txt", "").unwrap();
    assert_eq!(fs::read(dir.path().join("deep/new/a.txt")).unwrap(), b"");
    assert!(matches!(
        write_blob(dir.path(), "../escape.txt", "x").unwrap_err(),
        RepoFilesError::PathTraversal
    ));
    assert!(matches!(write_blob(dir.path(), "deep", "x").unwrap_err(), RepoFilesError::Io(_)));
}

#[test]
fn write_refuses_to_overwrite_invalid_utf8_without_changing_bytes() {
    let dir = repo();
    let path = dir.path().join("latin1.txt");
    let original = b"needle caf\xe9\n";
    fs::write(&path, original).unwrap();

    assert_eq!(
        write_blob(dir.path(), "latin1.txt", "needle café\n").unwrap_err().to_string(),
        "File is not UTF-8 text"
    );
    assert_eq!(fs::read(path).unwrap(), original);
}

#[test]
fn write_to_a_folder_keeps_the_original_io_error() {
    let dir = repo();
    let folder = dir.path().join("folder");
    fs::create_dir(&folder).unwrap();
    let expected = fs::write(&folder, "text").unwrap_err();
    let RepoFilesError::Io(actual) = write_blob(dir.path(), "folder", "text").unwrap_err() else {
        panic!("expected an I/O error");
    };
    assert_eq!(actual.raw_os_error(), expected.raw_os_error());
}

#[cfg(unix)]
#[test]
fn symlinks_inside_the_root_are_followed() {
    let dir = repo();
    fs::write(dir.path().join("target.md"), "# hi").unwrap();
    std::os::unix::fs::symlink("target.md", dir.path().join("link.md")).unwrap();
    assert_eq!(read_blob(dir.path(), "link.md").unwrap().content, "# hi");
}

/// Windows spellings, checked against what the removed TypeScript guard
/// (`path.resolve(root, stripped)` then `startsWith(root + sep)`) returned
/// for the same root. Containment is lexical, so the roots need not exist.
#[cfg(windows)]
mod windows_paths {
    use std::path::{Path, PathBuf};

    use coc_native_core::repo_files::{resolve_in_root, RepoFilesError};

    const ROOT: &str = r"C:\work\repo";
    const UNC_ROOT: &str = r"\\server\share\repo";

    fn resolve(root: &str, relative: &str) -> PathBuf {
        resolve_in_root(Path::new(root), relative).unwrap_or_else(|e| panic!("{relative}: {e}"))
    }

    fn assert_rejected(root: &str, spellings: &[&str]) {
        for spelling in spellings {
            let err = resolve_in_root(Path::new(root), spelling).unwrap_err();
            assert!(matches!(err, RepoFilesError::PathTraversal), "{spelling}");
            assert_eq!(err.to_string(), "Path traversal detected: path escapes repo root");
        }
    }

    #[test]
    fn drive_absolute_paths_are_contained_lexically() {
        let a_ts = Path::new(r"C:\work\repo\src\a.ts");
        assert_eq!(resolve(ROOT, r"C:\work\repo\src\a.ts"), a_ts);
        assert_eq!(resolve(ROOT, "C:/work/repo/src/a.ts"), a_ts);
        assert_eq!(resolve(ROOT, r"C:\work\repo"), Path::new(ROOT));
        assert_rejected(
            ROOT,
            &[r"C:\work\other\a.ts", r"C:\work\repo-evil\a.ts", r"D:\work\repo\a.ts", "/C:/work"],
        );
        // Directory names compare case-sensitively, as `startsWith` did.
        assert_rejected(ROOT, &[r"C:\WORK\REPO\src\a.ts"]);
        // The drive letter does not: std folds `c:` to `C:`, so this spelling
        // of the same file is accepted where `startsWith` refused it.
        assert_eq!(resolve(ROOT, r"c:\work\repo\src\a.ts"), a_ts);
    }

    #[test]
    fn drive_relative_paths_are_rejected() {
        // `path.resolve` read a same-drive `C:src` against the root; std lets
        // any drive prefix replace the root, so it lands outside. This is
        // stricter than before, never looser.
        assert_rejected(ROOT, &[r"C:src\a.ts", "C:", r"C:..\repo\a.ts", "D:a.ts", "D:"]);
    }

    #[test]
    fn unc_spellings_and_unc_roots() {
        // Leading `\\` is stripped like any separator, so a UNC-looking
        // request names a directory inside the root.
        let nested = Path::new(r"C:\work\repo\server\share\a.ts");
        assert_eq!(resolve(ROOT, r"\\server\share\a.ts"), nested);
        assert_eq!(resolve(ROOT, "//server/share/a.ts"), nested);

        assert_eq!(resolve(UNC_ROOT, r"src\a.ts"), Path::new(r"\\server\share\repo\src\a.ts"));
        assert_eq!(resolve(UNC_ROOT, r"..\repo\a.ts"), Path::new(r"\\server\share\repo\a.ts"));
        assert_eq!(
            resolve(UNC_ROOT, r"\\server\share\x"),
            Path::new(r"\\server\share\repo\server\share\x")
        );
        // `..` stops at the share root, which is still outside the repo.
        assert_rejected(UNC_ROOT, &[r"..\other", r"..\..\..\x", r"C:\x", "C:x"]);
    }

    #[test]
    fn backslashes_and_mixed_separators_fold_like_path_resolve() {
        let a_ts = Path::new(r"C:\work\repo\src\a.ts");
        for spelling in [r"src\a.ts", r"\src\a.ts", r"src/nested\..\a.ts", r"..\repo\src\a.ts"] {
            assert_eq!(resolve(ROOT, spelling), a_ts, "{spelling}");
        }
        assert_eq!(resolve(ROOT, r"src\.."), Path::new(ROOT));
        assert_rejected(
            ROOT,
            &["..", r"..\x", r"src\..\..\x", r"src\../..\x", r"\..\x", r"..\repo-evil\a.ts"],
        );
    }
}

/// A drive name inside a path is a name, not a drive: the path must stay below
/// the root it was checked against.
#[cfg(windows)]
#[test]
fn a_drive_name_inside_a_path_stays_in_the_repo() {
    use coc_native_core::repo_files::{list_directory, list_files};

    let dir = repo();
    let root = dir.path();
    let windows = std::env::var("SystemRoot").unwrap();
    let (drive, folder) = windows.split_at(2);
    let folder = folder.trim_matches('\\');
    for inside in [
        format!("x/{drive}/{folder}"),
        format!(r"x\{drive}\{folder}"),
        format!(r"\\?\{drive}\{folder}"),
        format!(r"\\.\{drive}"),
        format!("./{drive}/{folder}"),
    ] {
        if let Ok(resolved) = resolve_in_root(root, &inside) {
            assert!(resolved.starts_with(root), "{inside}: {}", resolved.display());
        }
        assert!(read_blob(root, &format!("{inside}/win.ini")).is_err(), "{inside}");
        assert!(write_blob(root, &format!("{inside}/coc-test.txt"), "x").is_err(), "{inside}");
        assert!(list_directory(root, &inside, 1, true, 10).is_err(), "{inside}");
        let walked = list_files(root, &inside, true, 10).map(|listed| listed.files);
        assert_eq!(walked.unwrap_or_default(), Vec::<String>::new(), "{inside}");
    }
}
