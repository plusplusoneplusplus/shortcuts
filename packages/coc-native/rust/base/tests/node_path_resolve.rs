//! Node's `path.win32.resolve` for rooted paths without a device.

use coc_base::workspace::node_path_resolve;

#[test]
fn win32_drive_paths_resolve_as_given() {
    assert_eq!(node_path_resolve(true, r"C:\a\..\b"), r"C:\b");
    assert_eq!(node_path_resolve(true, r"\\srv\share\x"), r"\\srv\share\x");
}

/// `\x` takes the working directory's drive, as Node does.
#[cfg(windows)]
#[test]
fn win32_rooted_path_takes_the_working_directory_drive() {
    let cwd = std::env::current_dir().unwrap().display().to_string();
    let drive = &cwd[..2];
    assert_eq!(node_path_resolve(true, r"\extra\dir"), format!(r"{drive}\extra\dir"));
    assert_eq!(node_path_resolve(true, "/extra/dir"), format!(r"{drive}\extra\dir"));
}
