use super::*;

fn temp_config() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(".copilot").join("config.json");
    (dir, path)
}

#[test]
fn strips_full_line_comments_only() {
    assert_eq!(strip_jsoncomments_fixture(), "\n\n{\"url\": \"https://a//b\"}\n");
    assert_eq!(strip_jsonc_comments(""), "");
    assert_eq!(strip_jsonc_comments("{\"a\":1}"), "{\"a\":1}");
    // Leading whitespace may span lines, as `^\s*` does in JavaScript.
    assert_eq!(strip_jsonc_comments("{\n\n   // c\n}"), "{\n\n}");
}

fn strip_jsoncomments_fixture() -> String {
    strip_jsonc_comments("// User settings\n  // more\n{\"url\": \"https://a//b\"}\n")
}

// POSIX `path.resolve`: the addon passes `win32` for the host, so these hold on Unix hosts.
#[cfg(unix)]
#[test]
fn normalizes_posix_folders() {
    assert_eq!(normalize_folder(false, "/repo/a/"), "/repo/a");
    assert_eq!(normalize_folder(false, "/repo/./a/../b//"), "/repo/b");
    let cwd = std::env::current_dir().unwrap();
    assert_eq!(normalize_folder(false, "rel"), format!("{}/rel", cwd.display()));
}

#[test]
fn keeps_wsl_paths_as_text() {
    assert_eq!(normalize_folder(true, "/home/u/repo/"), "/home/u/repo");
    assert_eq!(normalize_folder(true, r"\\wsl$\Ubuntu\home\u\repo\"), "//wsl$/Ubuntu/home/u/repo");
    assert_eq!(normalize_folder(false, r"\\wsl.localhost\Ubuntu\x"), "//wsl.localhost/Ubuntu/x");
}

// POSIX `path.resolve`: the addon passes `win32` for the host, so these hold on Unix hosts.
#[cfg(unix)]
#[test]
fn creates_the_file_and_folder() {
    let (_dir, path) = temp_config();
    assert!(!is_trusted(&path, false, "/w/repo"));
    assert_eq!(ensure_trusted(&path, false, "/w/repo/").unwrap(), Trust::Added("/w/repo".into()));
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"trusted_folders\": [\n    \"/w/repo\"\n  ]\n}\n"
    );
    assert!(is_trusted(&path, false, "/w/repo/"));
    assert_eq!(
        ensure_trusted(&path, false, "/w/repo").unwrap(),
        Trust::AlreadyTrusted("/w/repo".into())
    );
}

// POSIX `path.resolve`: the addon passes `win32` for the host, so these hold on Unix hosts.
#[cfg(unix)]
#[test]
fn appends_and_keeps_every_other_field_and_comment_free_output() {
    let (_dir, path) = temp_config();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(
        &path,
        "// Copilot CLI\n{\"z\":1,\"auth\":{\"token\":\"x\",\"n\":[1.5,true,null]},\"trusted_folders\":[\"/a/\",7],\"a\":\"\"}",
    )
    .unwrap();
    assert!(is_trusted(&path, false, "/a"));
    assert_eq!(ensure_trusted(&path, false, "/b").unwrap(), Trust::Added("/b".into()));
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"z\": 1,\n  \"auth\": {\n    \"token\": \"x\",\n    \"n\": [\n      1.5,\n      true,\n      null\n    ]\n  },\n  \"trusted_folders\": [\n    \"/a/\",\n    7,\n    \"/b\"\n  ],\n  \"a\": \"\"\n}\n"
    );
}

// POSIX `path.resolve`: the addon passes `win32` for the host, so these hold on Unix hosts.
#[cfg(unix)]
#[test]
fn bad_or_odd_files_read_as_empty() {
    let (_dir, path) = temp_config();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    for text in ["{ corrupt", "[]", "\"x\"", "null"] {
        std::fs::write(&path, text).unwrap();
        assert!(read_config(&path).is_empty(), "{text}");
        assert!(!is_trusted(&path, false, "/a"));
    }
    std::fs::write(&path, "{\"trusted_folders\":\"/a\",\"keep\":[]}").unwrap();
    assert!(!is_trusted(&path, false, "/a"));
    assert_eq!(ensure_trusted(&path, false, "/a").unwrap(), Trust::Added("/a".into()));
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"trusted_folders\": [\n    \"/a\"\n  ],\n  \"keep\": []\n}\n"
    );
}

#[test]
fn an_unwritable_location_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("file");
    std::fs::write(&blocker, "x").unwrap();
    assert!(ensure_trusted(&blocker.join("config.json"), false, "/a").is_err());
}

// Win32 rules are pure, so they run on every host.
#[test]
fn windows_folders_resolve_and_append() {
    let (_dir, path) = temp_config();
    assert_eq!(normalize_folder(true, r"C:\repo\a\"), r"C:\repo\a");
    assert_eq!(normalize_folder(true, "C:/repo/./a/../b//"), r"C:\repo\b");
    assert_eq!(
        ensure_trusted(&path, true, r"C:\w\repo\").unwrap(),
        Trust::Added(r"C:\w\repo".into())
    );
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"trusted_folders\": [\n    \"C:\\\\w\\\\repo\"\n  ]\n}\n"
    );
    assert!(is_trusted(&path, true, "C:/w/repo"));
}
