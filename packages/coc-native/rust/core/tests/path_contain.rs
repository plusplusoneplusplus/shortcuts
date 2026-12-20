//! Containment through `coc_api_core::path_contain` (proved): the repo-files
//! resolver and the Notes lexical check never accept a path outside the root.

use std::path::{Path, PathBuf};

use coc_native_core::notes_fs::{contained_path, is_same_or_within_directory};
use coc_native_core::repo_files::resolve_in_root;

fn root() -> PathBuf {
    std::env::temp_dir().join("coc-path-contain").join("repo")
}

#[test]
fn resolve_in_root_keeps_paths_inside() {
    let root = root();
    assert_eq!(resolve_in_root(&root, "src/a.ts").unwrap(), root.join("src").join("a.ts"));
    assert_eq!(resolve_in_root(&root, "/src/./b/../a.ts").unwrap(), root.join("src").join("a.ts"));
    assert_eq!(resolve_in_root(&root, "").unwrap(), root);
    assert_eq!(resolve_in_root(&root, "a/../../repo/x").unwrap(), root.join("x"));
}

#[test]
fn resolve_in_root_refuses_escapes() {
    let root = root();
    for escape in ["..", "../x", "a/../../x", "a/b/../../../repo-other", "../repo2/x", "./../.."] {
        assert!(resolve_in_root(&root, escape).is_err(), "{escape}");
    }
}

#[cfg(windows)]
#[test]
fn resolve_in_root_refuses_windows_escapes() {
    let root = root();
    for escape in ["..\\x", "a\\..\\..\\x", "D:\\x", "C:x"] {
        assert!(resolve_in_root(&root, escape).is_err(), "{escape}");
    }
}

#[test]
fn within_directory_is_lexical_prefix() {
    let root = root();
    assert!(is_same_or_within_directory(&root, &root));
    assert!(is_same_or_within_directory(&root.join("a").join("..").join("b"), &root));
    assert!(!is_same_or_within_directory(&root.join(".."), &root));
    assert!(!is_same_or_within_directory(&root.parent().unwrap().join("repo2"), &root));
    assert!(
        contained_path(&root, Path::new(&root.join("x").join("..").join("..").join("y"))).is_none()
    );
}
